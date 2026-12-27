import type { ReactNode } from 'react';

export function EmptyState({ title, body, action }: { title: string; body: string; action?: ReactNode }) {
  return (
    <section className="rounded-3xl border border-dashed border-[#C9D6C6] bg-white p-5 text-center">
      <h2 className="text-lg font-bold text-[#1C2B22]">{title}</h2>
      <p className="mt-2 text-sm leading-relaxed text-[#4E6356]">{body}</p>
      {action ? <div className="mt-4">{action}</div> : null}
    </section>
  );
}

export function LoadingState({ label = 'Loading your shelf…' }: { label?: string }) {
  return (
    <section className="rounded-3xl border border-[#D5E0D2] bg-white p-5" aria-live="polite">
      <p className="text-sm font-bold text-[#1F4D3A]">{label}</p>
      <div className="mt-3 h-3 w-2/3 animate-pulse rounded-full bg-[#D5E0D2]" />
      <div className="mt-2 h-3 w-1/2 animate-pulse rounded-full bg-[#E7EEE4]" />
    </section>
  );
}

export function ErrorState({ title, body, action }: { title: string; body: string; action?: ReactNode }) {
  return (
    <section className="rounded-3xl border border-[#E7C7B4] bg-[#FFF8F4] p-5" role="alert">
      <h2 className="text-lg font-bold text-[#8A3E22]">{title}</h2>
      <p className="mt-2 text-sm leading-relaxed text-[#6A4638]">{body}</p>
      {action ? <div className="mt-4">{action}</div> : null}
    </section>
  );
}

export function SuccessBanner({ message }: { message: string }) {
  return (
    <p className="rounded-2xl border border-[#C9DDCB] bg-[#E7F3E9] px-3 py-3 text-sm font-semibold text-[#1F4D3A]" role="status">
      {message}
    </p>
  );
}
