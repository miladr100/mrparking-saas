import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ClientSession, Db } from "mongodb";
import { fail, text, type Input } from "../operations";
import { hash, verify } from "../security";
import { digest, isUuid } from "./protocol";
import { records } from "./replica";

export const remoteCookie = "__Host-parking_remote";
export const sessionAge = 4 * 60 * 60;
type Credential = { _id: string; installation: string; username: string; actorUuid: string; password: string; active: boolean };
type Session = { _id: string; installation: string; username: string; actorUuid: string; expires: Date };
const credentials = (db: Db) => db.collection<Credential>("remote_auth_credentials");
const sessions = (db: Db) => db.collection<Session>("remote_auth_sessions");
const authorized = (db: Db, session: ClientSession, installation: string, uuid: string) =>
  records(db).findOne({ installation, table: "users", entityUuid: uuid, "row.role": "admin", "row.active": 1 }, { session });

export async function loginRemote(db: Db, session: ClientSession, installation: string, b: Input) {
  if (Object.keys(b).some((key) => key !== "username" && key !== "password")) fail("Datos inválidos");
  const username = text(b.username, 80), password = text(b.password, 256);
  const now = Date.now();
  const attempts = db.collection<{ _id: string; expires: Date; count: number }>("remote_auth_attempts");
  const attemptKey = installation + ":" + Math.floor(now / (15 * 60_000));
  const row = await attempts.findOne({ _id: attemptKey }, { session });
  if (row && row.count >= 10) return { error: "Demasiados intentos; espere 15 minutos" };
  const bound = process.env.REMOTE_ADMIN_LOCAL_UUID;
  if (!isUuid(bound)) throw Error("Configure REMOTE_ADMIN_LOCAL_UUID");
  let account = await credentials(db).findOne({ _id: installation + ":" + username, installation }, { session });
  if (!account && !await credentials(db).findOne({ installation }, { session }) &&
    username === process.env.REMOTE_ADMIN_USERNAME && await authorized(db, session, installation, bound)) {
    const initial = process.env.REMOTE_ADMIN_PASSWORD;
    if (!initial || initial.length < 14 || initial.length > 256 || initial !== initial.trim())
      throw Error("Configure REMOTE_ADMIN_PASSWORD (14–256 caracteres)");
    // Do not create a credential from an unverified login request.
    if (timingSafeEqual(Buffer.from(digest(password), "hex"), Buffer.from(digest(initial), "hex"))) {
      account = { _id: installation + ":" + username, installation, username, actorUuid: bound, password: hash(initial), active: true };
      await credentials(db).insertOne(account, { session });
    }
  }
  if (!account?.active || account.actorUuid !== bound || !verify(password, account.password) ||
    !await authorized(db, session, installation, account.actorUuid)) {
    await attempts.updateOne({ _id: attemptKey }, { $inc: { count: 1 },
      $setOnInsert: { expires: new Date(now + 30 * 60_000) } }, { upsert: true, session });
    return { error: "Credenciales incorrectas" };
  }
  await attempts.deleteOne({ _id: attemptKey }, { session });
  const token = randomBytes(32).toString("hex");
  await sessions(db).insertOne({ _id: digest(token), installation, username, actorUuid: account.actorUuid,
    expires: new Date(now + sessionAge * 1000) }, { session });
  await db.collection("remote_auth_audit").insertOne({ installation, username, action: "login", at: now }, { session });
  return { token };
}

export async function remoteUser(db: Db, session: ClientSession, installation: string, token: string) {
  if (!/^[a-f0-9]{64}$/.test(token)) fail("Inicie sesión", 401);
  const user = await sessions(db).findOne({ _id: digest(token), installation, expires: { $gt: new Date() } }, { session });
  const account = user && await credentials(db).findOne({ _id: installation + ":" + user.username, installation, active: true }, { session });
  if (!user || !account || account.actorUuid !== user.actorUuid || user.actorUuid !== process.env.REMOTE_ADMIN_LOCAL_UUID ||
    !await authorized(db, session, installation, user.actorUuid)) fail("Inicie sesión", 401);
  return user;
}
export async function logoutRemote(db: Db, session: ClientSession, installation: string, token: string) {
  await sessions(db).deleteOne({ _id: digest(token), installation }, { session });
}
