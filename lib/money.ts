export const MAX_CENTS = 100_000_000_000;

export function pesosToCents(value: unknown): number {
  if (typeof value !== "string") return NaN;
  const cleaned = value.trim();
  if (!/^(?:\d{1,12}(?:\.\d{0,2})?|\.\d{1,2})$/.test(cleaned)) return NaN;
  const [whole, fractional = ""] = cleaned.split(".");
  const amount = Number(whole) * 100 + Number(fractional.padEnd(2, "0"));
  return amount <= MAX_CENTS ? amount : NaN;
}

const currency = new Intl.NumberFormat("es-MX", { style: "currency", currency: "MXN" });
export function formatMxn(cents: number) {
  return currency.format(cents / 100);
}
