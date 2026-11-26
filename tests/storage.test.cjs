const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const ts = require("typescript");

require.extensions[".ts"] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText, filename);
const { sqliteStore } = require("../lib/database/sqlite.ts");
const { bootstrap } = require("../lib/database/bootstrap.ts");
const { cashSummary, exitQuote, mutate, state } = require("../lib/operations.ts");
const { recordChanges } = require("../lib/outbox.ts");
const { pesosToCents, formatMxn } = require("../lib/money.ts");
const { environment, businessDay } = require("../lib/environment.ts");
const { verify } = require("../lib/security.ts");

const tz = "America/Mexico_City";
process.env.ADMIN_USERNAME = "integration-admin";
process.env.ADMIN_PASSWORD = "integration-admin-test-123";
process.env.CASH_PASSWORD = "integration-cash-test-123";

async function workflow(store) {
  await Promise.all([bootstrap(store), bootstrap(store)]);
  const admin = await store.read((r) => r.users.one({ username: process.env.ADMIN_USERNAME }));
  assert.ok(admin?.uuid);
  assert.ok(verify(process.env.ADMIN_PASSWORD, admin.password));
  await store.transaction((r) => mutate(r, "users", { username: "operator", password: "operator-test-123", role: "operator" }, admin, tz));
  const operator = await store.read((r) => r.users.one({ username: "operator" }));
  const operate = (path, body, actor = admin) => store.transaction((r) => mutate(r, path, body, actor, tz));

  await assert.rejects(operate("cash/open", {}), /Valor inválido/);
  const opened = await Promise.allSettled([operate("cash/open", { opening: 42550 }), operate("cash/open", { opening: 50000 })]);
  assert.equal(opened.filter((result) => result.status === "fulfilled").length, 1);
  const cash = await store.read((r) => r.cash.one({ closed: null }));
  assert.ok([42550, 50000].includes(cash.opening));
  await assert.rejects(operate("movement", { kind: "supply", amount: 1500, note: "Cambio" }, operator), /Sin permiso/);
  await operate("movement", { kind: "supply", amount: 1500, note: "Cambio" });
  await operate("movement", { kind: "withdrawal", amount: 500, note: "Retiro" });
  const request = { plate: "mx-100", mode: "daily", prepaid: true, method: "cash", received: 100000 };
  await assert.rejects(operate("entry", { ...request, received: 10 }), /Efectivo insuficiente/);
  assert.equal(await store.read((r) => r.vehicles.count()), 0);
  const entry = await operate("entry", request);
  assert.equal(entry.change, 20000);
  assert.ok(entry.vehicle.uuid);
  const versionBefore = JSON.parse(entry.vehicle.snapshot).tariffVersion;
  await assert.rejects(operate("entry", request), /vehículo activo/);
  await operate("settings", { daily: 81234 });
  const later = await operate("entry", { plate: "MX-200", mode: "time" });
  assert.equal(JSON.parse(later.vehicle.snapshot).tariffVersion, versionBefore + 1);
  const quote = await store.read((r) => exitQuote(r, { id: entry.id }));
  assert.equal(quote.cents, 80000);
  assert.equal(quote.paid, true);
  const completed = await Promise.allSettled([operate("exit", { id: entry.id, expected: quote.cents }, operator),
    operate("exit", { id: entry.id, expected: quote.cents }, operator)]);
  assert.equal(completed.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(await store.read((r) => r.payments.count({ vehicle_id: entry.id })), 1);
  const summary = await store.read((r) => cashSummary(r, cash));
  assert.equal(summary.expected, cash.opening + 81000);
  assert.equal(summary.revenue, 80000);
  assert.equal(summary.deposits, 1500);
  assert.equal(summary.withdrawals, 500);
  await assert.rejects(operate("cash/close", { counted: summary.expected, expected: 0, confirm: true }), /saldo esperado cambió/);
  await assert.rejects(operate("cash/close", { counted: summary.expected, confirm: false }), /vehículos pendientes/);
  await operate("cash/close", { counted: summary.expected - 100, expected: summary.expected, confirm: true, note: "Diferencia" });
  const report = await store.read((r) => state(r, admin, tz));
  assert.equal(report.history[0].difference, -100);
  assert.equal(report.history[0].opening, cash.opening);
  assert.equal(report.vehicles.find(({ id }) => id === entry.id).paid, true);
  assert.ok(report.users.every((user) => !("password" in user)));
}

test("SQLite opera y conserva la atomicidad", async () => {
  const store = sqliteStore(":memory:");
  try { await workflow(store); } finally { store.close(); }
});
test("migración SQLite preserva las filas antiguas y asigna UUID estable", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "parking-migration-"));
  const filename = path.join(folder, "parking.sqlite");
  const old = new DatabaseSync(filename);
  old.exec("CREATE TABLE users(id INTEGER PRIMARY KEY,username TEXT UNIQUE,password TEXT NOT NULL,role TEXT NOT NULL,active INTEGER DEFAULT 1); INSERT INTO users VALUES(37,'old','digest','admin',1)");
  old.close();
  return (async () => {
    let first, second;
    try {
      first = sqliteStore(filename);
      const user = await first.read((r) => r.users.one({ id: 37 }));
      assert.equal(user.username, "old");
      assert.equal(user.password, "digest");
      assert.match(user.uuid, /^[a-f0-9-]{36}$/);
      first.close();
      first = null;
      second = sqliteStore(filename);
      assert.equal((await second.read((r) => r.users.one({ id: 37 }))).uuid, user.uuid);
    } finally {
      first?.close();
      second?.close();
      fs.rmSync(folder, { recursive: true, force: true });
    }
  })();
});

