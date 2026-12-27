export function SupportPage() {
  return (
    <div className="space-y-4">
      <section>
        <p className="text-xs font-bold uppercase tracking-wider text-[#1F4D3A]">Support</p>
        <h1 className="mt-1 text-2xl font-bold">How PotCheck keeps the shelf honest</h1>
      </section>
      <article className="rounded-3xl border border-[#D5E0D2] bg-white p-4">
        <h2 className="text-sm font-extrabold">Where is my shelf stored?</h2>
        <p className="mt-1 text-sm leading-relaxed text-[#4E6356]">
          Plants and care logs stay on this device. Photos stay in this browser. Sitter links carry a copy of the shelf in the link itself, so no database is required.
        </p>
      </article>
      <article className="rounded-3xl border border-[#D5E0D2] bg-white p-4">
        <h2 className="text-sm font-extrabold">How does a sitter report back?</h2>
        <p className="mt-1 text-sm leading-relaxed text-[#4E6356]">
          After marking care, the sitter creates a report link. Open that link on the household shelf to import the updates.
        </p>
      </article>
      <article className="rounded-3xl border border-[#D5E0D2] bg-white p-4">
        <h2 className="text-sm font-extrabold">Payments</h2>
        <p className="mt-1 text-sm leading-relaxed text-[#4E6356]">
          Passes are one-time Pi payments through PegPay. PotCheck never asks for a seed phrase and does not unlock a pass unless the payment is verified.
        </p>
      </article>
      <p className="text-center text-xs text-[#4E6356]">Independent app by DevWright Labs · Powered by PegPay</p>
    </div>
  );
}
