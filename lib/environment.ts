export type AppMode = "local" | "cloud" | "hybrid";
export type CloudRole = "standalone" | "hybrid_replica";

export function environment(): { mode: AppMode; role: CloudRole; timeZone: string; installation?: string } {
  const mode = process.env.APP_MODE ?? "local";
  const role = process.env.CLOUD_ROLE ?? "standalone";
  if (mode !== "local" && mode !== "cloud" && mode !== "hybrid") throw Error("APP_MODE invÃ¡lido");
  if (role !== "standalone" && role !== "hybrid_replica") throw Error("CLOUD_ROLE invÃ¡lido");
  const timeZone = process.env.PARKING_TZ || "America/Mexico_City";
  new Intl.DateTimeFormat("es-MX", { timeZone });
  const installation = process.env.INSTALLATION_ID;
  if (mode === "hybrid" && (!installation || !/^[a-zA-Z0-9_-]{1,80}$/.test(installation)))
    throw Error("Configure INSTALLATION_ID");
  return { mode, role, timeZone, installation };
}

const dateFormatters = new Map<string, Intl.DateTimeFormat>();
export function businessDay(timeZone: string, timestamp = Date.now()) {
  let formatter = dateFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    dateFormatters.set(timeZone, formatter);
  }
  return formatter.format(timestamp);
}
