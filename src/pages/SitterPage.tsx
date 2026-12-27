import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import QRCode from 'qrcode';
import {
  addDays,
  canCreateSitterLink,
  dueStatus,
  formatDay,
  groupByRoom,
  nextDueDate,
  todayIso,
  type ShelfState,
} from '../utils/care';
import { loadAllPhotos } from '../utils/shelfStore';
import {
  buildReportUrl,
  buildSitterUrl,
  decodeSitterPayload,
  encodeCareReport,
  encodeSitterPayload,
  plantsToSitterCards,
  readHashParam,
  sitterLinkExpired,
  type CareReportItem,
  type SitterPayload,
  type SitterPlantCard,
} from '../utils/shareLinks';
import { EmptyState, ErrorState, SuccessBanner } from '../components/StateViews';
import type { PiUser } from '../utils/piSdk';

interface Props {
  user: PiUser | null;
  shelf: ShelfState;
  unlimitedLinks: boolean;
  booklet: boolean;
  onChange: (next: ShelfState) => void;
}

function cardAsPlant(card: SitterPlantCard) {
  return {
    id: card.id,
    name: card.name,
    room: card.room,
    waterEveryDays: card.waterEveryDays,
    fertilizeEveryDays: card.fertilizeEveryDays,
    lastWateredAt: card.lastWateredAt,
    lastFertilizedAt: card.lastFertilizedAt,
    waterSnoozeUntil: card.waterSnoozeUntil,
    fertilizeSnoozeUntil: card.fertilizeSnoozeUntil,
    notes: card.notes,
    createdAt: '',
  };
}

