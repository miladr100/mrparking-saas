import { randomBytes } from "node:crypto";
import type { Repositories, Store, User, Vehicle } from "../database/types";
import { hash } from "../security";
import { quote } from "../tariffs";
import { applySettings, fail, integer, mutate, object, OperationError, text, type Input } from "../operations";
import { recordChanges } from "../outbox";
import { checkedCommand, latestFields, type Command, type CommandResult } from "./commands";
import { canonical, clockWindow, isUuid, project, revision, type Entity } from "./protocol";
import { appendEvent, loadMeta, saveMeta } from "./local-state";
import { createHybridBackup } from "./backup";

export type LocalTask = { id: string; type: string; target?: string; version?: string; expires: number; requestedBy: string };
const result = (status: CommandResult["status"], message: string): CommandResult => ({ status, message });
const processed = (installation: string, id: string) => "processed:" + installation + ":" + id;
const taskKey = (installation: string, id: string) => "task:" + installation + ":" + id;
const rowInput = (value: object) => value as Input;
function expect(table: Entity, row: object, version: string | undefined) {
  if (revision(project(table, rowInput(row))) !== version)
    fail("La versión local cambió; revise los datos antes de volver a solicitarlo", 409);
}
async function audit(r: Repositories, at: number, actor: number, commandId: string, details: Input = {}) {
  await r.audit.insert({ at, user_id: actor, action: "sync/command", detail: JSON.stringify({ commandId, ...details }) });
}
function bill(v: Vehicle, entered: number, exited: number) {
  const saved = JSON.parse(v.snapshot);
  return v.mode === "daily" ? saved.daily : quote(Math.floor((exited - entered) / 60000), saved.rates, saved.tolerance).cents;
}

async function execute(r: Repositories, command: Command, installation: string, actor: User, timeZone: string) {
  const { type, target, expectedVersion, payload, requestedAt } = command;
  const queued = async (target?: string, version?: string) => {
    const task: LocalTask = { id: command.id, type, target, version, expires: Date.now() + 60 * 60_000, requestedBy: command.requestedBy };
    await saveMeta(r, taskKey(installation, command.id), task);
    return result("APPLIED", "Solicitud registrada; requiere confirmación de un administrador local");
  };
  if (type.startsWith("UPDATE_") && ["UPDATE_TARIFFS", "UPDATE_TOLERANCE", "UPDATE_CAPACITY", "UPDATE_OPERATING_HOURS",
    "UPDATE_HOLIDAYS", "UPDATE_ESTABLISHMENT"].includes(type)) {
    const current = await r.settings.one({ id: 1 }) ?? fail("Configuración no inicializada");
    const cfg = JSON.parse(current.config);
    if (expectedVersion) expect("settings", current, expectedVersion);
    else for (const key of Object.keys(payload)) {
      if (!latestFields.has(key)) fail("Comando no permitido", 403);
      const localTime = await loadMeta(r, "clock:" + installation + ":" + key, 0);
      if (localTime >= requestedAt) return result("CONFLICT", "Una configuración local igual o más reciente tiene prioridad");
    }
    applySettings(cfg, payload);
    await mutate(r, "settings", payload, actor, timeZone);
    return result("APPLIED", "Configuración aplicada");
  }
  if (type === "REQUEST_SYNC") return result("APPLIED", "Cola local procesada hasta este contacto");
  if (type === "UPDATE_CASH_AUTHORIZATION_PASSWORD") return queued();
  if (type === "CREATE_USER") {
    if (await r.users.one({ username: String(payload.username) })) fail("El nombre de usuario ya está en uso", 409);
    const user = await r.users.insert({ username: String(payload.username), role: payload.role as User["role"],
      active: 0, password: hash(randomBytes(32).toString("hex")) });
    return queued(user.uuid, revision(project("users", rowInput(user))));
  }
  if (["UPDATE_USER", "DEACTIVATE_USER", "REQUEST_PASSWORD_RESET"].includes(type)) {
    const user = await r.users.one({ uuid: target }) ?? fail("Usuario no encontrado");
    expect("users", user, expectedVersion);
    if (type === "REQUEST_PASSWORD_RESET") return queued(user.uuid, expectedVersion);
    if (type === "DEACTIVATE_USER") {
      if (!user.active) fail("El usuario ya está desactivado");
      await mutate(r, "users/delete", { id: user.id }, actor, timeZone);
    } else {
      if (!user.active) fail("El usuario requiere activación local");
      await mutate(r, "users/edit", { ...payload, id: user.id }, actor, timeZone);
      if (payload.role !== user.role) await r.auth.remove({ user_id: user.id });
    }
    return result("APPLIED", "Usuario actualizado");
  }
  if (type === "REQUEST_PAYMENT_REVERSAL") {
    const payment = await r.payments.one({ uuid: target }) ?? fail("Pago no encontrado");
    expect("payments", payment, expectedVersion);
    if (payment.reversed) fail("El pago ya fue revertido", 409);
    if (!await r.cash.one({ id: payment.cash_id, closed: null })) fail("El pago pertenece a una caja cerrada", 409);
    return queued(payment.uuid, expectedVersion);
  }
  const vehicle = await r.vehicles.one({ uuid: target }) ?? fail("Vehículo no encontrado");
  expect("vehicles", vehicle, expectedVersion);
  if (vehicle.status === "CANCELLED") fail("El registro ya fue cancelado", 409);
  if (type === "CANCEL_PARKING_SESSION") {
    await mutate(r, "vehicle/cancel", { id: vehicle.id }, actor, timeZone);
  } else if (type === "UPDATE_PARKING_ENTRY" || type === "UPDATE_PARKING_EXIT") {
    const entered = Number(payload.entered ?? vehicle.entered);
    const exited = typeof payload.exited === "number" ? payload.exited : vehicle.exited;
    if (type === "UPDATE_PARKING_EXIT" && vehicle.status !== "COMPLETED" ||
      entered > Date.now() || exited !== null && (exited < entered || exited > Date.now())) fail("Horario inválido");
    const payment = await r.payments.one({ vehicle_id: vehicle.id, reversed: 0 });
    if ((entered !== vehicle.entered || exited !== vehicle.exited) &&
      (payment && !await r.cash.one({ id: payment.cash_id, closed: null }) ||
        exited !== null && (payment || vehicle.total !== null) && bill(vehicle, entered, exited) !== (payment?.amount ?? vehicle.total)))
      fail("La edición requiere revisión financiera local", 409);
    if (type === "UPDATE_PARKING_ENTRY") await mutate(r, "vehicle/edit", {
      id: vehicle.id, plate: payload.plate ?? vehicle.plate, model: payload.model ?? vehicle.model ?? "",
      color: payload.color ?? vehicle.color ?? "", notes: vehicle.notes ?? "",
    }, actor, timeZone);
    if (entered !== vehicle.entered || exited !== vehicle.exited) await r.vehicles.update({ id: vehicle.id }, { entered, exited });
    await audit(r, Date.now(), actor.id, command.id, { reason: payload.reason, previous: {
      plate: vehicle.plate, model: vehicle.model, color: vehicle.color, entered: vehicle.entered, exited: vehicle.exited,
    } });
  } else fail("Comando no permitido", 403);
  return result("APPLIED", "Registro actualizado");
}

