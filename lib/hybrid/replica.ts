import { randomUUID } from "node:crypto";
import type { Db, ClientSession } from "mongodb";
import { backendStage } from "../backend-errors";
import { mongoDatabase } from "../database/mongo";
import { fail, integer, object, text } from "../operations";
import { canonical, checkedEvent, digest, isUuid, maxBatch, revision, type Change } from "./protocol";
import { checkedCommand, type Command, type CommandResult } from "./commands";

type Installation = {
  _id: "replica"; installation: string; cursor: number; ready: boolean; gate: number; contact: number;
  synced: number | null; commandSequence: number; createdAt: number;
};
type ReplicaRow = Change & { _id: string; installation: string; entityUuid: string; revision: string; sequence: number };
const installations = (db: Db) => db.collection<Installation>("sync_installations");
export const records = (db: Db) => db.collection<ReplicaRow>("sync_records");
const inbox = (db: Db) => db.collection<{ _id: string; installation: string; sequence: number; fingerprint: string; at: number }>("sync_inbox");
export const commands = (db: Db) => db.collection<Command>("sync_commands");
let loading: Promise<Awaited<ReturnType<typeof mongoDatabase>>> | undefined;

export function replica() {
  return loading ??= initialize().catch((error) => { loading = undefined; throw error; });
}
async function initialize() {
  const connection = await mongoDatabase("hybrid_replica");
  const { db } = connection;
  const existing = await backendStage("mongodb.replica.listCollections", () => db.listCollections({}, { nameOnly: true }).toArray());
  if (existing.some(({ name }) => !name.startsWith("sync_") && !name.startsWith("remote_auth_")))
    fail("La base de datos contiene datos incompatibles con la réplica", 409);
  await backendStage("mongodb.replica.indexes", () => Promise.all([
    records(db).createIndexes([
      { key: { installation: 1, table: 1, entityUuid: 1 }, unique: true },
      { key: { installation: 1, table: 1, "row.id": 1 }, unique: true },
    ]),
    inbox(db).createIndex({ installation: 1, sequence: 1 }, { unique: true }),
    commands(db).createIndexes([
      { key: { id: 1 }, unique: true }, { key: { installation: 1, sequence: 1 }, unique: true },
      { key: { installation: 1, status: 1, sequence: 1 } },
    ]),
    db.collection("sync_requests").createIndex({ expires: 1 }, { expireAfterSeconds: 0 }),
    db.collection("sync_attempts").createIndex({ expires: 1 }, { expireAfterSeconds: 0 }),
    db.collection("remote_auth_sessions").createIndex({ expires: 1 }, { expireAfterSeconds: 0 }),
    db.collection("remote_auth_attempts").createIndex({ expires: 1 }, { expireAfterSeconds: 0 }),
    db.collection("remote_auth_credentials").createIndex({ installation: 1, username: 1 }, { unique: true }),
    db.collection("remote_auth_audit").createIndex({ installation: 1, at: 1 }),
    db.collection("sync_command_requests").createIndex({ installation: 1, at: 1 }),
  ]));
  return connection;
}
export async function claim(db: Db, installation: string) {
  const existing = await installations(db).findOne({ _id: "replica" });
  if (existing) {
    if (existing.installation !== installation) fail("La réplica pertenece a otra instalación", 409);
    return;
  }
  if (await records(db).findOne({}) || await inbox(db).findOne({}) || await commands(db).findOne({}))
    fail("La réplica contiene datos sin un punto de control compatible", 409);
  try {
    await installations(db).insertOne({ _id: "replica", installation, cursor: 0, ready: false, gate: 0,
      contact: 0, synced: null, commandSequence: 0, createdAt: Date.now() });
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
    const owner = await installations(db).findOne({ _id: "replica" });
    if (!owner || owner.installation !== installation) fail("La réplica pertenece a otra instalación", 409);
  }
}

