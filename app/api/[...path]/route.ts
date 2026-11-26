import { NextRequest, NextResponse } from "next/server";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { storage } from "../../../lib/database/factory";
import type { Repositories } from "../../../lib/database/types";
import { environment } from "../../../lib/environment";
import { verify } from "../../../lib/security";
import { recordChanges } from "../../../lib/outbox";
import { authorizeBootstrap, backupLocally, localStatus } from "../../../lib/hybrid/local-admin";
import { completeLocalTask } from "../../../lib/hybrid/local-commands";
import { cashSummary, exitQuote, fail, mutate, object, OperationError, state, text } from "../../../lib/operations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const json = (value: unknown, status = 200) =>
  NextResponse.json(value, { status, headers: { "Cache-Control": "private, no-store" } });
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const financial = new Set(["entry", "exit", "cash/open", "cash/close", "movement"]);
const writes = new Set([...financial, "settings", "cash/password", "users", "users/edit", "users/delete",
  "vehicle/edit", "vehicle/cancel"]);

async function sessionUser(r: Repositories, key: string) {
  if (!key) return null;
  const session = await r.auth.one({ token: key, expires: { gt: Date.now() } });
  return session && await r.users.one({ id: session.user_id, active: 1 });
}

async function authorize(r: Repositories, key: string, valid: () => boolean) {
  const attempt = await r.attempts.one({ key }), now = Date.now();
  if (attempt && attempt.until > now && attempt.count >= 5)
    return "Demasiados intentos; espere 15 minutos";
  if (valid()) {
    await r.attempts.remove({ key });
    return null;
  }
  const values = { count: attempt && attempt.until > now ? attempt.count + 1 : 1, until: now + 900000 };
  if (attempt) await r.attempts.update({ key }, values);
  else await r.attempts.insert({ key, ...values });
  return "Credenciales incorrectas";
}

