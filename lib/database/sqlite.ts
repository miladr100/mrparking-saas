import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { identityTables, repositories, type Filter, type Repositories, type Repository, type Store, type Table, type Tables } from "./types";

const identifier = (value: string) => '"' + value.replaceAll('"', '""') + '"';

function where<T>(filter?: Filter<T>) {
  const clauses: string[] = [];
  const args: SQLInputValue[] = [];
  const operators = { ne: "<>", gt: ">", gte: ">=", lt: "<" } as const;
  for (const [key, value] of Object.entries(filter ?? {})) {
    const field = identifier(key);
    if (value === null) clauses.push(field + " IS NULL");
    else if (typeof value === "object") {
      for (const [op, operand] of Object.entries(value)) {
        if (operand === null && op === "ne") clauses.push(field + " IS NOT NULL");
        else {
          clauses.push(field + operators[op as keyof typeof operators] + "?");
          args.push(operand as SQLInputValue);
        }
      }
    } else {
      clauses.push(field + "=?");
      args.push(value as SQLInputValue);
    }
  }
  return { sql: clauses.length ? " WHERE " + clauses.join(" AND ") : "", args };
}

function sqliteRepository<K extends Table>(db: DatabaseSync, table: K): Repository<Tables[K]> {
  type Row = Tables[K];
  const name = identifier(table);
  const hasIdentity = (identityTables as readonly Table[]).includes(table);
  const key = table === "auth" ? "token" : ["attempts", "requests", "sync_meta"].includes(table) ? "key" : "id";
  const repository: Repository<Row> = {
    async one(filter) {
      return (await repository.list(filter, { limit: 1 }))[0] ?? null;
    },
    async list(filter, options) {
      const { sql, args } = where(filter);
      const order = options?.order ? " ORDER BY " + identifier(String(options.order)) + (options.descending ? " DESC" : " ASC") : "";
      const limit = options?.limit === undefined ? "" : " LIMIT ?";
      return db.prepare("SELECT * FROM " + name + sql + order + limit)
        .all(...args, ...(options?.limit === undefined ? [] : [options.limit])) as unknown as Row[];
    },
    async count(filter) {
      const { sql, args } = where(filter);
      return Number(db.prepare("SELECT COUNT(*) AS n FROM " + name + sql).get(...args)?.n ?? 0);
    },
    async insert(values) {
      const row = hasIdentity ? { uuid: randomUUID(), ...values } : { ...values };
      const keys = Object.keys(row);
      const result = db.prepare("INSERT INTO " + name + " (" + keys.map(identifier).join(",") + ") VALUES (" + keys.map(() => "?").join(",") + ")")
        .run(...Object.values(row) as SQLInputValue[]);
      return db.prepare("SELECT * FROM " + name + " WHERE " + identifier(key) + "=?")
        .get((row as Record<string, SQLInputValue>)[key] ?? result.lastInsertRowid) as unknown as Row;
    },
    async update(filter, values) {
      const { sql, args } = where(filter);
      const fields = Object.keys(values).map((column) => identifier(column) + "=?");
      if (!fields.length || !sql) throw Error("Actualización sin filtro o sin campos");
      return Number(db.prepare("UPDATE " + name + " SET " + fields.join(",") + sql)
        .run(...Object.values(values) as SQLInputValue[], ...args).changes);
    },
    async remove(filter) {
      const { sql, args } = where(filter);
      if (!sql) throw Error("Eliminación sin filtro");
      return Number(db.prepare("DELETE FROM " + name + sql).run(...args).changes);
    },
  };
  return repository;
}

