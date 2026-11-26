import type { NextRequest } from "next/server";
import { browserOrigin, failure, parse, rawBody, replicaEnvironment, reply } from "../../../../lib/hybrid/http";
import { loginRemote, logoutRemote, remoteCookie, remoteUser, sessionAge } from "../../../../lib/hybrid/remote-auth";
import { cancelCommand, claim, commands, dashboard, replica, enqueueCommand, replicaTransaction } from "../../../../lib/hybrid/replica";
import { isUuid } from "../../../../lib/hybrid/protocol";
import { fail } from "../../../../lib/operations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handle(req: NextRequest, ctx: { params: Promise<{ action: string[] }> }) {
  let stage = "configuration";
  try {
    const [route, id, suffix, extra] = (await ctx.params).action;
    const { installation } = replicaEnvironment();
    const get = req.method === "GET";
    if (extra || !["login", "logout", "commands", "dashboard"].includes(route) ||
      route !== "commands" && id || get && ["login", "logout"].includes(route) || !get && route === "dashboard")
      fail("Ruta no disponible", 404);
    stage = "request.validation";
    if (!get) browserOrigin(req);
    const body = get ? {} : parse(await rawBody(req, 128_000));
    if (route === "login") {
      stage = "login.initialize";
      const { db } = await replica();
      await claim(db, installation);
      stage = "login.authenticate";
      const result = await replicaTransaction(installation, true,
        (db, session, state) => loginRemote(db, session, installation, state.ready, body));
      if (result.error) return reply({ error: result.error }, 401);
      const response = reply({ ok: true });
      response.cookies.set(remoteCookie, result.token!, { secure: true, httpOnly: true, sameSite: "strict", path: "/", maxAge: sessionAge });
      return response;
    }
    const token = req.cookies.get(remoteCookie)?.value ?? "";
    stage = route + ".session";
    if (route === "logout") {
      if (token) await replicaTransaction(installation, true, (db, session) => logoutRemote(db, session, installation, token));
      const response = reply({ ok: true });
      response.cookies.set(remoteCookie, "", { secure: true, httpOnly: true, sameSite: "strict", path: "/", maxAge: 0 });
      return response;
    }
    if (!token) fail("Inicie sesión", 401);
    stage = route + ".transaction";
    return reply(await replicaTransaction(installation, !get, async (db, session, state) => {
      stage = route + ".authorize";
      const user = await remoteUser(db, session, installation, state.ready, token);
      stage = route + ".query";
      if (!get) {
        if (id && suffix === "cancel") return cancelCommand(db, session, installation, id);
        if (route === "commands" && !id) return enqueueCommand(db, session, state, body, user, req.headers.get("idempotency-key"));
        fail("Ruta no disponible", 404);
      }
      if (route === "commands" && id) {
        if (suffix || !isUuid(id)) fail("Datos inválidos");
        const command = await commands(db).findOne({ installation, id }, { session, projection: { _id: 0, actorUuid: 0 } });
        if (!command) fail("Comando no encontrado", 404);
        return command;
      }
      const data = await dashboard(db, session, state, req.nextUrl.searchParams);
      return route === "commands" ? data.history : { ...data, username: user.username };
    }));
  } catch (error) { return failure(error, "remote-admin", stage); }
}
export const GET = handle;
export const POST = handle;
