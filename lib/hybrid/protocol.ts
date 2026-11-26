import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { applySettings, fail, integer, object, type Input } from "../operations";
import { defaultConfiguration } from "../database/bootstrap";

export const replicaDatabase = "estacionamiento_hybrid";
export const protocolVersion = 2;
export const maxBodyBytes = 1_500_000;
export const maxBatch = 100;
export const clockWindow = 5 * 60_000;
export const isUuid = (value: unknown): value is string => typeof value === "string" &&
  /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);
export const installationPattern = /^[a-zA-Z0-9_-]{1,80}$/;
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function cloudOrigin(raw: string | undefined) {
  if (!raw) throw Error("Configure CLOUD_URL");
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" ||
    url.search || url.hash || url.port || !url.hostname.endsWith(".vercel.app") &&
    !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(url.hostname))
    throw Error("CLOUD_URL debe ser el origen HTTPS autorizado");
  return url.origin;
}

export function syncSecret(raw: string | undefined) {
  if (!raw || raw.length < 32 || raw.length > 256) throw Error("Configure SYNC_SECRET (32–256 caracteres)");
  return raw;
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.entries(value).filter(([, v]) => v !== undefined).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([k,v]) => JSON.stringify(k) + ":" + canonical(v)).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

function signature(secret: string, method: string, path: string, installation: string, stamp: string, nonce: string, body: string) {
  return createHmac("sha256", secret).update([method, path, installation, stamp, nonce, digest(body)].join("\n")).digest();
}
export function signedHeaders(secret: string, method: string, path: string, installation: string, body: string, now = Date.now(), nonce = randomUUID()) {
  const stamp = String(now);
  return {
    "content-type": "application/json",
    "x-sync-installation": installation, "x-sync-time": stamp, "x-sync-request": nonce,
    "x-sync-signature": signature(secret, method, path, installation, stamp, nonce, body).toString("hex"),
  };
}
export function verifyRequest(secret: string, method: string, path: string, installation: string, headers: Headers, body: string, now = Date.now()) {
  const stamp = headers.get("x-sync-time") ?? "";
  const nonce = headers.get("x-sync-request");
  const value = headers.get("x-sync-signature") ?? "";
  const timestamp = Number(stamp);
  if (headers.get("x-sync-installation") !== installation || !isUuid(nonce) ||
    !/^\d{13}$/.test(stamp) || Math.abs(timestamp - now) > clockWindow || !/^[a-f0-9]{64}$/.test(value) ||
    !timingSafeEqual(Buffer.from(value, "hex"), signature(secret, method, path, installation, stamp, nonce, body)))
    fail("Solicitud de sincronización no autenticada", 401);
  return nonce;
}

const fields = {
  settings: "id config",
  users: "id uuid username role active",
  cash: "id uuid day opened closed opening counted opened_by closed_by",
  vehicles: "id uuid plate model color mode snapshot entered exited status entry_user exit_user terminal total",
  payments: "id uuid vehicle_id cash_id method amount received change at user_id reversed",
  movements: "id uuid cash_id amount at user_id",
  audit: "id uuid at user_id action detail",
  backup: "id uuid at size result kind",
} as const;
export type Entity = keyof typeof fields;
export const operationalEntities = ["settings", "users", "cash", "vehicles", "payments", "movements", "audit"] as const;
export type Change = { table: Entity; row: Input & { id: number } };
export const eventTypes: Record<string, string> = {
  entry: "VEHICLE_ENTERED", exit: "VEHICLE_EXITED", "vehicle/edit": "PARKING_UPDATED",
  "vehicle/cancel": "PARKING_CANCELLED", "cash/open": "CASH_OPENED", "cash/close": "CASH_CLOSED",
  movement: "CASH_MOVEMENT_CREATED", settings: "SETTINGS_UPDATED", users: "USER_CREATED",
  "users/edit": "USER_UPDATED", "users/delete": "USER_DEACTIVATED", "cash/password": "CASH_AUTHORIZATION_UPDATED",
  "payment/reversal": "PAYMENT_REVERSED", "remote/result": "COMMAND_APPLIED",
};

