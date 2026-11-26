export type Rate = { minutes: number; cents: number };
export function quote(minutes: number, rates: Rate[], tolerance: number) {
  if (
    !Number.isSafeInteger(minutes) ||
    minutes < 0 ||
    !Number.isSafeInteger(tolerance) ||
    tolerance < 0 ||
    !rates.length ||
    rates.some(
      (r) =>
        !Number.isSafeInteger(r.minutes) ||
        r.minutes <= 0 ||
        !Number.isSafeInteger(r.cents) ||
        r.cents <= 0,
    ) ||
    new Set(rates.map((r) => r.minutes)).size !== rates.length
  )
    throw Error("Tarifas inválidas");
  const sorted = [...rates].sort((a, b) => a.minutes - b.minutes),
    max = sorted.at(-1)!;
  const effective = Math.max(1, minutes - tolerance),
    blocks = Math.floor(effective / max.minutes),
    rest = effective % max.minutes,
    extra = rest ? sorted.find((r) => r.minutes >= rest)! : null;
  return {
    minutes,
    billed: blocks * max.minutes + (extra?.minutes ?? 0),
    cents: blocks * max.cents + (extra?.cents ?? 0),
  };
}
