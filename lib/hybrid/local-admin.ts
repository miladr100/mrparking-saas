import { randomUUID } from "node:crypto";
import type { Repositories, Repository, Store } from "../database/types";
import { fail, type Input } from "../operations";
import { createHybridBackup } from "./backup";
import { localTasks, recordBackup } from "./local-commands";
import { appendEvent, initialProgress, loadMeta, saveMeta, type Bootstrap } from "./local-state";
import { canonical, cloudOrigin, operationalEntities, project, syncSecret, type Change } from "./protocol";

type Row = Input & { id: number };
const key = (installation: string, name: string) => installation + ":" + name;
export const hybridConfigured = () => Boolean(process.env.CLOUD_URL && process.env.SYNC_SECRET);

export async function localStatus(r: Repositories, installation: string, admin = false) {
  const bootstrap = await loadMeta<Bootstrap | null>(r, key(installation, "bootstrap"), null);
  const progress = await loadMeta(r, key(installation, "progress"), initialProgress);
  const pending = admin ? await r.outbox.count({ installation, sent: 0, id: { gt: bootstrap?.cutoff ?? 0 } }) : null;
  return {
    configured: hybridConfigured(), approved: !!bootstrap, ready: !!bootstrap && progress.cursor >= bootstrap.complete,
    lastSync: progress.lastSync, lastContact: progress.lastContact, errors: progress.errors,
    lastError: progress.lastError, cursor: progress.cursor, pending, connected: !!progress.lastContact &&
      Date.now() - progress.lastContact < 150_000 && !progress.lastError,
    ...(admin ? { tasks: await localTasks(r, installation) } : {}),
  };
}

export async function authorizeBootstrap(r: Repositories, installation: string, actor: number) {
  if (!hybridConfigured()) fail("Configure la conexión remota antes de autorizar la carga inicial", 409);
  const origin = cloudOrigin(process.env.CLOUD_URL);
  syncSecret(process.env.SYNC_SECRET);
  const label = key(installation, "bootstrap");
  const current = await loadMeta<Bootstrap | null>(r, label, null);
  if (current) {
    if (current.origin !== origin) fail("El destino difiere del autorizado para la carga inicial", 409);
    return current;
  }
  const latest = (await r.outbox.list(undefined, { order: "id", descending: true, limit: 1 }))[0];
  const cutoff = latest?.id ?? 0;
  await r.audit.insert({ at: Date.now(), user_id: actor, action: "sync/bootstrap", detail: "{}" });
  let rows: Change[] = [], bytes = 0;
  async function add(change: Change) {
    const size = Buffer.byteLength(canonical(change));
    if (rows.length && (rows.length >= 30 || bytes + size > 900_000)) {
      await appendEvent(r, installation, "BOOTSTRAP_ROWS", rows);
      rows = [];
      bytes = 0;
    }
    rows.push(change);
    bytes += size;
  }
  for (const table of operationalEntities) {
    const repo = r[table] as unknown as Repository<Row>;
    let cursor = 0;
    while (true) {
      const page = await repo.list({ id: { gt: cursor } }, { order: "id", limit: 100 });
      if (!page.length) break;
      for (const row of page) await add(project(table, row));
      cursor = page[page.length - 1].id;
    }
  }
  const prefix = "backup:" + installation + ":";
  for (const entry of await r.sync_meta.list({ key: { gte: prefix, lt: prefix + "~" } })) await add(JSON.parse(entry.value));
  if (rows.length) await appendEvent(r, installation, "BOOTSTRAP_ROWS", rows);
  const end = await appendEvent(r, installation, "BOOTSTRAP_COMPLETE", []);
  const snapshot = { cutoff, complete: end.id, approvedAt: Date.now(), origin };
  await saveMeta(r, label, snapshot);
  return snapshot;
}

export async function backupLocally(store: Store, installation: string, kind: "automatic" | "manual") {
  const backup = await createHybridBackup(randomUUID(), kind);
  await store.transaction((r) => recordBackup(r, installation, backup));
  return { result: backup.result, id: backup.uuid };
}
