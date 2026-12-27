# PotCheck

Shared household plant-watering and plant-sitter tracker by DevWright Labs.

PotCheck records what was watered and what was fertilized on separate rows, and lets a plant-sitter open a link with no account.

## Stack

- React 19, Vite, TypeScript, Tailwind CSS
- Cloudflare Pages worker with PiNet framing CSP and 404 `X-Robots-Tag: noindex, nofollow`
- On-device shelf storage and IndexedDB photos
- Encoded sitter links and sitter report links (no database)
- Pi Auth only
- Public PegPay quotes, displayed in Pi only, non-custodial
- Paid passes unlock only after server-side payment verification

## Scripts

```bash
npm test
npm run build
```

Not deployed. Prepared for CTO Ship Gate.
