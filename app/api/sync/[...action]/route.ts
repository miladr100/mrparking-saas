import type { NextRequest } from "next/server";
import { checkProtocol, failure, parse, rawBody, replicaEnvironment, reply } from "../../../../lib/hybrid/http";
import { acknowledge, consumeRequest, handshake, ingest, replica, reserveCommands } from "../../../../lib/hybrid/replica";
import { verifyRequest } from "../../../../lib/hybrid/protocol";
import { fail } from "../../../../lib/operations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handle(req: NextRequest, ctx: { params: Promise<{ action: string[] }> }) {
  try {
    const route = (await ctx.params).action.join("/");
    const { installation, secret } = replicaEnvironment();
    const method = req.method;
    if (req.nextUrl.search || !(method === "GET" ? ["commands", "status"] : ["handshake", "push", "bootstrap", "commands/ack"]).includes(route))
      fail("Ruta no disponible", 404);
    const raw = method === "GET" ? "" : await rawBody(req);
    const nonce = verifyRequest(secret, method, "/api/sync/" + route, installation, req.headers, raw);
    const { db } = await replica();
    await consumeRequest(db, installation, nonce);
    if (route === "commands") return reply({ commands: await reserveCommands(installation) });
    if (route === "status") return reply(await handshake(installation));
    const body = parse(raw);
    checkProtocol(body);
    if (route === "handshake") {
      if (Object.keys(body).length !== 1) fail("Datos inválidos");
      return reply(await handshake(installation));
    }
    if (route === "commands/ack") return reply(await acknowledge(installation, body.outcome));
    if (Array.isArray(body.events) && body.events.some((event) =>
      String(event?.type).startsWith("BOOTSTRAP_") !== (route === "bootstrap")))
      fail("Fase de sincronización inválida", 409);
    return reply(await ingest(installation, body));
  } catch (error) { return failure(error); }
}
export const GET = handle;
export const POST = handle;