const commandPaths: Record<string, string> = {
  CREATE_USER: "users", UPDATE_USER: "users/edit", DEACTIVATE_USER: "users/delete",
  UPDATE_PARKING_ENTRY: "vehicle/edit", UPDATE_PARKING_EXIT: "vehicle/edit", CANCEL_PARKING_SESSION: "vehicle/cancel",
};
export async function processCommand(store: Store, installation: string, raw: unknown, timeZone: string, skew: number, isLease: (r: Repositories) => Promise<void>) {
  const command = object(raw) as unknown as Command;
  if (!isUuid(command.id) || !isUuid(command.actorUuid) || command.installation !== installation ||
    command.status !== "PROCESSING") fail("Comando inválido", 409);
  const input = checkedCommand({ type: command.type, target: command.target, expectedVersion: command.expectedVersion, payload: command.payload });
  const requestedAt = integer(command.requestedAt, 1), expiresAt = integer(command.expiresAt, requestedAt);
  if (typeof command.requestedBy !== "string" || command.requestedBy.length > 80 || expiresAt - requestedAt > 24 * 3600_000)
    fail("Comando inválido", 409);
  const key = processed(installation, command.id);
  const now = Date.now();
  const remember = async (r: Repositories, value: CommandResult) => {
    await saveMeta(r, key, value);
    return value;
  };
  async function authorised(r: Repositories) {
    await isLease(r);
    return r.users.one({ uuid: command.actorUuid, role: "admin", active: 1 });
  }
  try {
    // A durable file name makes retries safe even if the process stops after the copy.
    let backup: Awaited<ReturnType<typeof createHybridBackup>> | undefined;
    if (input.type === "REQUEST_BACKUP") {
      const canRun = await store.transaction(async (r) => {
        const actor = await authorised(r);
        if (!actor || expiresAt < now || requestedAt > now + clockWindow) return false;
        if (await loadMeta(r, key, null)) return false;
        return true;
      });
      if (canRun) backup = await createHybridBackup(command.id, "remote");
    }
    return await store.transaction(async (r) => {
      await isLease(r);
      const previous = await loadMeta<CommandResult | null>(r, key, null);
      if (previous) return previous;
      const actor = await authorised(r);
      if (!actor) return remember(r, result("REJECTED", "El administrador ya no está autorizado localmente"));
      if (expiresAt < now) return remember(r, result("EXPIRED", "El comando venció"));
      if (requestedAt > now + clockWindow || !input.expectedVersion &&
        Object.keys(input.payload).some((field) => latestFields.has(field)) && Math.abs(skew) > 120_000)
        return remember(r, result("CONFLICT", "Revise la sincronización de los relojes"));
      const path = commandPaths[input.type] ?? (input.type.startsWith("UPDATE_") && input.type !== "UPDATE_CASH_AUTHORIZATION_PASSWORD"
        ? "settings" : "remote/result");
      const outcome = await recordChanges(r, installation, path, async (tracked) => {
        let applied;
        if (backup) {
          await recordBackup(r, installation, backup);
          applied = backup.result === "ok" ? result("APPLIED", "Respaldo local creado") : result("FAILED", "No se pudo crear el respaldo");
        } else applied = await execute(tracked, { ...command, ...input }, installation, actor, timeZone);
        await audit(tracked, now, actor.id, command.id, { type: input.type, requestedBy: command.requestedBy, reason: input.payload.reason, status: applied.status });
        return applied;
      }, ["UPDATE_TARIFFS", "UPDATE_TOLERANCE"].includes(input.type), requestedAt);
      return remember(r, outcome);
    });
  } catch (error) {
    if (!(error instanceof OperationError) && !(error instanceof Error && error.message === "Tarifas inválidas")) throw error;
    return store.transaction(async (r) => {
      await isLease(r);
      const previous = await loadMeta<CommandResult | null>(r, key, null);
      if (previous) return previous;
      return remember(r, result(error instanceof OperationError && error.status === 409 ? "CONFLICT" : "REJECTED", error.message));
    });
  }
}

