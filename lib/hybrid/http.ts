import { NextResponse, type NextRequest } from "next/server";
import { fail, OperationError, object } from "../operations";
import { installationPattern, maxBodyBytes, protocolVersion, syncSecret } from "./protocol";

export const reply = (value: unknown, status = 200) => NextResponse.json(value, {
  status, headers: { "Cache-Control": "private, no-store" },
});
export function failure(error: unknown) {
  return error instanceof OperationError ? reply({ error: error.message }, error.status)
    : reply({ error: "Servicio de sincronización no disponible" }, 503);
}
export function replicaEnvironment() {
  if (process.env.APP_MODE !== "cloud" || process.env.CLOUD_ROLE !== "hybrid_replica")
    fail("Ruta no disponible", 404);
  const installation = process.env.INSTALLATION_ID;
  if (!installation || !installationPattern.test(installation)) throw Error("Configure INSTALLATION_ID");
  return { installation, secret: syncSecret(process.env.SYNC_SECRET) };
}
export function browserOrigin(req: NextRequest) {
  const origin = req.headers.get("origin"), host = req.headers.get("host") ?? req.nextUrl.host;
  if (req.headers.get("sec-fetch-site") === "cross-site" || !origin ||
    (origin !== "https://" + host && (!host.match(/^(localhost|127\.0\.0\.1)(:\d+)?$/) || origin !== "http://" + host)))
    fail("Origen inválido", 403);
}
export async function rawBody(req: Request, limit = maxBodyBytes) {
  if (!/^application\/json(?:;|$)/i.test(req.headers.get("content-type") ?? "")) fail("Datos inválidos", 415);
  const reader = req.body?.getReader();
  if (!reader) fail("Datos inválidos");
  let size = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let body = "";
  try {
    while (true) {
      const current = await reader.read();
      if (current.done) break;
      size += current.value.byteLength;
      if (size > limit) { await reader.cancel(); fail("Carga de sincronización demasiado grande", 413); }
      body += decoder.decode(current.value, { stream: true });
    }
    return body + decoder.decode();
  } finally { reader.releaseLock(); }
}
export function parse(body: string) {
  try { return object(JSON.parse(body)); } catch { fail("Datos inválidos"); }
}
export function checkProtocol(body: Record<string, unknown>) {
  if (body.protocol !== protocolVersion) fail("Versión de sincronización incompatible", 409);
}
