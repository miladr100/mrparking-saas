import { defaultConfiguration } from "../database/bootstrap";
import { applySettings, fail, integer, object, text, type Input } from "../operations";
import { generalFields, isUuid } from "./protocol";

export const configurationCommands = {
  UPDATE_TARIFFS: ["rates", "daily"], UPDATE_TOLERANCE: ["tolerance"], UPDATE_CAPACITY: ["capacity"],
  UPDATE_OPERATING_HOURS: ["hours"], UPDATE_HOLIDAYS: ["holidays"], UPDATE_ESTABLISHMENT: ["name", "address", "paper"],
} as const;
const userCommands = ["CREATE_USER", "UPDATE_USER", "DEACTIVATE_USER", "REQUEST_PASSWORD_RESET"] as const;
const vehicleCommands = ["UPDATE_PARKING_ENTRY", "UPDATE_PARKING_EXIT", "CANCEL_PARKING_SESSION"] as const;
export const commandTypes = [...Object.keys(configurationCommands), ...userCommands, ...vehicleCommands,
  "REQUEST_PAYMENT_REVERSAL", "UPDATE_CASH_AUTHORIZATION_PASSWORD", "REQUEST_SYNC", "REQUEST_BACKUP"] as const;
export type CommandStatus = "PENDING" | "PROCESSING" | "APPLIED" | "REJECTED" | "CONFLICT" | "FAILED" | "CANCELLED" | "EXPIRED";
export type ResultStatus = "APPLIED" | "REJECTED" | "CONFLICT" | "FAILED" | "EXPIRED";
export type CommandResult = { status: ResultStatus; message: string };
export type CommandInput = { type: string; target?: string; expectedVersion?: string; payload: Input };
export type Command = CommandInput & {
  id: string; installation: string; sequence: number; requestedBy: string; actorUuid: string;
  requestedAt: number; expiresAt: number; status: CommandStatus; attempts: number;
  processedAt?: number; leaseUntil?: number; result?: CommandResult;
};
export const latestFields = new Set<string>(generalFields);

function only(input: Input, keys: readonly string[]) {
  if (Object.keys(input).some((key) => !keys.includes(key))) fail("El comando contiene campos no autorizados");
}
export function checkedCommand(raw: unknown): CommandInput {
  const source = object(raw);
  only(source, ["type", "target", "expectedVersion", "payload"]);
  const type = source.type;
  if (typeof type !== "string" || !commandTypes.includes(type)) fail("Comando no permitido", 403);
  const b = object(source.payload ?? {});
  const configKeys = Object.hasOwn(configurationCommands, type)
    ? configurationCommands[type as keyof typeof configurationCommands] : null;
  const targeted = [...userCommands.slice(1), ...vehicleCommands, "REQUEST_PAYMENT_REVERSAL"].includes(type);
  const strict = targeted || type === "UPDATE_TARIFFS" || type === "UPDATE_TOLERANCE";
  if (targeted && !isUuid(source.target) || !targeted && source.target !== undefined) fail("Identidad de entidad inválida");
  if (strict ? typeof source.expectedVersion !== "string" || !/^[a-f0-9]{64}$/.test(source.expectedVersion) :
    source.expectedVersion !== undefined) fail("Versión de comando inválida");
  let payload: Input;
  if (configKeys) {
    only(b, configKeys);
    if (!Object.keys(b).length) fail("Datos inválidos");
    const validated = applySettings(defaultConfiguration(), b);
    payload = Object.fromEntries(Object.keys(b).map((key) => [key, validated[key as keyof typeof validated]]));
  } else if (type === "CREATE_USER" || type === "UPDATE_USER") {
    only(b, ["username", "role"]);
    const username = text(b.username, 80), role = b.role;
    if (!username || (role !== "operator" && role !== "admin")) fail("Datos inválidos");
    payload = { username, role };
  } else if (type === "UPDATE_PARKING_ENTRY" || type === "UPDATE_PARKING_EXIT") {
    const entry = type === "UPDATE_PARKING_ENTRY";
    only(b, entry ? ["plate", "model", "color", "entered", "reason"] : ["exited", "reason"]);
    const reason = text(b.reason);
    if (!reason) fail("Indique el motivo");
    payload = { reason };
    if (entry) {
      for (const field of ["plate", "model", "color"] as const)
        if (Object.hasOwn(b, field)) payload[field] = text(b[field], field === "plate" ? 30 : 200);
    }
    const timeField = entry ? "entered" : "exited";
    if (Object.hasOwn(b, timeField)) payload[timeField] = integer(b[timeField], 1);
    if (Object.keys(payload).length < 2) fail("Datos inválidos");
  } else if (["CANCEL_PARKING_SESSION", "REQUEST_PAYMENT_REVERSAL", "DEACTIVATE_USER"].includes(type)) {
    only(b, ["reason"]);
    const reason = text(b.reason);
    if (!reason) fail("Indique el motivo");
    payload = { reason };
  } else {
    only(b, []);
    payload = {};
  }
  return { type, ...(targeted ? { target: source.target as string } : {}),
    ...(strict ? { expectedVersion: source.expectedVersion as string } : {}), payload };
}
