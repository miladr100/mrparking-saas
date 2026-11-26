const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function withServer(environment, run) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "parking-http-"));
  const port = await availablePort(), base = "http://127.0.0.1:" + port;
  const env = { ...process.env, APP_MODE: "local", CLOUD_ROLE: "standalone",
    SQLITE_PATH: path.join(folder, "parking.sqlite"), BACKUP_DIR: path.join(folder, "backups"),
    ADMIN_USERNAME: "admin-e2e", ADMIN_PASSWORD: "test-admin-pass-123", CASH_PASSWORD: "test-cash-pass-123",
    NEXT_TELEMETRY_DISABLED: "1", ...environment };
  const child = spawn(process.execPath, [require.resolve("next/dist/bin/next"), "start", "-H", "127.0.0.1", "-p", String(port)], {
    env, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => { output += data; });
  let cookie = "";
  async function request(route, data, status = 200, key) {
    const response = await fetch(base + "/api/" + route, {
      method: data === undefined ? "GET" : "POST",
      headers: { ...(cookie ? { cookie } : {}), ...(data !== undefined ? { "Content-Type": "application/json", origin: base } : {}),
        ...(key ? { "Idempotency-Key": key } : {}) },
      body: JSON.stringify(data),
    });
    const content = await response.text();
    assert.match(response.headers.get("content-type") ?? "", /application\/json/,
      route + ": HTTP " + response.status + "\n" + content.slice(0, 180) + "\n" + output);
    const result = JSON.parse(content);
    assert.equal(response.status, status, JSON.stringify(result));
    assert.match(response.headers.get("cache-control"), /no-store/);
    if (route === "login" && status === 200) {
      const header = response.headers.get("set-cookie");
      assert.match(header, /HttpOnly/i);
      if (env.APP_MODE === "cloud") assert.match(header, /; Secure/i);
      cookie = header.split(";")[0];
    }
    return result;
  }
  try {
    for (let i = 0; i < 80; i++) {
      const page = await fetch(base).catch(() => null);
      if (page?.ok) break;
      assert.equal(child.exitCode, null, output);
      assert.ok(i < 79, output);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await run({ base, env, request });
  } finally {
    if (child.exitCode === null) {
      const stopped = once(child, "exit");
      child.kill();
      await stopped;
    }
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

async function operation({ request }) {
  await request("state", undefined, 401);
  await request("login", { username: "admin-e2e", password: "test-admin-pass-123" });
  await request("users", { username: "operator", password: "test-operator-123", role: "operator" });
  await request("login", { username: "operator", password: "test-operator-123" });
  await request("cash/open", { opening: 50125, password: "wrong-password" }, 403);
  await request("cash/open", { opening: 50125, password: "test-cash-pass-123" });
  await request("settings", { capacity: 20 }, 403);
  const body = { plate: "TEST-23", mode: "daily", prepaid: true, method: "card", cardApproved: true };
  const key = "e2e-entry-00000001";
  const first = await request("entry", body, 200, key);
  assert.deepEqual(await request("entry", body, 200, key), first);
  await request("entry", { ...body, plate: "TEST-NEW" }, 409, key);
  const summary = await request("cash/summary");
  assert.equal(summary.expected, 50125);
  assert.equal(summary.card, 80000);
  const state = await request("state");
  assert.equal(state.vehicles.length, 1);
  assert.equal(state.history, undefined);
  return state;
}

test("HTTP E2E LOCAL: sesión, PWA, caja, idempotencia, permisos y respaldo", { timeout: 45000 }, () =>
  withServer({}, async (fixture) => {
    const manifest = await (await fetch(fixture.base + "/manifest.webmanifest")).json();
    assert.equal(manifest.display, "standalone");
    assert.equal(manifest.lang, "es-MX");
    assert.match(await (await fetch(fixture.base + "/sw.js")).text(), /parking-v3/);
    assert.equal((await operation(fixture)).appMode, "local");
    const backup = spawnSync(process.execPath, ["scripts/worker.mjs", "--once"], { env: fixture.env, encoding: "utf8" });
    assert.equal(backup.status, 0, backup.stderr + backup.stdout);
    const file = fs.readdirSync(fixture.env.BACKUP_DIR).find((entry) => entry.endsWith(".sqlite"));
    assert.ok(file);
    const { DatabaseSync } = require("node:sqlite");
    const copy = new DatabaseSync(path.join(fixture.env.BACKUP_DIR, file), { readOnly: true });
    try {
      assert.equal(copy.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.equal(copy.prepare("SELECT opening FROM cash").get().opening, 50125);
    } finally { copy.close(); }
  }));

test("HTTP E2E HYBRID: operación local y eventos pendientes", { timeout: 45000 }, () =>
  withServer({ APP_MODE: "hybrid", INSTALLATION_ID: "e2e-parking" }, async ({ request }) => {
    await request("login", { username: "admin-e2e", password: "test-admin-pass-123" });
    await request("cash/open", { opening: 50000 });
    await request("entry", { plate: "HYBRID1", mode: "time" });
    const state = await request("state");
    assert.equal(state.appMode, "hybrid");
    assert.equal(state.remoteConnected, false);
    assert.equal(state.pendingEvents, 2);
    assert.equal(state.vehicles[0].plate, "HYBRID1");
  }));

test("HTTP E2E CLOUD: indisponibilidad de MongoDB sin fallback SQLite", { timeout: 45000 }, () =>
  withServer({ APP_MODE: "cloud", MONGODB_URI: "mongodb://127.0.0.1:1", MONGODB_DATABASE: "parking_unavailable_test" },
    async ({ env, request }) => {
      await request("login", { username: "admin-e2e", password: "test-admin-pass-123" }, 503);
      assert.ok(!fs.existsSync(env.SQLITE_PATH));
    }));

test("HTTP E2E CLOUD: flujo equivalente y cookie segura", { timeout: 45000, skip: !process.env.TEST_MONGODB_URI }, async () => {
  const MONGODB_DATABASE = "parking_test_" + randomUUID().replaceAll("-", "");
  const MONGODB_URI = process.env.TEST_MONGODB_URI;
  try {
    await withServer({ APP_MODE: "cloud", MONGODB_URI, MONGODB_DATABASE }, async (fixture) => {
      const state = await operation(fixture);
      assert.equal(state.appMode, "cloud");
      assert.equal(state.remoteConnected, true);
      assert.ok(!fs.existsSync(fixture.env.SQLITE_PATH));
    });
  } finally {
    const { MongoClient } = require("mongodb");
    const client = await new MongoClient(MONGODB_URI).connect();
    try { await client.db(MONGODB_DATABASE).dropDatabase(); }
    finally { await client.close(); }
  }
});
