const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const ts = require("typescript");
require.extensions[".ts"] = (module, name) => module._compile(ts.transpileModule(fs.readFileSync(name, "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText, name);

const { signedHeaders, verifyRequest, cloudOrigin, project, checkedChange, checkedEvent, revision } = require("../lib/hybrid/protocol.ts");
const { checkedCommand } = require("../lib/hybrid/commands.ts");
const { authorizeBootstrap, localStatus } = require("../lib/hybrid/local-admin.ts");
const { processCommand, localTasks, completeLocalTask } = require("../lib/hybrid/local-commands.ts");
const { bootstrap } = require("../lib/database/bootstrap.ts");
const { sqliteStore } = require("../lib/database/sqlite.ts");
const { mutate } = require("../lib/operations.ts");
const { recordChanges } = require("../lib/outbox.ts");

const secret = "isolated-test-only-secret".repeat(2);
const install = "isolated_parking";
const fixture = {
  CLOUD_URL: "https://parking-test.invalid", SYNC_SECRET: secret,
  ADMIN_USERNAME: "admin-test", ADMIN_PASSWORD: "sqlite-fake-pass-123", CASH_PASSWORD: "sqlite-cash-123",
};
Object.assign(process.env, fixture);
const tz = "America/Mexico_City";
async function withSQLite(work) {
  const store = sqliteStore(":memory:");
  try {
    await bootstrap(store);
    const actor = await store.read(r => r.users.one({ role: "admin" }));
    await work(store, actor);
  } finally { store.close(); }
}
const event = (sequence, previous, type, changes) => ({ id: randomUUID(), sequence, previous, type, changes, at: Date.now() });
const run = (store, actor, input, skew = 0, requestedAt = Date.now() - 20) => processCommand(store, install, {
  id: randomUUID(), installation: install, actorUuid: actor.uuid, requestedBy: "remote-test",
  requestedAt, expiresAt: requestedAt + 3600000, status: "PROCESSING", attempts: 1, sequence: 1, ...input,
}, tz, skew, async () => {});
const localUpdate = (store, actor, body) => store.transaction(r =>
  recordChanges(r, install, "settings", tracked => mutate(tracked, "settings", body, actor, tz)));

test("HTTPS origin control and fixed HMAC scope", () => {
  assert.equal(cloudOrigin("https://parking-test.invalid"), "https://parking-test.invalid");
  for (const invalid of ["http://parking-test.invalid", "https://user:pass@parking-test.invalid",
    "https://parking-test.invalid/path", "https://parking-test.invalid/?payload=yes", "https://127.0.0.1", "https://parking-test.invalid:8443"])
    assert.throws(() => cloudOrigin(invalid));
  const path = "/api/sync/push", now = Date.now(), body = '{"protocol":2}';
  const signed = new Headers(signedHeaders(secret, "POST", path, install, body, now));
  assert.match(verifyRequest(secret, "POST", path, install, signed, body, now), /^[\da-f-]{36}$/);
  for (const args of [
    ["wrong".repeat(10), "POST", path, install, signed, body, now],
    [secret, "GET", path, install, signed, body, now],
    [secret, "POST", "/api/sync/bootstrap", install, signed, body, now],
    [secret, "POST", path, "another_installation", signed, body, now],
    [secret, "POST", path, install, signed, "{}", now],
    [secret, "POST", path, install, signed, body, now + 301000],
  ]) assert.throws(() => verifyRequest(...args), /autenticada/);
});

test("projection and receiver reject credentials, unknown columns and backups", () => {
  const uuid = randomUUID(), local = { id: 1, uuid, username: "operador", role: "operator", active: 1,
    password: "hash", token: "secret", cloudUri: "do not send" };
  const safe = project("users", local);
  assert.deepEqual(safe.row, { id: 1, uuid, username: "operador", role: "operator", active: 1 });
  assert.deepEqual(checkedChange(safe), safe);
  for (const blocked of ["password", "passwordHash", "cash_hash", "token", "backupFile"]) {
    assert.throws(() => checkedChange({ ...safe, row: { ...safe.row, [blocked]: "secret" } }), /no autorizados/);
  }
  const audit = project("audit", { id: 1, uuid, at: Date.now(), user_id: 1, action: "users/edit",
    detail: '{"id":4,"password":"secret","reason":"free text"}' });
  assert.deepEqual(audit.row.detail, { id: 4 });
  assert.throws(() => checkedEvent(event(2, 2, "USER_UPDATED", [safe])), /inválido/);
  assert.throws(() => checkedCommand({ type: "OPEN_CASH", payload: {} }), /no permitido/);
  assert.throws(() => checkedCommand({ type: "CREATE_USER", payload: { username: "test", role: "operator", password: "secret" } }), /no autorizados/);
});

test("historical bootstrap is authorized locally, ordered and idempotent", async () => withSQLite(async (store, actor) => {
  assert.equal((await store.read(r => localStatus(r, install, true))).approved, false);
  await localUpdate(store, actor, { capacity: 99 });
  const before = await store.read(r => r.outbox.count());
  const first = await store.transaction(r => authorizeBootstrap(r, install, actor.id));
  assert.equal(first.cutoff, before);
  assert.deepEqual(await store.transaction(r => authorizeBootstrap(r, install, actor.id)), first);
  await localUpdate(store, actor, { capacity: 44 });
  const rows = await store.read(r => r.outbox.list(undefined, { order: "id" }));
  assert.equal(rows.find(r => r.id === first.complete).type, "BOOTSTRAP_COMPLETE");
  const initial = rows.filter(r => r.type === "BOOTSTRAP_ROWS").flatMap(r => JSON.parse(r.payload).changes);
  assert.equal(initial.find(c => c.table === "settings").row.config.capacity, 99);
  assert.equal(initial.find(c => c.table === "users").row.uuid, actor.uuid);
  assert.ok(rows.some(r => r.id > first.complete && r.type === "SETTINGS_UPDATED"));
  assert.ok(!JSON.stringify(initial).includes(fixture.ADMIN_PASSWORD));
}));

test("Latest Wins and strict tariff revisions", async () => withSQLite(async (store, actor) => {
  const old = Date.now() - 30_000;
  await localUpdate(store, actor, { capacity: 88 });
  assert.equal((await run(store, actor, { type: "UPDATE_CAPACITY", payload: { capacity: 21 } }, 0, old)).status, "CONFLICT");
  const now = Date.now() + 20;
  assert.equal((await run(store, actor, { type: "UPDATE_CAPACITY", payload: { capacity: 21 } }, 0, now)).status, "APPLIED");
  assert.equal((await run(store, actor, { type: "UPDATE_CAPACITY", payload: { capacity: 30 } }, 180000)).status, "CONFLICT");
  const saved = await store.read(r => r.settings.one({ id: 1 }));
  assert.equal(JSON.parse(saved.config).capacity, 21);
  const expectedVersion = revision(project("settings", saved));
  const input = { type: "UPDATE_TARIFFS", expectedVersion, payload: { daily: 75000 } };
  assert.equal((await run(store, actor, input)).status, "APPLIED");
  assert.equal((await run(store, actor, input)).status, "CONFLICT");
  assert.equal(JSON.parse((await store.read(r => r.settings.one({ id: 1 }))).config).tariffVersion, 2);
}));

test("user activation and remote command replay require local authorization", async () => withSQLite(async (store, actor) => {
  const id = randomUUID();
  const input = { id, type: "CREATE_USER", payload: { username: "remote-created", role: "operator" } };
  assert.equal((await run(store, actor, input)).status, "APPLIED");
  assert.equal((await run(store, actor, input)).status, "APPLIED");
  const pending = await store.read(r => localTasks(r, install));
  assert.equal(pending.length, 1);
  await store.transaction(r => completeLocalTask(r, install, actor, { id, password: "locally-defined-123" }, tz));
  assert.equal((await store.read(r => r.users.one({ username: "remote-created" }))).active, 1);
  await assert.rejects(store.transaction(r => completeLocalTask(r, install, actor, { id, password: "second-password-123" }, tz)), /no está disponible/);
  const operator = await store.read(r => r.users.one({ username: "remote-created" }));
  assert.equal((await run(store, operator, { type: "UPDATE_CAPACITY", payload: { capacity: 19 } })).status, "REJECTED");
}));

test("refund request does not change payment before physical confirmation", async () => withSQLite(async (store, actor) => {
  await store.transaction(r => mutate(r, "cash/open", { opening: 50000 }, actor, tz));
  const entry = await store.transaction(r => mutate(r, "entry", { plate: "TEST35", mode: "daily", prepaid: true,
    method: "cash", received: 80000 }, actor, tz));
  const payment = await store.read(r => r.payments.one({ vehicle_id: entry.id }));
  const id = randomUUID();
  assert.equal((await run(store, actor, { id, type: "REQUEST_PAYMENT_REVERSAL", target: payment.uuid,
    expectedVersion: revision(project("payments", payment)), payload: { reason: "Test refund" } })).status, "APPLIED");
  assert.equal((await store.read(r => r.payments.one({ id: payment.id }))).reversed, 0);
  await assert.rejects(store.transaction(r => completeLocalTask(r, install, actor, { id, reason: "Test" }, tz)), /Confirme/);
  await store.transaction(r => completeLocalTask(r, install, actor, { id, refunded: true, reason: "Test refund" }, tz));
  assert.equal((await store.read(r => r.payments.one({ id: payment.id }))).reversed, 1);
}));

test("backend logs missing configuration and redacts driver details", () => {
  const { reportBackendError, BackendStageError } = require("../lib/backend-errors.ts");
  const { replicaEnvironment, replicaSyncEnvironment, failure } = require("../lib/hybrid/http.ts");
  const saved = { ...process.env };
  const original = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    Object.assign(process.env, { APP_MODE: "cloud", CLOUD_ROLE: "hybrid_replica", INSTALLATION_ID: install });
    delete process.env.SYNC_SECRET;
    assert.deepEqual(replicaEnvironment(), { installation: install });
    assert.throws(() => replicaSyncEnvironment(), (error) => {
      const response = failure(error, "sync", "configuration");
      return response.status === 503 && logged[0][1].variable === "SYNC_SECRET";
    });
    delete process.env.INSTALLATION_ID;
    assert.throws(replicaEnvironment, (error) => {
      const response = failure(error, "remote-admin", "configuration");
      return response.status === 503 && logged[1][1].variable === "INSTALLATION_ID";
    });
    const secretDetails = "mongodb://user:secret@example.invalid";
    reportBackendError("remote-admin", "dashboard.transaction", new BackendStageError("mongodb.connect",
      Object.assign(new Error(secretDetails), { name: "MongoServerSelectionError", cause: { code: "ECONNREFUSED" } })));
    assert.equal(logged[2][1].code, "ECONNREFUSED");
    assert.equal(logged[2][1].stage, "dashboard.transaction.mongodb.connect");
    assert.ok(!JSON.stringify(logged).includes(secretDetails));
  } finally {
    console.error = original;
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(saved, key)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test("Mongo replica validates batches, replays and commands over HTTP handlers", { skip: !process.env.TEST_HYBRID_MONGO_URI }, async () => {
  const uri = process.env.TEST_HYBRID_MONGO_URI;
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\//);
  Object.assign(process.env, { MONGODB_URI: uri, MONGODB_DATABASE: "estacionamiento_hybrid", APP_MODE: "cloud",
    CLOUD_ROLE: "hybrid_replica", INSTALLATION_ID: install, REMOTE_ADMIN_USERNAME: "remote-test",
    REMOTE_ADMIN_PASSWORD: "different-remote-password-123" });
  const { NextRequest } = require("next/server");
  const syncApi = require("../app/api/sync/[...action]/route.ts");
  const adminApi = require("../app/api/admin/[...action]/route.ts");
  const generic = require("../app/api/[...path]/route.ts");
  const { replica } = require("../lib/hybrid/replica.ts");
  const { db, client } = await replica();
  const origin = "http://127.0.0.1:3000", actor = randomUUID();
  process.env.REMOTE_ADMIN_LOCAL_UUID = actor;
  let cookie = "";
  async function call(group, route, body, expected = 200, headerOverride) {
    const path = "/api/" + group + "/" + route;
    const method = body === undefined ? "GET" : "POST", raw = body === undefined ? "" : JSON.stringify(body);
    const headers = headerOverride || (group === "sync" ? signedHeaders(secret, method, path, install, raw)
      : { Origin: origin, Host: new URL(origin).host, "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) });
    const req = new NextRequest(origin + path, { method, headers, body: body === undefined ? undefined : raw });
    const response = await (group === "sync" ? syncApi : adminApi)[method](req, { params: Promise.resolve({ action: route.split("/") }) });
    const data = await response.json();
    assert.equal(response.status, expected, JSON.stringify(data));
    if (group === "admin" && route === "login" && expected === 200) {
      const stored = response.headers.get("set-cookie");
      assert.match(stored, /HttpOnly/i);
      assert.match(stored, /Secure/i);
      cookie = stored.split(";")[0];
    }
    return data;
  }
  const baseline = event(7, 0, "BOOTSTRAP_ROWS", [project("users", { id: 1, uuid: actor, username: "local-admin", active: 1, role: "admin" })]);
  const marker = event(8, 7, "BOOTSTRAP_COMPLETE", []);
  try {
    await call("admin", "dashboard", undefined, 401);
    delete process.env.SYNC_SECRET;
    await call("admin", "login", { username: "local-admin", password: fixture.ADMIN_PASSWORD }, 401);
    await call("admin", "login", { username: "remote-test", password: process.env.REMOTE_ADMIN_PASSWORD });
    const empty = await call("admin", "dashboard");
    assert.equal(empty.ready, false);
    assert.equal(empty.lastContact, 0);
    assert.equal(empty.cursor, 0);
    assert.equal(empty.active, 0);
    assert.deepEqual(empty.rows, {});
    assert.deepEqual(empty.history, []);
    await call("admin", "commands", { type: "REQUEST_SYNC", payload: {} }, 409);
    await call("admin", "logout", {});
    cookie = "";
    process.env.SYNC_SECRET = secret;
    await call("sync", "handshake", { protocol: 2 }, 401, { "content-type": "application/json" });
    const key = signedHeaders(secret, "POST", "/api/sync/handshake", install, '{"protocol":2}');
    await call("sync", "handshake", { protocol: 2 }, 200, key);
    await call("sync", "handshake", { protocol: 2 }, 409, key);
    await call("sync", "bootstrap", { protocol: 2, events: [baseline, { ...marker, previous: 6 }] }, 409);
    assert.equal(await db.collection("sync_records").countDocuments(), 0);
    assert.equal((await call("sync", "bootstrap", { protocol: 2, events: [baseline, marker] })).ready, true);
    assert.equal((await call("sync", "bootstrap", { protocol: 2, events: [baseline, marker] })).cursor, 8);
    await call("admin", "dashboard", undefined, 401);
    await call("admin", "login", { username: "local-admin", password: fixture.ADMIN_PASSWORD }, 401);
    await call("admin", "login", { username: "remote-test", password: process.env.REMOTE_ADMIN_PASSWORD });
    await call("admin", "commands", { type: "OPEN_CASH", payload: {} }, 403);
    await call("admin", "commands", { type: "REGISTER_PAYMENT", payload: {} }, 403);
    const cancelled = await call("admin", "commands", { type: "REQUEST_BACKUP", payload: {} });
    await call("admin", "commands/" + cancelled.id + "/cancel", {});
    assert.equal((await call("admin", "commands/" + cancelled.id)).status, "CANCELLED");
    const created = await call("admin", "commands", { type: "REQUEST_SYNC", payload: {} });
    const pending = await call("sync", "commands");
    assert.equal(pending.commands[0].id, created.id);
    await call("admin", "commands/" + created.id + "/cancel", {}, 409);
    const outcome = { protocol: 2, outcome: { id: created.id, result: { status: "APPLIED", message: "Confirmado" } } };
    await call("sync", "commands/ack", outcome);
    await call("sync", "commands/ack", outcome);
    assert.equal((await call("admin", "dashboard")).history[0].status, "APPLIED");
    const forbidden = await generic.POST(new NextRequest(origin + "/api/cash/open", {
      method: "POST", headers: { "content-type": "application/json" }, body: '{"opening":1}',
    }), { params: Promise.resolve({ path: ["cash", "open"] }) });
    assert.equal(forbidden.status, 403);
    const payment = project("payments", { id: 1, uuid: randomUUID(), vehicle_id: 1, cash_id: 1, method: "cash",
      amount: 5000, received: 5000, change: 0, at: Date.now(), user_id: 1, reversed: 0 });
    const received = event(9, 8, "VEHICLE_EXITED", [payment]);
    await call("sync", "push", { protocol: 2, events: [received] });
    await call("sync", "push", { protocol: 2, events: [received] });
    assert.equal(await db.collection("sync_records").countDocuments({ table: "payments" }), 1);
    const refund = event(10, 9, "PAYMENT_REVERSED", [{ ...payment, row: { ...payment.row, reversed: 1 } }]);
    await call("sync", "push", { protocol: 2, events: [refund] });
    assert.equal((await call("admin", "dashboard")).rows.payments[0].row.reversed, 1);
    const revoked = { ...baseline.changes[0], row: { ...baseline.changes[0].row, active: 0 } };
    await call("sync", "push", { protocol: 2, events: [event(11, 10, "USER_DEACTIVATED", [revoked])] });
    await call("admin", "dashboard", undefined, 401);
    assert.equal(await db.collection("sync_records").countDocuments(), 2);
  } finally {
    await db.dropDatabase();
    await client.close();
  }
});