export function sqliteStore(filename = process.env.SQLITE_PATH || "./data/parking.sqlite"): Store {
  mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  try {
    migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }
  const repos = repositories((table) => sqliteRepository(db, table));
  let tail: Promise<unknown> = Promise.resolve();
  function run<T>(work: (repos: Repositories) => Promise<T>, write: boolean) {
    const result = tail.then(async () => {
      db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
      try {
        const value = await work(repos);
        db.exec("COMMIT");
        return value;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    });
    tail = result.catch(() => {});
    return result;
  }
  return { read: (work) => run(work, false), transaction: (work) => run(work, true), close: () => db.close() };
}

function migrate(db: DatabaseSync) {
  db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
  try {
    db.exec(SCHEMA);
    for (const table of identityTables) {
      const columns = db.prepare("PRAGMA table_info(" + identifier(table) + ")").all();
      if (!columns.some((column) => column.name === "uuid")) db.exec("ALTER TABLE " + identifier(table) + " ADD COLUMN uuid TEXT");
      const assign = db.prepare("UPDATE " + identifier(table) + " SET uuid=? WHERE id=?");
      for (const row of db.prepare("SELECT id FROM " + identifier(table) + " WHERE uuid IS NULL").all()) assign.run(randomUUID(), row.id);
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS " + identifier(table + "_uuid") + " ON " + identifier(table) + "(uuid)");
    }
    const outboxColumns = db.prepare("PRAGMA table_info(outbox)").all();
    const additions = {
      type: "TEXT NOT NULL DEFAULT 'LEGACY'", installation: "TEXT NOT NULL DEFAULT ''", record: "TEXT NOT NULL DEFAULT ''",
      version: "INTEGER NOT NULL DEFAULT 0", attempts: "INTEGER NOT NULL DEFAULT 0",
      last_attempt: "INTEGER", confirmed: "INTEGER", error: "TEXT",
    };
    for (const [column, definition] of Object.entries(additions)) {
      if (!outboxColumns.some((row) => row.name === column)) db.exec("ALTER TABLE outbox ADD COLUMN " + column + " " + definition);
    }
    db.exec("CREATE INDEX IF NOT EXISTS hybrid_outbox_pending ON outbox(installation, sent, id)");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT UNIQUE,
  password TEXT NOT NULL,
  role TEXT NOT NULL,
  active INTEGER DEFAULT 1
);

CREATE TABLE IF NOT EXISTS auth (
  token TEXT PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  expires INTEGER
);

CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  config TEXT NOT NULL,
  cash_hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cash (
  id INTEGER PRIMARY KEY,
  day TEXT,
  opened INTEGER,
  closed INTEGER,
  opening INTEGER,
  counted INTEGER,
  note TEXT,
  opened_by INTEGER,
  closed_by INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS one_cash ON cash((1)) WHERE closed IS NULL;

CREATE TABLE IF NOT EXISTS vehicles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plate TEXT,
  model TEXT,
  color TEXT,
  notes TEXT,
  mode TEXT,
  snapshot TEXT,
  entered INTEGER,
  exited INTEGER,
  status TEXT DEFAULT 'ACTIVE',
  entry_user INTEGER,
  exit_user INTEGER,
  terminal TEXT,
  total INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS active_plate ON vehicles(plate) WHERE status = 'ACTIVE';

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY,
  vehicle_id INTEGER REFERENCES vehicles(id),
  cash_id INTEGER REFERENCES cash(id),
  method TEXT,
  amount INTEGER,
  received INTEGER,
  change INTEGER,
  at INTEGER,
  user_id INTEGER,
  reversed INTEGER DEFAULT 0
);

CREATE UNIQUE INDEX IF NOT EXISTS one_payment ON payments(vehicle_id) WHERE reversed = 0;

CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY,
  at INTEGER,
  user_id INTEGER,
  action TEXT,
  detail TEXT
);

CREATE TABLE IF NOT EXISTS movements (
  id INTEGER PRIMARY KEY,
  cash_id INTEGER,
  amount INTEGER,
  note TEXT,
  at INTEGER,
  user_id INTEGER
);

CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER,
  payload TEXT,
  sent INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS attempts (
  key TEXT PRIMARY KEY,
  count INTEGER,
  until INTEGER
);
CREATE TABLE IF NOT EXISTS requests (key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, response TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;
