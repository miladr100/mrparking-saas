import type { Repositories } from "../database/types";
import { fail } from "../operations";
import { canonical, type Change, protocolVersion } from "./protocol";

export async function loadMeta<T>(r: Repositories, key: string, fallback: T): Promise<T> {
  const record = await r.sync_meta.one({ key });
  return record ? JSON.parse(record.value) : fallback;
}
export async function saveMeta(r: Repositories, key: string, value: unknown) {
  const serialized = JSON.stringify(value);
  if (await r.sync_meta.one({ key })) await r.sync_meta.update({ key }, { value: serialized });
  else await r.sync_meta.insert({ key, value: serialized });
}
export type Bootstrap = { cutoff: number; complete: number; approvedAt: number; origin: string };
export type Progress = {
  cursor: number; lastContact: number | null; lastSync: number | null; errors: number;
  lastError: string | null; retryAt: number;
};
export const initialProgress: Progress = { cursor: 0, lastContact: null, lastSync: null, errors: 0, lastError: null, retryAt: 0 };
export async function appendEvent(r: Repositories, installation: string, type: string, changes: Change[]) {
  const record = changes.find(({ table }) => table !== "audit") ?? changes[0];
  const payload = canonical({ changes });
  if (Buffer.byteLength(payload) > 1_400_000) fail("Evento de sincronización demasiado grande");
  return r.outbox.insert({
    at: Date.now(), type, installation, record: record ? String(record.row.uuid ?? record.row.id) : "",
    version: protocolVersion, payload, sent: 0, attempts: 0, last_attempt: null, confirmed: null, error: null,
  });
}
