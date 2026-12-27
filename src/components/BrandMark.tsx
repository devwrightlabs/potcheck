interface BrandMarkProps {
  size?: number;
  className?: string;
}

export function BrandMark({ size = 36, className = '' }: BrandMarkProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true" className={className}>
      <rect width="64" height="64" rx="16" fill="#1F4D3A" />
      <path d="M32 14c-1 7-7 9-7 15 0 4 3 7 7 7s7-3 7-7c0-6-6-8-7-15z" fill="#8FCB9B" />
      <path d="M22 24c-6 1-9 5-8 9 4 1 8-2 9-6 .3-1.2-.2-2.4-1-3z" fill="#5EAE78" />
      <path d="M42 24c6 1 9 5 8 9-4 1-8-2-9-6-.3-1.2.2-2.4 1-3z" fill="#5EAE78" />
      <path d="M18 38h28l-3 16H21L18 38z" fill="#C4653A" />
      <path d="M16 34h32v5H16z" fill="#E08A5A" />
      <circle cx="46" cy="46" r="9" fill="#F4F7F1" />
      <path d="M42 46.2l2.6 2.6 5.2-5.4" stroke="#1F4D3A" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