test("outbox híbrido registra cambios atómicos y excluye credenciales", async () => {
  const store = sqliteStore(":memory:");
  try {
    await bootstrap(store);
    const admin = await store.read((r) => r.users.one({ role: "admin" }));
    await store.transaction((r) => recordChanges(r, "test", "users", (tracked) =>
      mutate(tracked, "users", { username: "new", password: "new-test-password", role: "operator" }, admin, tz)));
    const events = await store.read((r) => r.outbox.list());
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "USER_CREATED");
    assert.equal(events[0].sent, 0);
    const changes = JSON.parse(events[0].payload).changes;
    assert.equal(changes[0].row.username, "new");
    assert.equal(changes[0].row.password, undefined);
    await assert.rejects(store.transaction((r) => recordChanges(r, "test", "entry", (tracked) =>
      mutate(tracked, "entry", { plate: "TEST", mode: "time" }, admin, tz))));
    assert.equal(await store.read((r) => r.outbox.count()), 1);
  } finally { store.close(); }
});

test("conversiones monetarias y fuso de operación", () => {
  assert.equal(pesosToCents("500"), 50000);
  assert.equal(pesosToCents("1.01"), 101);
  assert.equal(pesosToCents("0.07"), 7);
  assert.equal(pesosToCents(".50"), 50);
  assert.equal(pesosToCents("1."), 100);
  for (const invalid of ["", "1e4", "1.001", "-1", "1000000001"]) assert.ok(Number.isNaN(pesosToCents(invalid)));
  assert.equal(formatMxn(50000), new Intl.NumberFormat("es-MX", { style: "currency", currency: "MXN" }).format(500));
  assert.equal(businessDay(tz, Date.parse("2026-06-02T03:00:00Z")), "2026-06-01");
});

test("variables de selección rechazan un modo inválido", () => {
  const original = process.env.APP_MODE;
  try {
    process.env.APP_MODE = "cloud";
    assert.equal(environment().mode, "cloud");
    process.env.APP_MODE = "invalid";
    assert.throws(environment, /APP_MODE/);
  } finally {
    if (original === undefined) delete process.env.APP_MODE;
    else process.env.APP_MODE = original;
  }
});

test("MongoDB opera con las mismas reglas", { skip: !process.env.TEST_MONGODB_URI }, async () => {
  const { randomUUID } = require("node:crypto");
  process.env.MONGODB_URI = process.env.TEST_MONGODB_URI;
  process.env.MONGODB_DATABASE = "parking_test_" + randomUUID().replaceAll("-", "");
  const { mongoStore, mongoDatabase } = require("../lib/database/mongo.ts");
  const { client, db } = await mongoDatabase("standalone");
  try { await workflow(await mongoStore("standalone")); }
  finally { await db.dropDatabase(); await client.close(); }
});
