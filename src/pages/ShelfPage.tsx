import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  addPlant,
  applyCareReport,
  canAddPlant,
  dueStatus,
  fertilizeDueDate,
  formatDay,
  groupByRoom,
  isWaterDue,
  logCare,
  previewCareReport,
  removePlant,
  snoozeCare,
  todayIso,
  undoStillAvailable,
  undoWaterAll,
  waterAllDue,
  waterDueDate,
  wateredToday,
  type Plant,
  type ShelfState,
} from '../utils/care';
import { compressImage, loadAllPhotos, savePhoto } from '../utils/shelfStore';
import { decodeCareReport, readHashParam, type CareReportPayload } from '../utils/shareLinks';
import { EmptyState, ErrorState, SuccessBanner } from '../components/StateViews';
import type { PiUser } from '../utils/piSdk';

interface Props {
  user: PiUser | null;
  shelf: ShelfState;
  unlimitedPlants: boolean;
  onChange: (next: ShelfState) => void;
}

export function ShelfPage({ user, shelf, unlimitedPlants, onChange }: Props) {
  const location = useLocation();
  const today = todayIso();
  const [photos, setPhotos] = useState<Record<string, string>>({});
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [room, setRoom] = useState('Kitchen shelf');
  const [waterEvery, setWaterEvery] = useState('7');
  const [fertEvery, setFertEvery] = useState('30');
  const [notes, setNotes] = useState('');
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingReport, setPendingReport] = useState<CareReportPayload | null>(null);
  const [warnId, setWarnId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const by = user?.username ? '@' + user.username : 'Household';

  useEffect(() => {
    const ids = shelf.plants.map((p) => p.photoId).filter((id): id is string => Boolean(id));
    void loadAllPhotos(ids).then((loaded) => {
      const byPlant: Record<string, string> = {};
      for (const plant of shelf.plants) {
        if (plant.photoId && loaded[plant.photoId]) byPlant[plant.id] = loaded[plant.photoId];
      }
      setPhotos(byPlant);
    });
  }, [shelf.plants]);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 15000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (!user) return;
    const raw = readHashParam(location.hash || window.location.hash, 'r');
    if (!raw) return;
    window.history.replaceState(null, '', '/shelf');
    const report = decodeCareReport(raw);
    if (!report) {
      setNotice(null);
      setPendingReport(null);
      setFormError('That sitter report link is invalid or contains future dates, so nothing was imported.');
      return;
    }
    const preview = previewCareReport(shelf, report);
    if (preview.applicable.length === 0) {
      setPendingReport(null);
      setFormError(null);
      setNotice(
        preview.skippedDuplicates > 0
          ? 'All care updates in that sitter report were already imported. Nothing changed.'
          : 'No plants in that sitter report matched your current shelf. Nothing changed.'
      );
      return;
    }
    setFormError(null);
    setPendingReport(report);
    // Preview once on arrival when signed in.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, location.hash]);

  const rooms = useMemo(() => groupByRoom(shelf.plants), [shelf.plants]);
  const pendingPreview = useMemo(
    () => (pendingReport ? previewCareReport(shelf, pendingReport) : null),
    [pendingReport, shelf]
  );
  const dueCount = shelf.plants.filter((p) => isWaterDue(p, today)).length;
  const undoOpen = undoStillAvailable(shelf, nowMs);

  if (!user) {
    return (
      <EmptyState
        title="Sign in to open your shelf"
        body="Your plants stay on this device. Sign in with Pi so each watering is stamped with your name."
        action={
          <Link to="/" className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-[#1F4D3A] px-4 text-sm font-bold text-white">
            Go to Sign in with Pi
          </Link>
        }
      />
    );
  }

  async function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    if (!name.trim()) {
      setFormError('Give the plant a name.');
      return;
    }
    if (!canAddPlant(shelf, unlimitedPlants)) {
      setFormError('The free shelf holds 8 plants. Home Shelf Pass removes that limit after a verified Pi payment.');
      return;
    }
    let photoId: string | undefined;
    if (photoFile) {
      try {
        const dataUrl = await compressImage(photoFile);
        photoId = 'photo-' + Date.now().toString(36);
        await savePhoto(photoId, dataUrl);
      } catch {
        setFormError('The photo could not be saved. You can still add the plant without it.');
        return;
      }
    }
    onChange(
      addPlant(shelf, {
        name,
        room,
        waterEveryDays: Number(waterEvery) || 7,
        fertilizeEveryDays: fertEvery.trim() ? Number(fertEvery) : null,
        notes,
        photoId,
      })
    );
    setName('');
    setNotes('');
    setPhotoFile(null);
    setShowForm(false);
    setNotice('Plant added to your shelf.');
  }

  function handleWater(plant: Plant) {
    if (wateredToday(plant, today) && warnId !== plant.id) {
      setWarnId(plant.id);
      return;
    }
    setWarnId(null);
    onChange(logCare(shelf, plant.id, 'water', by));
    setNotice(`${plant.name} marked watered by ${by}.`);
  }

  return (
    <div className="space-y-4">
      <section>
        <p className="text-xs font-bold uppercase tracking-wider text-[#1F4D3A]">Your shelf</p>
        <h1 className="mt-1 text-2xl font-bold">Which plants still need water?</h1>
        <p className="mt-2 text-sm leading-relaxed text-[#4E6356]">
          {dueCount === 0
            ? 'Nothing is due for water right now. Check fertilizing rows before you leave the shelf.'
            : `${dueCount} plant${dueCount === 1 ? '' : 's'} due for water. Mark them, or water every due plant in one tap.`}
        </p>
      </section>

      {notice && <SuccessBanner message={notice} />}
      {formError && !showForm && <ErrorState title="Could not update the shelf" body={formError} />}

      {pendingReport && pendingPreview && pendingPreview.applicable.length > 0 && (
        <section
          aria-label="Sitter report preview"
          className="rounded-3xl border border-[#1F4D3A]/30 bg-white p-4 shadow-sm"
        >
          <p className="text-xs font-bold uppercase tracking-wider text-[#1F4D3A]">Review sitter report</p>
          <h2 className="mt-1 text-lg font-bold">
            {pendingPreview.applicable.length} care update{pendingPreview.applicable.length === 1 ? '' : 's'} from {pendingPreview.by}
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-[#4E6356]">
            Confirm before updating your shelf. Older entries are kept in history without moving any plant’s latest care date backward.
          </p>
          <ul className="mt-3 space-y-2">
            {pendingPreview.applicable.map((entry, idx) => (
              <li key={`${entry.item.plantId}-${entry.item.at}-${idx}`} className="rounded-2xl border border-[#D5E0D2] bg-[#F4F7F1] px-3 py-2 text-sm">
                <span className="font-bold">
                  {entry.item.action === 'snooze' ? 'Snoozed' : entry.item.kind === 'water' ? 'Watered' : 'Fertilized'} {entry.plantName}
                </span>{' '}
                <span className="text-[#4E6356]">· {entry.room} · {formatDay(entry.item.at)}</span>
                {!entry.advancesLatestDate && (
                  <span className="mt-0.5 block text-xs text-[#4E6356]">Older entry — latest care date stays unchanged</span>
                )}
              </li>
            ))}
          </ul>
          {pendingPreview.skippedDuplicates > 0 && (
            <p className="mt-2 text-xs text-[#4E6356]">
              Ignored {pendingPreview.skippedDuplicates} duplicate update{pendingPreview.skippedDuplicates === 1 ? '' : 's'}.
            </p>
          )}
          <div className="mt-3 grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => {
                const res = applyCareReport(shelf, pendingReport);
                onChange(res.state);
                setPendingReport(null);
                setNotice(`Imported ${res.appliedCount} care update${res.appliedCount === 1 ? '' : 's'} from ${pendingReport.by}. Undo stays available for 5 minutes.`);
              }}
              className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-[#1F4D3A] px-3 text-sm font-bold text-white"
            >
              Confirm import
            </button>
            <button
              type="button"
              onClick={() => {
                setPendingReport(null);
                setNotice('Sitter report dismissed. Nothing was imported.');
              }}
              className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[#D5E0D2] bg-white px-3 text-sm font-bold"
            >
              Dismiss
            </button>
          </div>
        </section>
      )}

      {dueCount > 0 && (
        <button
          type="button"
          onClick={() => {
            const result = waterAllDue(shelf, by);
            onChange(result.state);
            setNotice(`Watered ${result.wateredIds.length} due plant${result.wateredIds.length === 1 ? '' : 's'}. Undo stays available for 5 minutes.`);
          }}
          className="inline-flex min-h-[48px] w-full items-center justify-center rounded-2xl bg-[#1F4D3A] px-4 text-sm font-extrabold text-white"
        >
          Water all due ({dueCount})
        </button>
      )}

      {undoOpen && shelf.undo && (
        <button
          type="button"
          onClick={() => {
            onChange(undoWaterAll(shelf));
            setNotice('Last shelf update was undone.');
          }}
          className="inline-flex min-h-[44px] w-full items-center justify-center rounded-2xl border border-[#C4653A] bg-white px-4 text-sm font-bold text-[#8A3E22]"
        >
          Undo {shelf.undo.label}
        </button>
      )}

      {shelf.plants.length === 0 && !showForm && (
        <EmptyState
          title="No plants yet"
          body="Add the first plant with its room, watering interval, and optional fertilize interval."
          action={
            <button type="button" onClick={() => setShowForm(true)} className="inline-flex min-h-[44px] items-center rounded-xl bg-[#1F4D3A] px-4 text-sm font-bold text-white">
              Add a plant
            </button>
          }
        />
      )}

      {shelf.plants.length > 0 && (
        <button type="button" onClick={() => setShowForm((v) => !v)} className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[#D5E0D2] bg-white px-4 text-sm font-bold">
          {showForm ? 'Close plant form' : 'Add a plant'}
        </button>
      )}

      {showForm && (
        <form onSubmit={handleAdd} className="space-y-3 rounded-3xl border border-[#D5E0D2] bg-white p-4">
          <label className="block text-xs font-bold">
            Plant name
            <input value={name} onChange={(e) => setName(e.target.value)} className="mt-1 min-h-[44px] w-full rounded-xl border border-[#D5E0D2] px-3 text-sm" />
          </label>
          <label className="block text-xs font-bold">
            Room or shelf
            <input value={room} onChange={(e) => setRoom(e.target.value)} className="mt-1 min-h-[44px] w-full rounded-xl border border-[#D5E0D2] px-3 text-sm" />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="block text-xs font-bold">
              Water every (days)
              <input inputMode="numeric" value={waterEvery} onChange={(e) => setWaterEvery(e.target.value)} className="mt-1 min-h-[44px] w-full rounded-xl border border-[#D5E0D2] px-3 text-sm" />
            </label>
            <label className="block text-xs font-bold">
              Fertilize every (days)
              <input inputMode="numeric" value={fertEvery} onChange={(e) => setFertEvery(e.target.value)} className="mt-1 min-h-[44px] w-full rounded-xl border border-[#D5E0D2] px-3 text-sm" />
            </label>
          </div>
          <label className="block text-xs font-bold">
            Sitter note
            <input value={notes} onChange={(e) => setNotes(e.target.value)} className="mt-1 min-h-[44px] w-full rounded-xl border border-[#D5E0D2] px-3 text-sm" placeholder="Optional care note" />
          </label>
          <label className="block text-xs font-bold">
            Photo (optional)
            <input type="file" accept="image/*" onChange={(e) => setPhotoFile(e.target.files?.[0] ?? null)} className="mt-1 min-h-[44px] w-full rounded-xl border border-[#D5E0D2] bg-[#F7FAF5] px-3 py-2 text-sm" />
          </label>
          {formError && <p className="text-sm text-[#8A3E22]" role="alert">{formError}</p>}
          <button type="submit" className="inline-flex min-h-[48px] w-full items-center justify-center rounded-2xl bg-[#1F4D3A] text-sm font-extrabold text-white">
            Save plant
          </button>
        </form>
      )}

      {rooms.map((group) => (
        <section key={group.room} className="space-y-2">
          <h2 className="text-sm font-extrabold text-[#1F4D3A]">{group.room}</h2>
          {group.plants.map((plant) => {
            const water = waterDueDate(plant, today);
            const fert = fertilizeDueDate(plant, today);
            const waterState = dueStatus(water, today);
            const fertState = dueStatus(fert, today);
            const lastBy = shelf.events.find((e) => e.plantId === plant.id && e.kind === 'water' && e.action === 'done');
            return (
              <article key={plant.id} className={`rounded-3xl border bg-white p-3 ${waterState === 'overdue' ? 'border-[#E0A15A]' : 'border-[#D5E0D2]'}`}>
                <div className="flex gap-3">
                  {photos[plant.id] ? (
                    <img src={photos[plant.id]} alt="" className="h-16 w-16 rounded-2xl object-cover" />
                  ) : (
                    <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-[#E7F3E9] text-xs font-bold text-[#1F4D3A]">
                      {plant.room.slice(0, 2)}
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <h3 className="text-base font-bold">{plant.name}</h3>
                    <p className="text-xs font-semibold text-[#4E6356]">{plant.room}</p>
                    {plant.notes && <p className="mt-1 text-xs leading-relaxed text-[#4E6356]">{plant.notes}</p>}
                  </div>
                </div>
                <div className="mt-3 rounded-2xl bg-[#F7FAF5] p-3">
                  <p className="text-xs font-bold uppercase tracking-wide text-[#1F4D3A]">Watering</p>
                  <p className="mt-1 text-sm">Last watered: {plant.lastWateredAt ? formatDay(plant.lastWateredAt) : 'Not yet'}</p>
                  <p className={`text-sm font-semibold ${waterState === 'overdue' ? 'text-[#9A4E1C]' : ''}`}>
                    Next water: {formatDay(water)} {waterState === 'overdue' ? '· overdue' : waterState === 'due' ? '· due today' : ''}
                  </p>
                  {lastBy && <p className="text-xs text-[#4E6356]">Stamped by {lastBy.by}</p>}
                </div>
                <div className="mt-2 rounded-2xl bg-[#FBF6F1] p-3">
                  <p className="text-xs font-bold uppercase tracking-wide text-[#8A5A32]">Fertilizing</p>
                  <p className="mt-1 text-sm">Last fertilized: {plant.lastFertilizedAt ? formatDay(plant.lastFertilizedAt) : 'Not yet'}</p>
                  <p className="text-sm font-semibold">
                    Next fertilize: {fert ? formatDay(fert) : 'Not scheduled'} {fertState === 'overdue' ? '· overdue' : fertState === 'due' ? '· due today' : ''}
                  </p>
                </div>
                {warnId === plant.id && (
                  <p className="mt-2 rounded-2xl bg-[#FFF4E8] px-3 py-2 text-sm text-[#8A3E22]" role="status">
                    {plant.name} was already watered today. Tap again only if it really needs more water.
                  </p>
                )}
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <button type="button" onClick={() => handleWater(plant)} className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-[#1F4D3A] px-2 text-xs font-bold text-white">
                    {warnId === plant.id ? 'Water anyway' : 'Watered today'}
                  </button>
                  <button type="button" onClick={() => { onChange(snoozeCare(shelf, plant.id, 'water', by)); setNotice(`${plant.name} snoozed 2 days. Soil still damp.`); }} className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[#D5E0D2] bg-white px-2 text-xs font-bold">
                    Snooze +2 days
                  </button>
                  <button type="button" onClick={() => { onChange(logCare(shelf, plant.id, 'fertilize', by)); setNotice(`${plant.name} marked fertilized by ${by}.`); }} className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[#E0C8B0] bg-[#FBF6F1] px-2 text-xs font-bold">
                    Fertilized today
                  </button>
                  <button type="button" onClick={() => onChange(removePlant(shelf, plant.id))} className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[#D5E0D2] bg-white px-2 text-xs font-bold text-[#8A3E22]">
                    Remove
                  </button>
                </div>
              </article>
            );
          })}
        </section>
      ))}

      <section className="rounded-3xl border border-[#D5E0D2] bg-white p-4">
        <h2 className="text-sm font-extrabold">Care history</h2>
        {!unlimitedPlants ? (
          <p className="mt-2 text-sm leading-relaxed text-[#4E6356]">
            Full watering and fertilizing history unlocks with Home Shelf Pass after a verified Pi payment.
          </p>
        ) : shelf.events.length === 0 ? (
          <p className="mt-2 text-sm text-[#4E6356]">No care logged yet.</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {shelf.events.slice(0, 12).map((event) => {
              const plant = shelf.plants.find((p) => p.id === event.plantId);
              return (
                <li key={event.id} className="text-sm text-[#1C2B22]">
                  {event.action === 'snooze' ? 'Snoozed' : event.kind === 'water' ? 'Watered' : 'Fertilized'}{' '}
                  {plant?.name ?? 'a plant'} · {event.by} · {formatDay(event.at)}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <div className="grid grid-cols-2 gap-2">
        <Link to="/today" className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-[#1F4D3A] px-3 text-xs font-bold text-white">Open Today list</Link>
        <Link to="/sitter" className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[#D5E0D2] bg-white px-3 text-xs font-bold">Sitter links</Link>
      </div>
    </div>
  );
}
