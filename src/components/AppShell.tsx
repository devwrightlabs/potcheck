import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { CalendarDays, Home, Leaf, ListChecks, Ticket } from 'lucide-react';
import { BrandMark } from './BrandMark';
import type { PiUser } from '../utils/piSdk';

interface AppShellProps {
  user: PiUser | null;
  children: ReactNode;
}

const NAV_ITEMS = [
  { to: '/', label: 'Home', icon: Home },
  { to: '/shelf', label: 'Shelf', icon: Leaf },
  { to: '/today', label: 'Today', icon: ListChecks },
  { to: '/trip', label: 'Trip', icon: CalendarDays },
  { to: '/passes', label: 'Passes', icon: Ticket },
];

export function AppShell({ user, children }: AppShellProps) {
  const { pathname } = useLocation();
  const isSitter = pathname.startsWith('/sitter');

  return (
    <div className="min-h-dvh bg-[#E7EEE4] sm:py-4">
      <div className="print-only-full mx-auto flex min-h-dvh w-full max-w-[430px] flex-col bg-[#F4F7F1] text-[#1C2B22] shadow-[0_10px_40px_rgba(28,43,34,0.08)] sm:min-h-[calc(100dvh-2rem)] sm:rounded-[32px] sm:border sm:border-[#D5E0D2]">
        <header className="no-print sticky top-0 z-30 flex items-center justify-between border-b border-[#D5E0D2] bg-[#F4F7F1]/95 px-4 py-3 backdrop-blur-md sm:rounded-t-[32px]">
          <Link to="/" className="inline-flex min-h-[44px] items-center gap-2.5 rounded-xl pr-2">
            <BrandMark size={34} />
            <div className="leading-tight">
              <span className="block text-base font-bold tracking-tight">PotCheck</span>
              <span className="block text-xs font-semibold text-[#4E6356]">Household plant shelf</span>
            </div>
          </Link>
          {user ? (
            <span className="inline-flex min-h-[36px] items-center rounded-full border border-[#C9DDCB] bg-[#E7F3E9] px-3 text-xs font-bold text-[#1F4D3A]">
              @{user.username}
            </span>
          ) : isSitter ? (
            <span className="inline-flex min-h-[36px] items-center rounded-full border border-[#D5E0D2] bg-white px-3 text-xs font-bold text-[#4E6356]">
              Sitter view
            </span>
          ) : null}
        </header>
        <main className="flex-1 px-4 pb-28 pt-4">{children}</main>
        {!isSitter && (
          <nav
            aria-label="Primary navigation"
            className="no-print fixed bottom-0 left-1/2 z-30 w-full max-w-[430px] -translate-x-1/2 border-t border-[#D5E0D2] bg-[#F4F7F1]/95 px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-1.5 backdrop-blur-md sm:sticky sm:left-0 sm:translate-x-0 sm:rounded-b-[32px]"
          >
            <ul className="grid grid-cols-5 gap-1">
              {NAV_ITEMS.map(({ to, label, icon: Icon }) => {
                const active = to === '/' ? pathname === '/' : pathname.startsWith(to);
                return (
                  <li key={to}>
                    <Link
                      to={to}
                      aria-current={active ? 'page' : undefined}
                      className={`flex min-h-[48px] flex-col items-center justify-center gap-0.5 rounded-2xl text-xs font-bold ${
                        active ? 'bg-[#1F4D3A]/12 text-[#1F4D3A]' : 'text-[#4E6356]'
                      }`}
                    >
                      <Icon className="h-5 w-5" aria-hidden="true" />
                      <span>{label}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
        )}
      </div>
    </div>
  );
}