export async function consumeRequest(db: Db, installation: string, nonce: string) {
  const minute = Math.floor(Date.now() / 60_000);
  const limits = db.collection<{ _id: string; count: number; expires: Date }>("sync_attempts");
  let rate;
  try {
    rate = await limits.findOneAndUpdate({ _id: installation + ":" + minute }, {
      $setOnInsert: { expires: new Date((minute + 2) * 60_000) }, $inc: { count: 1 },
    }, { upsert: true, returnDocument: "after" });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) fail("Intente nuevamente", 429);
    throw error;
  }
  if (!rate || rate.count > 240) fail("Límite de solicitudes de sincronización", 429);
  try {
    await db.collection<{ _id: string; expires: Date }>("sync_requests").insertOne({
      _id: installation + ":" + nonce, expires: new Date(Date.now() + 11 * 60_000),
    });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) fail("Solicitud de sincronización repetida", 409);
    throw error;
  }
}
export async function replicaTransaction<T>(installation: string, write: boolean,
  work: (db: Db, session: ClientSession, state: Installation) => Promise<T>) {
  const { client, db } = await replica();
  return client.withSession((session) => session.withTransaction(async () => {
    const filter = { _id: "replica" as const, installation };
    const state = write
      ? await installations(db).findOneAndUpdate(filter, { $inc: { gate: 1 } }, { session, returnDocument: "after" })
      : await installations(db).findOne(filter, { session });
    if (!state) fail("La instalación todavía no ha iniciado la sincronización", 409);
    return work(db, session, state);
  }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } }));
}
export async function handshake(installation: string) {
  const { db } = await replica();
  await claim(db, installation);
  return replicaTransaction(installation, true, async (db, session, state) => {
    const now = Date.now();
    await installations(db).updateOne({ _id: "replica", installation }, { $set: { contact: now } }, { session });
    return { cursor: state.cursor, ready: state.ready, serverTime: now };
  });
}

export async function ingest(installation: string, value: unknown) {
  const raw = object(value);
  if (Object.keys(raw).some((key) => !["protocol", "events"].includes(key)) || raw.protocol !== 2 ||
    !Array.isArray(raw.events) || !raw.events.length || raw.events.length > maxBatch) fail("Lote de sincronización inválido");
  const events = raw.events.map(checkedEvent);
  return replicaTransaction(installation, true, async (db, session, state) => {
    let { cursor, ready } = state;
    const acknowledged: string[] = [];
    for (const event of events) {
      const key = installation + ":" + event.id;
      const fingerprint = digest(canonical(event));
      const previous = await inbox(db).findOne({ _id: key }, { session });
      if (previous) {
        if (previous.fingerprint !== fingerprint) fail("Identificador de evento en conflicto", 409);
        acknowledged.push(event.id);
        continue;
      }
      if (event.sequence <= cursor || event.previous !== cursor) fail("Secuencia de sincronización inválida", 409);
      const initial = event.type.startsWith("BOOTSTRAP_");
      if (ready === initial) fail("Fase de sincronización inválida", 409);
      for (const change of event.changes) {
        const entityUuid = String(change.row.uuid ?? "settings");
        const filter = { installation, table: change.table, "row.id": change.row.id };
        const old = await records(db).findOne(filter, { session });
        if (old && old.entityUuid !== entityUuid) fail("Identidad de entidad en conflicto", 409);
        const row: ReplicaRow = { _id: installation + ":" + change.table + ":" + entityUuid,
          ...change, installation, entityUuid, revision: revision(change), sequence: event.sequence };
        await records(db).replaceOne({ ...filter, _id: row._id }, row, { session, upsert: true });
        if (change.table === "users" && (change.row.role !== "admin" || change.row.active !== 1))
          await db.collection("remote_auth_sessions").deleteMany({ installation, actorUuid: entityUuid }, { session });
      }
      if (event.type === "BOOTSTRAP_COMPLETE") ready = true;
      await inbox(db).insertOne({ _id: key, installation, sequence: event.sequence, fingerprint, at: Date.now() }, { session });
      cursor = event.sequence;
      acknowledged.push(event.id);
    }
    const now = Date.now();
    await installations(db).updateOne({ _id: "replica", installation }, { $set: { cursor, ready, contact: now, synced: now } }, { session });
    return { acknowledged, cursor, ready };
  });
}

export async function reserveCommands(installation: string) {
  return replicaTransaction(installation, true, async (db, session, state) => {
    if (!state.ready) return [];
    const now = Date.now(), query = { installation, status: { $in: ["PENDING", "PROCESSING"] as const } };
    await commands(db).updateMany({ ...query, status: "PENDING", expiresAt: { $lte: now } },
      { $set: { status: "EXPIRED", processedAt: now } }, { session });
    const head = await commands(db).find(query, { session }).sort({ sequence: 1 }).limit(1).next();
    if (!head || head.status === "PROCESSING" && (head.leaseUntil ?? 0) > now) return [];
    await commands(db).updateOne({ installation, id: head.id }, {
      $set: { status: "PROCESSING", leaseUntil: now + 60_000 }, $inc: { attempts: 1 },
    }, { session });
    return [{ ...head, _id: undefined, status: "PROCESSING" as const, attempts: head.attempts + 1 }];
  });
}
export async function acknowledge(installation: string, value: unknown) {
  const body = object(value), id = body.id, result = object(body.result);
  if (Object.keys(body).length !== 2 || Object.keys(result).length !== 2 || !isUuid(id) ||
    !["APPLIED", "REJECTED", "CONFLICT", "FAILED", "EXPIRED"].includes(String(result.status))) fail("Datos inválidos");
  const outcome = { status: result.status, message: text(result.message, 200) } as CommandResult;
  return replicaTransaction(installation, true, async (db, session) => {
    const command = await commands(db).findOne({ installation, id }, { session });
    if (!command) fail("Comando no encontrado", 404);
    if (command.result && canonical(command.result) === canonical(outcome)) return { ok: true };
    if (command.status !== "PROCESSING") fail("El comando no está reservado", 409);
    await commands(db).updateOne({ installation, id }, { $set: { status: outcome.status, processedAt: Date.now(), result: outcome },
      $unset: { leaseUntil: "" } }, { session });
    return { ok: true };
  });
}

