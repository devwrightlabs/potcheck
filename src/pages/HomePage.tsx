import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Droplets, Leaf, Link2 } from 'lucide-react';
import { SAMPLE_PLANTS } from '../data/sampleShelf';
import { dueStatus, fertilizeDueDate, formatDay, todayIso, waterDueDate } from '../utils/care';
import { signInWithPi, type PiUser } from '../utils/piSdk';

interface Props {
  user: PiUser | null;
  onSignedIn: (user: PiUser, sessionToken: string | null) => void;
}

export function HomePage({ user, onSignedIn }: Props) {
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const today = todayIso();
  const dueCount = SAMPLE_PLANTS.filter((p) => {
    const s = dueStatus(waterDueDate(p, today), today);
    return s === 'due' || s === 'overdue';
  }).length;

  async function handleSignIn() {
    setSigningIn(true);
    setAuthError(null);
    try {
      const res = await signInWithPi();
      onSignedIn(res.user, res.sessionToken);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Pi sign-in did not finish.');
    } finally {
      setSigningIn(false);
    }
  }

  return (
    <div className="space-y-4">
      <section>
        <p className="text-xs font-bold uppercase tracking-wider text-[#1F4D3A]">Household plant care</p>
        <h1 className="mt-1 text-2xl font-bold leading-tight">Stop guessing which plant was watered.</h1>
        <p className="mt-2 text-sm leading-relaxed text-[#4E6356]">
          PotCheck keeps a shared record of each plant’s last watering and last fertilizing, on separate rows, and gives a plant-sitter a link that needs no account.
        </p>
      </section>

      <section className="rounded-3xl border border-[#D5E0D2] bg-white p-4">
        {user ? (
          <Link to="/shelf" className="inline-flex min-h-[48px] w-full items-center justify-center rounded-2xl bg-[#1F4D3A] px-4 text-sm font-extrabold text-white">
            Open your shelf (@{user.username})
          </Link>
        ) : (
          <button
            type="button"
            onClick={handleSignIn}
            disabled={signingIn}
            className="inline-flex min-h-[48px] w-full items-center justify-center rounded-2xl bg-[#1F4D3A] px-4 text-sm font-extrabold text-white disabled:opacity-60"
          >
            {signingIn ? 'Connecting Pi Browser…' : 'Sign in with Pi'}
          </button>
        )}
        <p className="mt-2 text-center text-xs text-[#4E6356]">Pi sign-in only. No email or password.</p>
        {authError && (
          <p className="mt-3 rounded-2xl border border-[#E7C7B4] bg-[#FFF8F4] px-3 py-3 text-sm text-[#8A3E22]" role="alert">
            {authError} You can still look through the sample shelf below.
          </p>
        )}
      </section>

      <section className="rounded-3xl border border-[#D5E0D2] bg-white p-4" aria-label="Value-first preview">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs font-bold uppercase tracking-wider text-[#C4653A]">Preview before sign-in</p>
            <h2 className="mt-1 text-lg font-bold">Kitchen shelf: {dueCount} plant{dueCount === 1 ? '' : 's'} due today</h2>
          </div>
          <Leaf className="h-8 w-8 shrink-0 text-[#1F4D3A]" aria-hidden="true" />
        </div>
        <ul className="mt-3 space-y-2">
          {SAMPLE_PLANTS.map((plant) => {
            const water = waterDueDate(plant, today);
            const fert = fertilizeDueDate(plant, today);
            const waterState = dueStatus(water, today);
            return (
              <li key={plant.id} className="rounded-2xl border border-[#E1EADF] bg-[#F7FAF5] p-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-bold">{plant.name}</p>
                  <span className="text-xs font-semibold text-[#4E6356]">{plant.room}</span>
                </div>
                <p className={`mt-2 flex items-center gap-1.5 text-xs font-semibold ${waterState === 'overdue' || waterState === 'due' ? 'text-[#9A4E1C]' : 'text-[#1F4D3A]'}`}>
                  <Droplets className="h-4 w-4" aria-hidden="true" />
                  Water {waterState === 'overdue' ? 'overdue' : waterState === 'due' ? 'due today' : 'next'} · {formatDay(water)}
                </p>
                <p className="mt-1 text-xs font-semibold text-[#4E6356]">
                  Fertilize {fert ? formatDay(fert) : 'not scheduled'}
                </p>
              </li>
            );
          })}
        </ul>
        <p className="mt-3 text-xs leading-relaxed text-[#4E6356]">
          This sample is read-only. Sign in with Pi to start your own shelf on this device.
        </p>
      </section>

      <section className="grid gap-2">
        {[
          { icon: Droplets, title: 'Two people, one stamp', body: 'Watered today records who tapped it, so nobody waters the same plant twice.' },
          { icon: Link2, title: 'Sitter link, no login', body: 'Send a trip link. The sitter sees photo and room cards and can mark care without Pi.' },
        ].map((item) => (
          <article key={item.title} className="flex gap-3 rounded-2xl border border-[#D5E0D2] bg-white p-3">
            <item.icon className="mt-0.5 h-5 w-5 shrink-0 text-[#1F4D3A]" aria-hidden="true" />
            <div>
              <h3 className="text-sm font-extrabold">{item.title}</h3>
              <p className="mt-1 text-xs leading-relaxed text-[#4E6356]">{item.body}</p>
            </div>
          </article>
        ))}
      </section>

      <div className="flex gap-2">
        <Link to="/trip" className="inline-flex min-h-[44px] flex-1 items-center justify-center rounded-xl border border-[#D5E0D2] bg-white px-3 text-xs font-bold">
          Plan a trip
        </Link>
        <Link to="/support" className="inline-flex min-h-[44px] flex-1 items-center justify-center rounded-xl border border-[#D5E0D2] bg-white px-3 text-xs font-bold">
          Support
        </Link>
      </div>

      <footer className="pb-2 text-center text-xs leading-relaxed text-[#4E6356]">
        Independent app by DevWright Labs · Non-custodial · Powered by PegPay
      </footer>
    </div>
  );
}