async function handle(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  try {
    const path = (await ctx.params).path.join("/");
    const get = req.method === "GET";
    const localHybrid = ["hybrid/status", "hybrid/bootstrap", "hybrid/task", "hybrid/backup"].includes(path);
    if (get ? !["state", "cash/summary", "hybrid/status"].includes(path) :
      !["login", "logout", "quote", "hybrid/bootstrap", "hybrid/task", "hybrid/backup"].includes(path) && !writes.has(path))
      return json({ error: "Método no permitido" }, 405);
    const origin = req.headers.get("origin");
    if (!get) {
      const host = req.headers.get("host") ?? req.nextUrl.host;
      if (req.headers.get("sec-fetch-site") === "cross-site" ||
        (origin && origin !== "https://" + host && origin !== "http://" + host))
        fail("Origen inválido", 403);
    }
    if (!get && !req.headers.get("content-type")?.toLowerCase().startsWith("application/json"))
      fail("Datos inválidos", 415);
    let body = {};
    if (!get) {
      const content = await req.text();
      if (content.length > 128_000) fail("Datos inválidos", 413);
      try { body = object(JSON.parse(content)); }
      catch { fail("Datos inválidos"); }
    }
    const b = object(body);
    const env = environment();
    if (env.mode === "cloud" && env.role === "hybrid_replica") {
      if (path === "state") return json({ error: "HYBRID_REPLICA" }, 409);
      fail("Operación no permitida en la réplica", 403);
    }
    if (localHybrid && env.mode !== "hybrid") fail("Ruta no disponible", 404);
    const store = await storage();
    if (path === "login") {
      const username = text(b.username, 80), password = text(b.password, 256);
      const token = randomBytes(32).toString("hex");
      const result = await store.transaction(async (r) => {
        const user = await r.users.one({ username, active: 1 });
        const error = await authorize(r, "login:" + username, () => !!user &&
          verify(password, user.password));
        if (error || !user) return { error: error ?? "Credenciales incorrectas" };
        await r.auth.remove({ expires: { lt: Date.now() } });
        await r.auth.insert({ token: digest(token), user_id: user.id, expires: Date.now() + 43200000 });
        return { role: user.role };
      });
      if (result.error) return json({ error: result.error }, 401);
      const response = json(result);
      response.cookies.set("parking_session", token, {
        httpOnly: true, sameSite: "strict", secure: env.mode === "cloud" || req.nextUrl.protocol === "https:",
        path: "/", maxAge: 43200,
      });
      return response;
    }
    const token = req.cookies.get("parking_session")?.value ?? "";
    if (!token) fail("Inicie sesión", 401);
    const tokenHash = digest(token);
    if (localHybrid) {
      const installation = env.installation!;
      if (path === "hybrid/backup") {
        const user = await store.read((r) => sessionUser(r, tokenHash));
        if (user?.role !== "admin") fail("Sin permiso", 403);
        return json(await backupLocally(store, installation, "manual"));
      }
      const work = async (r: Repositories) => {
        const user = await sessionUser(r, tokenHash);
        if (user?.role !== "admin") fail("Sin permiso", 403);
        if (path === "hybrid/status") return localStatus(r, installation, true);
        if (path === "hybrid/bootstrap") {
          if (b.confirm !== true) fail("Confirme la autorización de la carga histórica", 400);
          return authorizeBootstrap(r, installation, user.id);
        }
        await completeLocalTask(r, installation, user, b, env.timeZone);
        return { ok: true };
      };
      return json(await (get ? store.read(work) : store.transaction(work)));
    }
    if (path === "state" || path === "cash/summary" || path === "quote") {
      return json(await store.read(async (r) => {
        const user = await sessionUser(r, tokenHash) ?? fail("Inicie sesión", 401);
        if (path === "state") {
          const sync = env.mode === "hybrid" ? await localStatus(r, env.installation!, user.role === "admin") : null;
          return { ...await state(r, user, env.timeZone), appMode: env.mode,
            remoteConnected: env.mode === "cloud" || !!sync?.connected, pendingEvents: sync?.pending ?? null, sync };
        }
        if (path === "quote") return exitQuote(r, b);
        const cash = await r.cash.one({ closed: null }) ?? fail("Caja cerrada");
        return cashSummary(r, cash);
      }));
    }
    if (path === "logout") {
      await store.transaction(async (r) => { await r.auth.remove({ token: tokenHash }); });
      const response = json({ ok: true });
      response.cookies.delete("parking_session");
      return response;
    }
    const requestKey = req.headers.get("idempotency-key");
    if (requestKey && !/^[a-zA-Z0-9_-]{16,100}$/.test(requestKey)) fail("Datos inválidos");
    const response = await store.transaction(async (r) => {
      const user = await sessionUser(r, tokenHash) ?? fail("Inicie sesión", 401);
       const key = requestKey ? user.uuid + ":" + requestKey : null;
      const fingerprint = key ? createHmac("sha256", token).update(path + "\n" + JSON.stringify(b)).digest("hex") : "";
      const previous = key ? await r.requests.one({ key }) : null;
      if (previous) {
        if (previous.fingerprint !== fingerprint) fail("La clave de operación ya fue utilizada", 409);
        return JSON.parse(previous.response);
      }
      if ((path === "cash/open" || path === "cash/close") && user.role !== "admin") {
        const password = text(b.password, 256);
        const settings = await r.settings.one({ id: 1 });
        const error = await authorize(r, "cash:" + user.id, () => !!settings && verify(password, settings.cash_hash));
        if (error) return { authorizationError: error };
      }
      const operation = (repos: Repositories) => mutate(repos, path, b, user, env.timeZone, tokenHash);
      const result = env.mode === "hybrid"
        ? await recordChanges(r, env.installation!, path, operation, path === "settings" &&
          ["rates", "daily", "tolerance"].some((key) => Object.hasOwn(b, key)))
        : await operation(r);
      if (key) await r.requests.insert({ key, fingerprint, response: JSON.stringify(result) });
      return result;
    });
    return response.authorizationError ? json({ error: response.authorizationError }, 403) : json(response);
  } catch (error) {
    if (error instanceof OperationError) return json({ error: error.message }, error.status);
    if (error instanceof Error && error.message === "Tarifas inválidas") return json({ error: error.message }, 400);
    return json({ error: "Servidor no disponible" }, 503);
  }
}
export const GET = handle;
export const POST = handle;
