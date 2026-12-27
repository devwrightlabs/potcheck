import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { addDays, buildIcs, formatDay, planTripCoverage, plantsDueTwice, todayIso, tripTaskCount, type ShelfState } from '../utils/care';
import { EmptyState } from '../components/StateViews';
import type { PiUser } from '../utils/piSdk';

export function TripPage({
  user,
  shelf,
  sitterSeason,
}: {
  user: PiUser | null;
  shelf: ShelfState;
  sitterSeason: boolean;
}) {
  const today = todayIso();
  const [start, setStart] = useState(today);
  const [end, setEnd] = useState(addDays(today, 6));
  const days = useMemo(() => planTripCoverage(shelf.plants, start, end, today), [shelf.plants, start, end, today]);
  const total = tripTaskCount(days);
  const twice = plantsDueTwice(days, 'water');

  function downloadIcs() {
    if (!sitterSeason) return;
    const blob = new Blob([buildIcs(days)], { type: 'text/calendar' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'potcheck-trip.ics';
    a.click();
    URL.revokeObjectURL(url);
  }

  if (!user) {
    return (
      <EmptyState
        title="Plan the days you will be away"
        body="Sign in with Pi, add your plants, then PotCheck builds a day-by-day sitter plan for the trip."
        action={<Link to="/" className="inline-flex min-h-[44px] items-center rounded-xl bg-[#1F4D3A] px-4 text-sm font-bold text-white">Go to Sign in with Pi</Link>}
      />
    );
  }

  return (
    <div className="space-y-4">
      <section>
        <p className="text-xs font-bold uppercase tracking-wider text-[#C4653A]">Trip Coverage Planner</p>
        <h1 className="mt-1 text-2xl font-bold">What will come due while you are away?</h1>
        <p className="mt-2 text-sm leading-relaxed text-[#4E6356]">
          Pick the trip dates. PotCheck projects each plant’s watering and fertilizing days, and flags any plant that needs water more than once.
        </p>
      </section>

      <div className="grid grid-cols-2 gap-2">
        <label className="block text-xs font-bold">
          Leave
          <input type="date" value={start} onChange={(e) => setStart(e.target.value)} className="mt-1 min-h-[44px] w-full rounded-xl border border-[#D5E0D2] bg-white px-2 text-sm" />
        </label>
        <label className="block text-xs font-bold">
          Back
          <input type="date" value={end} onChange={(e) => setEnd(e.target.value)} className="mt-1 min-h-[44px] w-full rounded-xl border border-[#D5E0D2] bg-white px-2 text-sm" />
        </label>
      </div>

      {shelf.plants.length === 0 ? (
        <EmptyState
          title="Add plants before planning"
          body="The trip plan uses each plant’s last care and interval."
          action={<Link to="/shelf" className="inline-flex min-h-[44px] items-center rounded-xl bg-[#1F4D3A] px-4 text-sm font-bold text-white">Add a plant</Link>}
        />
      ) : end < start ? (
        <p className="rounded-2xl border border-[#E7C7B4] bg-[#FFF8F4] p-3 text-sm text-[#8A3E22]" role="alert">The return date is before the leave date.</p>
      ) : (
        <>
          <p className="rounded-2xl bg-[#E7F3E9] px-3 py-3 text-sm font-semibold text-[#1F4D3A]">
            {total === 0 ? 'No care tasks fall inside this trip.' : `${total} care task${total === 1 ? '' : 's'} across the trip.`}
            {twice.length > 0 ? ` Water twice: ${twice.join(', ')}.` : ''}
          </p>
          <ol className="space-y-2">
            {days.map((day) => (
              <li key={day.date} className="rounded-2xl border border-[#D5E0D2] bg-white p-3">
                <p className="text-sm font-bold">{formatDay(day.date)}</p>
                {day.tasks.length === 0 ? (
                  <p className="mt-1 text-xs text-[#4E6356]">No care scheduled.</p>
                ) : (
                  <ul className="mt-1 space-y-1">
                    {day.tasks.map((task, idx) => (
                      <li key={task.plantId + task.kind + idx} className="text-sm">
                        {task.kind === 'water' ? 'Water' : 'Fertilize'} {task.plantName} · {task.room}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ol>
        </>
      )}

      <button
        type="button"
        onClick={downloadIcs}
        disabled={!sitterSeason}
        className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[#D5E0D2] bg-white text-xs font-bold disabled:opacity-60"
      >
        {sitterSeason ? 'Download trip calendar' : 'Trip calendar is in Sitter Season Pack'}
      </button>
      <Link to="/sitter" className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[#1F4D3A] text-xs font-bold text-white">
        Put this plan on a sitter link
      </Link>
    </div>
  );
}
