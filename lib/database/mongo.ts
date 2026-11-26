import { randomUUID } from "node:crypto";
import { MongoClient, type ClientSession, type Db, type Document } from "mongodb";
import { BackendConfigurationError, backendStage } from "../backend-errors";
import type { CloudRole } from "../environment";
import { identityTables, repositories, type Filter, type Repositories, type Repository, type Store, type Table, type Tables } from "./types";

let connection: Promise<MongoClient> | undefined;
export async function mongoDatabase(role: CloudRole) {
  const uri = process.env.MONGODB_URI;
  const database = process.env.MONGODB_DATABASE;
  if (!uri) throw new BackendConfigurationError("MONGODB_URI", "MongoDB connection URI is required");
  if (!database || !/^[a-zA-Z0-9_-]{1,63}$/.test(database))
    throw new BackendConfigurationError("MONGODB_DATABASE", "MongoDB database name is missing or invalid");
  if (role === "hybrid_replica" ? database !== "estacionamiento_hybrid" : database === "estacionamiento_hybrid")
    throw new BackendConfigurationError("MONGODB_DATABASE", "Database name does not match the configured cloud role");
  if (!connection) {
    connection = backendStage("mongodb.connect", async () => {
      const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 12 });
      try { return await client.connect(); }
      catch (error) {
        await client.close().catch(() => {});
        throw error;
      }
    }).catch((error) => {
      connection = undefined;
      throw error;
    });
  }
  const client = await connection;
  return { client, db: client.db(database) };
}

function mongoFilter<T>(filter?: Filter<T>): Document {
  return Object.fromEntries(Object.entries(filter ?? {}).map(([key, value]) => [
    key,
    value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).map(([op, operand]) => ["$" + op, operand]))
      : value,
  ]));
}

function mongoRepository<K extends Table>(db: Db, session: ClientSession, table: K): Repository<Tables[K]> {
  type Row = Tables[K];
  const collection = db.collection(table);
  const hasIdentity = (identityTables as readonly Table[]).includes(table);
  return {
    async one(filter) {
      return await collection.findOne(mongoFilter(filter), { session, projection: { _id: 0 } }) as Row | null;
    },
    async list(filter, options) {
      const cursor = collection.find(mongoFilter(filter), { session, projection: { _id: 0 } });
      if (options?.order) cursor.sort(String(options.order), options.descending ? -1 : 1);
      if (options?.limit !== undefined) cursor.limit(options.limit);
      return await cursor.toArray() as unknown as Row[];
    },
    async count(filter) { return collection.countDocuments(mongoFilter(filter), { session }); },
    async insert(values) {
      const row: Document = { ...values };
      if (hasIdentity) {
        row.uuid ??= randomUUID();
        if (row.id === undefined) {
          const counter = await db.collection<{ _id: string; value: number }>("counters").findOneAndUpdate(
            { _id: table }, { $inc: { value: 1 } }, { session, upsert: true, returnDocument: "after" },
          );
          row.id = counter!.value;
        }
      }
      await collection.insertOne({ ...row }, { session });
      return row as Row;
    },
    async update(filter, values) {
      if (!Object.keys(filter).length || !Object.keys(values).length) throw Error("ActualizaciÃ³n sin filtro o sin campos");
      return (await collection.updateMany(mongoFilter(filter), { $set: values }, { session })).matchedCount;
    },
    async remove(filter) {
      if (!Object.keys(filter).length) throw Error("EliminaciÃ³n sin filtro");
      return (await collection.deleteMany(mongoFilter(filter), { session })).deletedCount;
    },
  };
}

async function indexes(db: Db) {
  await Promise.all([
    ...identityTables.map(async (table) => db.collection(table).createIndexes([
      { key: { id: 1 }, unique: true }, { key: { uuid: 1 }, unique: true },
    ])),
    db.collection("users").createIndex({ username: 1 }, { unique: true }),
    db.collection("auth").createIndexes([{ key: { token: 1 }, unique: true }, { key: { user_id: 1 } }, { key: { expires: 1 } }]),
    db.collection("settings").createIndex({ id: 1 }, { unique: true }),
    ...["attempts", "requests", "sync_meta"].map((table) => db.collection(table).createIndex({ key: 1 }, { unique: true })),
    db.collection("vehicles").createIndex({ plate: 1 }, { unique: true, partialFilterExpression: { status: "ACTIVE" } }),
    db.collection("cash").createIndex({ closed: 1 }, { unique: true, partialFilterExpression: { closed: { $type: "null" } } }),
    db.collection("payments").createIndex({ vehicle_id: 1 }, { unique: true, partialFilterExpression: { reversed: 0 } }),
    db.collection("payments").createIndex({ cash_id: 1 }),
    db.collection("movements").createIndex({ cash_id: 1 }),
    db.collection("outbox").createIndex({ installation: 1, sent: 1, id: 1 }),
  ]);
  const gate = db.collection<{ _id: string; revision: number }>("transaction_gate");
  try {
    await gate.updateOne({ _id: "write" }, { $setOnInsert: { revision: 0 } }, { upsert: true });
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
  }
  await db.collection<{ _id: string; value: number }>("counters").createIndex({ value: 1 });
}

export async function mongoStore(role: CloudRole): Promise<Store> {
  const { client, db } = await mongoDatabase(role);
  await backendStage("mongodb.standalone.indexes", () => indexes(db));
  async function run<T>(work: (repos: Repositories) => Promise<T>, write: boolean) {
    return client.withSession((session) => session.withTransaction(async () => {
      // Serialize writers before domain reads to prevent snapshot-isolation write skew.
      if (write) await db.collection<{ _id: string; revision: number }>("transaction_gate")
        .updateOne({ _id: "write" }, { $inc: { revision: 1 } }, { session });
      const repos = repositories((table) => mongoRepository(db, session, table));
      return work(repos);
    }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" }));
  }
  return { read: (work) => run(work, false), transaction: (work) => run(work, true) };
}
