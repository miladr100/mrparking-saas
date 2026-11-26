import { mkdir, rename, stat, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";

export async function createHybridBackup(id: string, kind: "remote" | "manual" | "automatic") {
  const { DatabaseSync } = await import("node:sqlite");
  const folder = resolve(process.env.BACKUP_DIR || "./backups");
  const output = resolve(folder, "parking-hybrid-" + id + ".sqlite");
  const temporary = output + "." + randomUUID() + ".tmp";
  let database: InstanceType<typeof DatabaseSync> | undefined;
  try {
    await mkdir(folder, { recursive: true });
    const existing = await stat(output).catch(() => null);
    if (existing) return { uuid: id, at: Math.floor(existing.mtimeMs), size: existing.size, result: "ok", kind };
    database = new DatabaseSync(resolve(process.env.SQLITE_PATH || "./data/parking.sqlite"), { readOnly: true });
    database.exec("PRAGMA busy_timeout=5000");
    database.prepare("VACUUM INTO ?").run(temporary);
    await rename(temporary, output);
    return { uuid: id, at: Date.now(), size: (await stat(output)).size, result: "ok", kind };
  } catch {
    await unlink(temporary).catch(() => {});
    return { uuid: id, at: Date.now(), size: 0, result: "failed", kind };
  } finally { database?.close(); }
}