export async function enqueueCommand(db: Db, session: ClientSession, state: Installation,
  body: unknown, actor: { username: string; actorUuid: string }, requestId: string | null) {
  if (!state.ready) fail("Complete la sincronización inicial", 409);
  const input = checkedCommand(body);
  if (requestId && !isUuid(requestId)) fail("Identificador de solicitud inválido");
  const requestKey = requestId ? state.installation + ":" + actor.actorUuid + ":" + requestId : null;
  const fingerprint = digest(canonical(input));
  const requests = db.collection<{ _id: string; installation: string; fingerprint: string; id: string; at: number }>("sync_command_requests");
  if (requestKey) {
    const previous = await requests.findOne({ _id: requestKey }, { session });
    if (previous) {
      if (previous.fingerprint !== fingerprint) fail("Solicitud de comando en conflicto", 409);
      const stored = await commands(db).findOne({ installation: state.installation, id: previous.id }, { session });
      if (!stored) fail("Comando no encontrado", 404);
      return { id: stored.id, status: stored.status };
    }
  }
  if (await commands(db).countDocuments({ installation: state.installation, status: { $in: ["PENDING", "PROCESSING"] } }, { session }) >= 250)
    fail("Hay demasiados comandos pendientes", 429);
  const now = Date.now();
  const command: Command = { ...input, id: randomUUID(), installation: state.installation,
    sequence: state.commandSequence + 1, requestedBy: actor.username, actorUuid: actor.actorUuid,
    requestedAt: now, expiresAt: now + 24 * 60 * 60_000, status: "PENDING", attempts: 0 };
  await commands(db).insertOne(command, { session });
  if (requestKey) await requests.insertOne({ _id: requestKey, installation: state.installation,
    fingerprint, id: command.id, at: now }, { session });
  await installations(db).updateOne({ _id: "replica", installation: state.installation },
    { $set: { commandSequence: command.sequence } }, { session });
  return { id: command.id, status: command.status };
}

export async function cancelCommand(db: Db, session: ClientSession, installation: string, id: string) {
  if (!isUuid(id)) fail("Datos inválidos");
  if (!(await commands(db).updateOne({ installation, id, status: "PENDING" },
    { $set: { status: "CANCELLED", processedAt: Date.now() } }, { session })).matchedCount) fail("El comando ya no se puede cancelar", 409);
  return { ok: true };
}

export async function dashboard(db: Db, session: ClientSession, state: Installation, search: URLSearchParams) {
  const filter: Record<string, unknown> = { installation: state.installation };
  for (const key of ["type", "status"] as const) if (search.has(key)) filter[key] = text(search.get(key), 80);
  if (search.has("from") || search.has("until")) {
    const range: Record<string, number> = {};
    for (const [key, operator] of [["from", "$gte"], ["until", "$lte"]]) {
      const value = search.get(key);
      if (value) range[operator] = integer(Date.parse(value), 0);
    }
    filter.requestedAt = range;
  }
  const history = await commands(db).find(filter, { session, projection: { _id: 0, actorUuid: 0 } })
    .sort({ sequence: -1 }).limit(100).toArray();
  const pending = await commands(db).countDocuments({ installation: state.installation, status: { $in: ["PENDING", "PROCESSING"] } }, { session });
  const errors = await commands(db).countDocuments({ installation: state.installation, status: { $in: ["FAILED", "CONFLICT", "REJECTED"] } }, { session });
  const rows: Record<string, ReplicaRow[]> = {};
  const kinds = ["settings", "users", "cash", "vehicles", "payments", "movements", "audit", "backup"] as const;
  if (state.ready) for (const table of kinds) {
    rows[table] = await records(db).find({ installation: state.installation, table }, { session, projection: { _id: 0 } })
      .sort({ "row.id": -1 }).limit(150).toArray();
  }
  const active = state.ready ? await records(db).countDocuments({ installation: state.installation, table: "vehicles", "row.status": "ACTIVE" }, { session }) : 0;
  return { installation: state.installation, ready: state.ready, cursor: state.cursor, lastContact: state.contact,
    lastSync: state.synced, active, pending, errors, history, rows };
}