export async function recordBackup(r: Repositories, installation: string, item: Awaited<ReturnType<typeof createHybridBackup>>) {
  const key = "backup:" + installation + ":" + item.uuid;
  if (await loadMeta(r, key, null)) return;
  const id = await loadMeta(r, "backup-sequence:" + installation, 0) + 1;
  const change = project("backup", { id, ...item });
  await saveMeta(r, key, change);
  await saveMeta(r, "backup-sequence:" + installation, id);
  await appendEvent(r, installation, item.result === "ok" ? "BACKUP_COMPLETED" : "BACKUP_FAILED", [change]);
}

export async function localTasks(r: Repositories, installation: string) {
  const key = "task:" + installation + ":";
  return (await r.sync_meta.list({ key: { gte: key, lt: key + "~" } }))
    .map((item) => JSON.parse(item.value) as LocalTask).filter(({ expires }) => expires > Date.now());
}

export async function completeLocalTask(r: Repositories, installation: string, actor: User, b: Input, timeZone: string) {
  if (!isUuid(b.id)) fail("Datos inválidos");
  const key = taskKey(installation, b.id);
  const task = await loadMeta<LocalTask | null>(r, key, null);
  if (!task || task.expires <= Date.now()) fail("La solicitud local no está disponible", 404);
  await recordChanges(r, installation, task.type === "REQUEST_PAYMENT_REVERSAL" ? "payment/reversal" :
    task.type === "UPDATE_CASH_AUTHORIZATION_PASSWORD" ? "cash/password" : "users/edit", async (tracked) => {
    if (task.type === "REQUEST_PAYMENT_REVERSAL") {
      if (b.refunded !== true || !text(b.reason)) fail("Confirme la devolución efectiva e indique el motivo");
      const payment = await tracked.payments.one({ uuid: task.target }) ?? fail("Pago no encontrado");
      expect("payments", payment, task.version);
      if (payment.reversed || !await tracked.cash.one({ id: payment.cash_id, closed: null }))
        fail("El pago ya fue revertido o la caja está cerrada", 409);
      await tracked.payments.update({ id: payment.id }, { reversed: 1 });
    } else {
      const password = text(b.password, 256);
      if (task.type === "UPDATE_CASH_AUTHORIZATION_PASSWORD")
        await mutate(tracked, "cash/password", { password }, actor, timeZone);
      else {
        if (password.length < 10) fail("La contraseña debe tener al menos 10 caracteres");
        const user = await tracked.users.one({ uuid: task.target }) ?? fail("Usuario no encontrado");
        expect("users", user, task.version);
        await tracked.users.update({ id: user.id }, { password: hash(password), active: 1 });
        await tracked.auth.remove({ user_id: user.id });
      }
    }
    await audit(tracked, Date.now(), actor.id, task.id, { type: task.type, reason: b.reason, confirmed: true });
    await tracked.sync_meta.remove({ key });
  });
}
