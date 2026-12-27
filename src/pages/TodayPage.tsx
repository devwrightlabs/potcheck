import { Link } from 'react-router-dom';
import {
  dueStatus,
  fertilizeDueDate,
  formatDay,
  isFertilizeDue,
  isWaterDue,
  logCare,
  snoozeCare,
  todayIso,
  waterDueDate,
  type ShelfState,
} from '../utils/care';
import { EmptyState } from '../components/StateViews';
import type { PiUser } from '../utils/piSdk';

export function TodayPage({ user, shelf, onChange }: { user: PiUser | null; shelf: ShelfState; onChange: (next: ShelfState) => void }) {
  const today = todayIso();
  const by = user?.username ? '@' + user.username : 'Household';
  const waterDue = shelf.plants.filter((p) => isWaterDue(p, today));
  const fertDue = shelf.plants.filter((p) => isFertilizeDue(p, today));

  if (!user) {
    return (
      <EmptyState
        title="Today’s list needs your shelf"
        body="Sign in with Pi to see which plants are due for water and which are due for fertilizer."
        action={<Link to="/" className="inline-flex min-h-[44px] items-center rounded-xl bg-[#1F4D3A] px-4 text-sm font-bold text-white">Go to Sign in with Pi</Link>}
      />
    );
  }

  return (
    <div className="space-y-4">
      <section>
        <p className="text-xs font-bold uppercase tracking-wider text-[#1F4D3A]">Today</p>
        <h1 className="mt-1 text-2xl font-bold">What needs care today?</h1>
        <p className="mt-2 text-sm leading-relaxed text-[#4E6356]">
          Watering and fertilizing stay on separate lists, so the two dates cannot be mixed up.
        </p>
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-extrabold">Watering due · {waterDue.length}</h2>
        {waterDue.length === 0 ? (
          <EmptyState title="No watering due" body="Every plant is either watered or snoozed. Check back on the next due day." />
        ) : (
          waterDue.map((plant) => {
            const due = waterDueDate(plant, today);
            const overdue = dueStatus(due, today) === 'overdue';
            return (
              <article key={plant.id} className={`rounded-2xl border bg-white p-3 ${overdue ? 'border-[#E0A15A] bg-[#FFF8EE]' : 'border-[#D5E0D2]'}`}>
                <p className="text-sm font-bold">{plant.name}</p>
                <p className="text-xs text-[#4E6356]">{plant.room} · water {overdue ? 'overdue since' : 'due'} {formatDay(due)}</p>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <button type="button" onClick={() => onChange(logCare(shelf, plant.id, 'water', by))} className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-[#1F4D3A] text-xs font-bold text-white">Watered today</button>
                  <button type="button" onClick={() => onChange(snoozeCare(shelf, plant.id, 'water', by))} className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[#D5E0D2] text-xs font-bold">Snooze +2 days</button>
                </div>
              </article>
            );
          })
        )}
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-extrabold">Fertilizing due · {fertDue.length}</h2>
        {fertDue.length === 0 ? (
          <p className="rounded-2xl border border-[#D5E0D2] bg-white p-3 text-sm text-[#4E6356]">No fertilizing due today.</p>
        ) : (
          fertDue.map((plant) => {
            const due = fertilizeDueDate(plant, today);
            return (
              <article key={plant.id} className="rounded-2xl border border-[#E0C8B0] bg-[#FBF6F1] p-3">
                <p className="text-sm font-bold">{plant.name}</p>
                <p className="text-xs text-[#4E6356]">{plant.room} · fertilize due {due ? formatDay(due) : ''}</p>
                <button type="button" onClick={() => onChange(logCare(shelf, plant.id, 'fertilize', by))} className="mt-2 inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[#8A5A32] text-xs font-bold text-white">Fertilized today</button>
              </article>
            );
          })
        )}
      </section>

      {waterDue.length > 0 && (
        <Link to="/shelf" className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[#D5E0D2] bg-white text-xs font-bold">
          Use Water all due on the shelf
        </Link>
      )}
    </div>
  );
}