export function SitterPage({ user, shelf, unlimitedLinks, booklet, onChange }: Props) {
  const today = todayIso();
  const [guest, setGuest] = useState<SitterPayload | null>(null);
  const [guestError, setGuestError] = useState<string | null>(null);
  const [label, setLabel] = useState('Weekend sitter');
  const [expires, setExpires] = useState(addDays(today, 7));
  const [link, setLink] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sitterName, setSitterName] = useState('');
  const [reportItems, setReportItems] = useState<CareReportItem[]>([]);
  const [reportUrl, setReportUrl] = useState<string | null>(null);
  const [localCards, setLocalCards] = useState<SitterPlantCard[]>([]);

  useEffect(() => {
    const raw = readHashParam(window.location.hash, 's');
    if (!raw) return;
    const payload = decodeSitterPayload(raw);
    if (!payload) {
      setGuestError('This sitter link is damaged or incomplete. Ask for a new link.');
      return;
    }
    if (sitterLinkExpired(payload, todayIso())) {
      setGuestError('This sitter link has expired. Ask the household for a new one.');
      return;
    }
    setGuest(payload);
    setLocalCards(payload.plants);
  }, []);

  const grouped = useMemo(() => groupByRoom(localCards.map(cardAsPlant)), [localCards]);

  async function createLink() {
    setError(null);
    setNotice(null);
    if (!user) {
      setError('Sign in with Pi to create a sitter link.');
      return;
    }
    if (shelf.plants.length === 0) {
      setError('Add at least one plant before making a sitter link.');
      return;
    }
    if (!canCreateSitterLink(shelf, unlimitedLinks)) {
      setError('The free shelf includes 1 sitter link. Sitter Season Pack adds unlimited links after a verified Pi payment.');
      return;
    }
    const photoIds = shelf.plants.map((p) => p.photoId).filter((id): id is string => Boolean(id));
    const stored = await loadAllPhotos(photoIds);
    const photos: Record<string, string> = {};
    for (const plant of shelf.plants) {
      if (plant.photoId && stored[plant.photoId] && stored[plant.photoId].length < 18000) {
        photos[plant.id] = stored[plant.photoId];
      }
    }
    const payload: SitterPayload = {
      v: 1,
      kind: 'sitter',
      label: label.trim() || 'Plant sitter',
      expiresAt: expires,
      createdAt: new Date().toISOString(),
      plants: plantsToSitterCards(shelf.plants, photos),
    };
    const encoded = encodeSitterPayload(payload);
    const url = buildSitterUrl(window.location.origin, encoded);
    setLink(url);
    try {
      setQr(await QRCode.toDataURL(url, { margin: 1, width: 280 }));
    } catch {
      setQr(null);
    }
    onChange({
      ...shelf,
      sitterLinks: [
        { id: 'sl-' + Date.now().toString(36), label: payload.label, createdAt: today, expiresAt: expires },
        ...shelf.sitterLinks,
      ],
    });
    setNotice('Sitter link ready. It opens without a Pi account.');
  }

  function markGuest(card: SitterPlantCard, kind: 'water' | 'fertilize', action: 'done' | 'snooze') {
    const at = new Date().toISOString();
    const by = sitterName.trim() || 'Sitter';
    setReportItems((prev) => [...prev, { plantId: card.id, kind, action, at, by }]);
    setLocalCards((prev) =>
      prev.map((p) => {
        if (p.id !== card.id) return p;
        if (action === 'snooze') {
          const until = addDays(today, 2);
          return kind === 'water' ? { ...p, waterSnoozeUntil: until } : { ...p, fertilizeSnoozeUntil: until };
        }
        return kind === 'water' ? { ...p, lastWateredAt: at } : { ...p, lastFertilizedAt: at };
      })
    );
  }

  function makeReport() {
    const by = sitterName.trim() || 'Sitter';
    const encoded = encodeCareReport({ v: 1, kind: 'report', by, items: reportItems });
    setReportUrl(buildReportUrl(window.location.origin, encoded));
  }

  if (guestError) {
    return <ErrorState title="Sitter link unavailable" body={guestError} action={<Link to="/" className="inline-flex min-h-[44px] items-center rounded-xl bg-[#1F4D3A] px-4 text-sm font-bold text-white">Open PotCheck</Link>} />;
  }

  if (guest) {
    return (
      <div className="space-y-4">
        <section>
          <p className="text-xs font-bold uppercase tracking-wider text-[#1F4D3A]">Plant-sitter card</p>
          <h1 className="mt-1 text-2xl font-bold">{guest.label}</h1>
          <p className="mt-2 text-sm leading-relaxed text-[#4E6356]">
            No account needed. Check the room and photo, then mark what you watered or fertilized. Send the report link back so the household record stays straight.
          </p>
        </section>
        <label className="block text-xs font-bold">
          Your name
          <input value={sitterName} onChange={(e) => setSitterName(e.target.value)} placeholder="So the household knows who watered" className="mt-1 min-h-[44px] w-full rounded-xl border border-[#D5E0D2] bg-white px-3 text-sm" />
        </label>
        {localCards.length === 0 && <EmptyState title="No plants on this card" body="The household shelf in this link is empty." />}
        {grouped.map((group) => (
          <section key={group.room} className="space-y-2">
            <h2 className="text-sm font-extrabold text-[#1F4D3A]">{group.room}</h2>
            {group.plants.map((plant) => {
              const card = localCards.find((c) => c.id === plant.id)!;
              const water = nextDueDate(card.lastWateredAt, card.waterEveryDays, card.waterSnoozeUntil, today);
              const fert = card.fertilizeEveryDays
                ? nextDueDate(card.lastFertilizedAt, card.fertilizeEveryDays, card.fertilizeSnoozeUntil, today)
                : null;
              const waterState = dueStatus(water, today);
              return (
                <article key={plant.id} className="rounded-3xl border border-[#D5E0D2] bg-white p-3">
                  <div className="flex gap-3">
                    {card.photo ? (
                      <img src={card.photo} alt="" className="h-16 w-16 rounded-2xl object-cover" />
                    ) : (
                      <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-[#E7F3E9] text-xs font-bold text-[#1F4D3A]">{card.room.slice(0, 2)}</div>
                    )}
                    <div>
                      <h3 className="text-base font-bold">{card.name}</h3>
                      <p className="text-xs font-semibold text-[#4E6356]">{card.room}</p>
                      {card.notes && <p className="mt-1 text-xs text-[#4E6356]">{card.notes}</p>}
                    </div>
                  </div>
                  <p className="mt-3 rounded-2xl bg-[#F7FAF5] px-3 py-2 text-sm">
                    Water: last {card.lastWateredAt ? formatDay(card.lastWateredAt) : 'not yet'} · next {formatDay(water)}
                    {waterState === 'overdue' ? ' · overdue' : ''}
                  </p>
                  <p className="mt-2 rounded-2xl bg-[#FBF6F1] px-3 py-2 text-sm">
                    Fertilize: last {card.lastFertilizedAt ? formatDay(card.lastFertilizedAt) : 'not yet'} · next {fert ? formatDay(fert) : 'not scheduled'}
                  </p>
                  <div className="mt-3 grid grid-cols-2 gap-2">
                    <button type="button" onClick={() => markGuest(card, 'water', 'done')} className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-[#1F4D3A] text-xs font-bold text-white">Watered today</button>
                    <button type="button" onClick={() => markGuest(card, 'water', 'snooze')} className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[#D5E0D2] text-xs font-bold">Soil still damp</button>
                    <button type="button" onClick={() => markGuest(card, 'fertilize', 'done')} className="col-span-2 inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[#E0C8B0] bg-[#FBF6F1] text-xs font-bold">Fertilized today</button>
                  </div>
                </article>
              );
            })}
          </section>
        ))}
        <button type="button" onClick={makeReport} disabled={reportItems.length === 0} className="inline-flex min-h-[48px] w-full items-center justify-center rounded-2xl bg-[#1F4D3A] text-sm font-extrabold text-white disabled:opacity-50">
          Create report link for the household
        </button>
        {reportUrl && (
          <label className="block text-xs font-bold">
            Send this link back
            <textarea readOnly value={reportUrl} className="mt-1 min-h-[88px] w-full rounded-xl border border-[#D5E0D2] bg-white p-3 text-xs" />
          </label>
        )}
        <button type="button" onClick={() => window.print()} className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[#D5E0D2] bg-white text-xs font-bold">
          Print or save care sheet PDF
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <section>
        <p className="text-xs font-bold uppercase tracking-wider text-[#1F4D3A]">Sitter links</p>
        <h1 className="mt-1 text-2xl font-bold">Leave care instructions without an account.</h1>
        <p className="mt-2 text-sm leading-relaxed text-[#4E6356]">
          The link carries the shelf itself, including room and photo cards, so a sitter can open it in any browser.
        </p>
      </section>

      {!user && (
        <EmptyState
          title="Sign in to create a sitter link"
          body="A sitter opening a shared link does not need to sign in. Creating the link starts from your shelf."
          action={<Link to="/" className="inline-flex min-h-[44px] items-center rounded-xl bg-[#1F4D3A] px-4 text-sm font-bold text-white">Go to Sign in with Pi</Link>}
        />
      )}

      {user && (
        <div className="space-y-3 rounded-3xl border border-[#D5E0D2] bg-white p-4">
          <label className="block text-xs font-bold">
            Link label
            <input value={label} onChange={(e) => setLabel(e.target.value)} className="mt-1 min-h-[44px] w-full rounded-xl border border-[#D5E0D2] px-3 text-sm" />
          </label>
          <label className="block text-xs font-bold">
            Expires
            <input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} className="mt-1 min-h-[44px] w-full rounded-xl border border-[#D5E0D2] px-3 text-sm" />
          </label>
          <button type="button" onClick={() => void createLink()} className="inline-flex min-h-[48px] w-full items-center justify-center rounded-2xl bg-[#1F4D3A] text-sm font-extrabold text-white">
            Create sitter link
          </button>
          <p className="text-xs text-[#4E6356]">
            {unlimitedLinks ? 'Unlimited sitter links are unlocked.' : `Free shelf: ${shelf.sitterLinks.length} of 1 sitter link used.`}
          </p>
        </div>
      )}

      {error && <ErrorState title="Sitter link not created" body={error} />}
      {notice && <SuccessBanner message={notice} />}

      {link && (
        <section className="space-y-2 rounded-3xl border border-[#D5E0D2] bg-white p-4">
          <label className="block text-xs font-bold">
            Share this link
            <textarea readOnly value={link} className="mt-1 min-h-[96px] w-full rounded-xl border border-[#D5E0D2] p-3 text-xs" />
          </label>
          {qr && <img src={qr} alt="QR code for the sitter link" className="mx-auto h-44 w-44" />}
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(link).then(() => setNotice('Sitter link copied.'));
            }}
            className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[#D5E0D2] text-xs font-bold"
          >
            Copy sitter link
          </button>
        </section>
      )}

      <section className="print-only-full rounded-3xl border border-[#D5E0D2] bg-white p-4">
        <h2 className="text-lg font-bold">Printable care sheet</h2>
        <p className="mt-1 text-xs text-[#4E6356]">
          {booklet ? 'Room-by-room sitter booklet.' : 'Single-shelf care sheet. The room-by-room booklet is in Sitter Season Pack.'}
        </p>
        {shelf.plants.length === 0 ? (
          <p className="mt-2 text-sm text-[#4E6356]">Add plants to fill the care sheet.</p>
        ) : (
          groupByRoom(shelf.plants).map((group) => (
            <div key={group.room} className="mt-3">
              <h3 className="text-sm font-extrabold">{group.room}</h3>
              <ul className="mt-1 space-y-1">
                {group.plants.map((plant) => (
                  <li key={plant.id} className="text-sm">
                    {plant.name}: water every {plant.waterEveryDays} days
                    {plant.fertilizeEveryDays ? `, fertilize every ${plant.fertilizeEveryDays} days` : ''}
                    {plant.notes ? ` · ${plant.notes}` : ''}
                  </li>
                ))}
              </ul>
            </div>
          ))
        )}
        <button type="button" onClick={() => window.print()} className="no-print mt-3 inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[#1F4D3A] text-xs font-bold text-white">
          Print or save PDF
        </button>
      </section>
    </div>
  );
}