export const generalFields = ["name", "address", "capacity", "paper", "hours", "holidays"] as const;
const configurationFields = [...generalFields, "rates", "daily", "tolerance"] as const;
function safeConfig(value: unknown) {
  const input = object(value);
  const config = applySettings(defaultConfiguration(),
    Object.fromEntries(configurationFields.filter((key) => Object.hasOwn(input, key)).map((key) => [key, input[key]])));
  return { ...config, tariffVersion: integer(input.tariffVersion ?? 1, 1) };
}
const auditActions = new Set([...Object.keys(eventTypes), "users/reactivate", "sync/bootstrap", "sync/command", "sync/local-task"]);

export function project(table: Entity, source: Input): Change {
  const row = Object.fromEntries(fields[table].split(" ").map((field) => [field, source[field]])) as Change["row"];
  if (table === "settings") row.config = safeConfig(typeof row.config === "string" ? JSON.parse(row.config) : row.config);
  if (table === "vehicles") {
    row.snapshot = canonical(safeConfig(typeof row.snapshot === "string" ? JSON.parse(row.snapshot) : row.snapshot));
    row.model ??= null;
    row.color ??= null;
    row.terminal ??= null;
  }
  if (table === "audit") {
    const detail = typeof row.detail === "string" ? JSON.parse(row.detail) : row.detail;
    const safe: Input = {};
    if (detail && typeof detail === "object") {
      if (Number.isSafeInteger(detail.id)) safe.id = detail.id;
      if (isUuid(detail.uuid)) safe.uuid = detail.uuid;
      if (isUuid(detail.commandId)) safe.commandId = detail.commandId;
    }
    row.action = auditActions.has(String(row.action)) ? row.action : "archive";
    row.detail = safe;
  }
  return { table, row };
}

const enumFields: Record<string, readonly unknown[]> = {
  mode: ["time", "daily"], status: ["ACTIVE", "COMPLETED", "CANCELLED"], method: ["cash", "card"],
  role: ["admin", "operator"], active: [0, 1], reversed: [0, 1], result: ["ok", "failed"], kind: ["automatic", "manual", "remote"],
};
const nullable = new Set(["closed", "counted", "closed_by", "exited", "exit_user", "total", "model", "color", "terminal"]);
const textFields = new Set(["day", "plate", "model", "color", "username", "terminal", "action"]);
export function checkedChange(raw: unknown): Change {
  const incoming = object(raw), table = incoming.table;
  if (typeof table !== "string" || !Object.hasOwn(fields, table)) fail("Entidad de sincronización inválida");
  const row = object(incoming.row);
  const projected = project(table as Entity, row);
  if (canonical(incoming) !== canonical(projected)) fail("El evento contiene campos no autorizados");
  integer(row.id, 1);
  if (table === "settings" ? row.id !== 1 : !isUuid(row.uuid)) fail("Identidad de entidad inválida");
  for (const field of fields[table as Entity].split(" ")) {
    if (["id", "uuid", "config", "detail", "snapshot"].includes(field)) continue;
    const value = row[field];
    if (value === null && nullable.has(field)) continue;
    if (Object.hasOwn(enumFields, field)) {
      if (!enumFields[field].includes(value)) fail("Valor de entidad inválido");
    } else if (textFields.has(field)) {
      if (typeof value !== "string" || value.length > 200) fail("Valor de entidad inválido");
    } else integer(value, field === "amount" && table === "movements" ? Number.MIN_SAFE_INTEGER : 0);
  }
  return projected;
}

export type WireEvent = { id: string; sequence: number; previous: number; at: number; type: string; changes: Change[] };
export function checkedEvent(value: unknown): WireEvent {
  const b = object(value);
  const type = b.type, id = b.id;
  if (!isUuid(id) || typeof type !== "string" ||
    !["BOOTSTRAP_ROWS", "BOOTSTRAP_COMPLETE", "TARIFF_PUBLISHED", "BACKUP_COMPLETED", "BACKUP_FAILED", ...Object.values(eventTypes)].includes(type) ||
    !Array.isArray(b.changes) || b.changes.length > maxBatch || (b.changes.length === 0) !== (type === "BOOTSTRAP_COMPLETE"))
    fail("Evento de sincronización inválido");
  const event = { id, type, sequence: integer(b.sequence, 1), previous: integer(b.previous), at: integer(b.at, 1), changes: b.changes.map(checkedChange) };
  if (event.previous >= event.sequence || canonical(b) !== canonical(event)) fail("Evento de sincronización inválido");
  return event;
}
export const revision = (change: Change) => digest(canonical(change));
