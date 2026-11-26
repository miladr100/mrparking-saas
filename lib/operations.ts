import { quote } from "./tariffs";
import { MAX_CENTS } from "./money";
import { hash } from "./security";
import { businessDay } from "./environment";
import { configuration } from "./database/bootstrap";
import type { Cash, Configuration, Movement, Payment, Repositories, User, Vehicle } from "./database/types";

export class OperationError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}
export function fail(message: string, status?: number): never { throw new OperationError(message, status); }
export function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) fail("Valor inválido");
  return value;
}
export function text(value: unknown, max = 200) {
  if (typeof value !== "string" || value.length > max) fail("Texto inválido");
  return value.trim();
}
export const moneyAmount = (value: unknown, min = 0) => integer(value, min, MAX_CENTS);
export type Input = Record<string, unknown>;
export function object(value: unknown): Input {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("Datos inválidos");
  return value as Input;
}
const safeUser = ({ id, uuid, username, role, active }: User) => ({ id, uuid, username, role, active });

function plateNumber(value: unknown) {
  const plate = text(value, 30).toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!plate) fail("Placa requerida");
  return plate;
}
function vehicleDetails(b: Input) {
  return { plate: plateNumber(b.plate), model: text(b.model ?? ""), color: text(b.color ?? ""), notes: text(b.notes ?? "") };
}

function summarize(cash: Cash, payments: Payment[], movements: Movement[]) {
  let ef = 0, card = 0, refunds = 0, cashRefunds = 0, deposits = 0, withdrawals = 0;
  for (const p of payments) {
    if (p.reversed) {
      refunds += p.amount;
      if (p.method === "cash") cashRefunds += p.amount;
    } else if (p.method === "cash") ef += p.amount;
    else card += p.amount;
  }
  for (const m of movements) {
    if (m.amount > 0) deposits += m.amount;
    else withdrawals -= m.amount;
  }
  const expected = cash.opening + ef + deposits - withdrawals;
  return { ...cash, ef, card, refunds, cashRefunds, deposits, withdrawals, revenue: ef + card, expected,
    difference: cash.counted === null ? null : cash.counted - expected };
}

export async function cashSummary(r: Repositories, cash: Cash) {
  const payments = await r.payments.list({ cash_id: cash.id });
  const movements = await r.movements.list({ cash_id: cash.id });
  return summarize(cash, payments, movements);
}

function groupByCash<T extends { cash_id: number }>(rows: T[]) {
  const groups = new Map<number, T[]>();
  for (const row of rows) {
    const group = groups.get(row.cash_id);
    if (group) group.push(row);
    else groups.set(row.cash_id, [row]);
  }
  return groups;
}

export async function state(r: Repositories, user: User, timeZone: string) {
  const admin = user.role === "admin";
  const today = businessDay(timeZone);
  const cfg = await configuration(r);
  const cash = await r.cash.one({ closed: null });
  const payments = await r.payments.list();
  const paid = new Set(payments.filter((payment) => !payment.reversed).map((payment) => payment.vehicle_id));
  const vehicles = (await r.vehicles.list(undefined, { order: "id", descending: true })).filter(
    (v) => admin || v.status === "ACTIVE" ||
      [v.entered, v.exited].some((at) => at !== null && businessDay(timeZone, at) === today),
  ).map((v) => ({ ...v, paid: paid.has(v.id) }));
  const base = { user: safeUser(user), config: cfg, vehicles, day: today, timeZone,
    cash: cash ? { id: cash.id, day: cash.day } : null };
  if (!admin) return base;
  const paymentsByCash = groupByCash(payments);
  const movementsByCash = groupByCash(await r.movements.list());
  const history = (await r.cash.list(undefined, { order: "id", descending: true })).map((item) =>
    summarize(item, paymentsByCash.get(item.id) ?? [], movementsByCash.get(item.id) ?? []));
  return { ...base, cash: cash ? history.find(({ id }) => id === cash.id) ?? null : null,
    history, users: (await r.users.list()).map(safeUser),
    audit: await r.audit.list(undefined, { order: "id", descending: true, limit: 100 }) };
}

function calculate(v: Vehicle, now = Date.now()) {
  const snapshot: Configuration = JSON.parse(v.snapshot);
  const minutes = Math.max(0, Math.floor((now - v.entered) / 60000));
  return v.mode === "daily"
    ? { minutes, billed: 0, cents: snapshot.daily }
    : quote(minutes, snapshot.rates, snapshot.tolerance);
}
export async function exitQuote(r: Repositories, b: Input) {
  const v = await r.vehicles.one({ id: integer(b.id, 1), status: "ACTIVE" });
  if (!v) fail("Vehículo no encontrado");
  return { ...calculate(v), paid: !!await r.payments.one({ vehicle_id: v.id, reversed: 0 }) };
}

export function applySettings(cfg: Configuration, b: Input): Configuration {
  const next = { ...cfg };
  for (const key of ["name", "address"] as const)
    if (Object.hasOwn(b, key)) next[key] = text(b[key]);
  for (const key of ["capacity", "tolerance"] as const)
    if (Object.hasOwn(b, key)) next[key] = integer(b[key], key === "capacity" ? 1 : 0, 1_000_000);
  if (Object.hasOwn(b, "daily")) next.daily = moneyAmount(b.daily, 1);
  if (Object.hasOwn(b, "paper")) {
    if (b.paper !== 58 && b.paper !== 80) fail("Papel inválido");
    next.paper = b.paper;
  }
  if (Object.hasOwn(b, "rates")) {
    if (!Array.isArray(b.rates) || b.rates.length > 100) fail("Tarifas inválidas");
    next.rates = b.rates.map((value) => {
      const rate = object(value);
      return { minutes: integer(rate.minutes, 1, 1_000_000), cents: moneyAmount(rate.cents, 1) };
    });
  }
  const schedule = (value: unknown) => {
    const period = object(value);
    if (typeof period.open !== "string" || typeof period.close !== "string" ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(period.open) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(period.close))
      fail("Horario inválido");
    return { open: period.open, close: period.close };
  };
  if (Object.hasOwn(b, "hours")) {
    if (!Array.isArray(b.hours) || b.hours.length !== 7) fail("Horario inválido");
    next.hours = b.hours.map(schedule);
  }
  if (Object.hasOwn(b, "holidays")) {
    next.holidays = Object.fromEntries(Object.entries(object(b.holidays)).map(([day, period]) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day)
        fail("Horario inválido");
      return [day, period === null ? null : schedule(period)];
    }));
  }
  quote(1, next.rates, next.tolerance);
  const changed = cfg.daily !== next.daily || cfg.tolerance !== next.tolerance ||
    JSON.stringify(cfg.rates) !== JSON.stringify(next.rates);
  next.tariffVersion = (cfg.tariffVersion ?? 1) + Number(changed);
  delete (next as Configuration & { opening?: number }).opening;
  return next;
}

export async function mutate(r: Repositories, path: string, b: Input, user: User, timeZone: string, token = "") {
  const now = Date.now(), uid = user.id;
  const admin = () => { if (user.role !== "admin") fail("Sin permiso", 403); };
  const cash = async () => await r.cash.one({ closed: null }) ?? fail("Abra la caja primero");
  let auditAction = path;
  let record: { id: number; uuid: string } | undefined;
  let result: Record<string, unknown> = { ok: true };
  async function pay(id: number, amount: number, open: Cash) {
    moneyAmount(amount);
    const method = b.method;
    if (method !== "cash" && method !== "card") fail("Método inválido");
    if (method === "card" && b.cardApproved !== true) fail("Confirme la terminal bancaria");
    const received = method === "cash" ? moneyAmount(b.received) : amount;
    if (received < amount) fail("Efectivo insuficiente");
    await r.payments.insert({ vehicle_id: id, cash_id: open.id, method, amount, received, change: received - amount, at: now, user_id: uid, reversed: 0 });
    return received - amount;
  }
  switch (path) {
    case "cash/open":
      if (await r.cash.one({ closed: null })) fail("Caja ya abierta");
      record = await r.cash.insert({ day: businessDay(timeZone, now), opened: now, opening: moneyAmount(b.opening),
        opened_by: uid, closed: null, counted: null, note: null, closed_by: null });
      break;
    case "cash/close": {
      const current = await cash();
      const counted = moneyAmount(b.counted), note = text(b.note ?? "");
      const { expected } = await cashSummary(r, current);
      if (b.expected !== undefined && b.expected !== expected) fail("El saldo esperado cambió. Actualice el resumen de cierre.");
      if (counted !== expected && !note) fail("Justifique la diferencia");
      if (await r.vehicles.one({ status: "ACTIVE" }) && b.confirm !== true) fail("Confirme vehículos pendientes");
      await r.cash.update({ id: current.id }, { closed: now, counted, note, closed_by: uid });
      record = current;
      result = { ok: true, difference: counted - expected };
      break;
    }
    case "entry": {
      const current = await cash(), cfg = await configuration(r), details = vehicleDetails(b);
      if (b.mode !== "time" && b.mode !== "daily") fail("Modalidad inválida");
      if (await r.vehicles.one({ plate: details.plate, status: "ACTIVE" })) fail("Ya existe un vehículo activo con esta placa", 409);
      if (await r.vehicles.count({ status: "ACTIVE" }) >= cfg.capacity && b.confirm !== true)
        fail("Estacionamiento lleno; confirme entrada");
      const vehicle = await r.vehicles.insert({ ...details, mode: b.mode, snapshot: JSON.stringify(cfg), entered: now,
        entry_user: uid, terminal: text(b.terminal || "01"), status: "ACTIVE", exited: null, exit_user: null, total: null });
      const paid = b.mode === "daily" && b.prepaid === true;
      const change = paid ? await pay(vehicle.id, cfg.daily, current) : 0;
      record = vehicle;
      result = { id: vehicle.id, change, vehicle, paid };
      break;
    }
    case "exit": {
      const current = await cash(), id = integer(b.id, 1);
      const vehicle = await r.vehicles.one({ id, status: "ACTIVE" });
      if (!vehicle) fail("Vehículo no disponible");
      const amount = calculate(vehicle, now).cents;
      if (b.expected !== amount) fail("La tarifa cambió; calcule nuevamente");
      const paid = await r.payments.one({ vehicle_id: id, reversed: 0 });
      const change = paid ? 0 : await pay(id, amount, current);
      await r.vehicles.update({ id, status: "ACTIVE" }, { status: "COMPLETED", exited: now, exit_user: uid, total: amount });
      record = vehicle;
      result = { change, amount };
      break;
    }
    case "settings": {
      admin();
      const next = applySettings(await configuration(r), b);
      await r.settings.update({ id: 1 }, { config: JSON.stringify(next) });
      break;
    }
    case "cash/password": {
      admin();
      const password = text(b.password, 256);
      if (password.length < 8) fail("Mínimo 8 caracteres");
      await r.settings.update({ id: 1 }, { cash_hash: hash(password) });
      break;
    }
    case "users":
    case "users/edit": {
      admin();
      const id = path === "users/edit" ? integer(b.id, 1) : undefined;
      const username = text(b.username, 80), role = b.role;
      if (!username || (role !== "admin" && role !== "operator")) fail("Datos inválidos");
      const password = b.password === undefined ? "" : text(b.password, 256);
      if ((!id || password) && password.length < 10) fail("La contraseña debe tener al menos 10 caracteres");
      if (id === uid && role !== "admin") fail("No puede cambiar el perfil de su propia cuenta");
      const existing = await r.users.one({ username });
      if (existing && existing.id !== id) {
        if (id || existing.active !== 0) fail("El nombre de usuario ya está en uso");
        await r.users.update({ id: existing.id }, { password: hash(password), role, active: 1 });
        await r.auth.remove({ user_id: existing.id });
        record = existing;
        auditAction = "users/reactivate";
        result = { ok: true, reactivated: true };
      } else if (id) {
        const target = await r.users.one({ id, active: 1 });
        if (!target) fail("Usuario no encontrado");
        await r.users.update({ id }, { username, role, ...(password ? { password: hash(password) } : {}) });
        if (password) await r.auth.remove({ user_id: id, token: { ne: token } });
        record = target;
      } else {
        record = await r.users.insert({ username, password: hash(password), role, active: 1 });
      }
      break;
    }
    case "users/delete": {
      admin();
      const id = integer(b.id, 1);
      if (id === uid) fail("No puede eliminar su propia cuenta");
      const target = await r.users.one({ id, active: 1 });
      if (!target) fail("Usuario no encontrado");
      await r.users.update({ id }, { active: 0 });
      await r.auth.remove({ user_id: id });
      record = target;
      break;
    }
    case "movement": {
      admin();
      if (b.kind !== "withdrawal" && b.kind !== "supply") fail("Datos inválidos");
      const note = text(b.note);
      if (!note) fail("Datos inválidos");
      record = await r.movements.insert({ cash_id: (await cash()).id, amount: moneyAmount(b.amount, 1) * (b.kind === "withdrawal" ? -1 : 1), note, at: now, user_id: uid });
      break;
    }
    case "vehicle/edit":
    case "vehicle/cancel": {
      admin();
      const id = integer(b.id, 1);
      const target = await r.vehicles.one({ id });
      if (!target) fail("Vehículo no encontrado");
      if (path === "vehicle/edit") {
        const details = vehicleDetails(b);
        if (target.status === "ACTIVE" && await r.vehicles.one({ plate: details.plate, status: "ACTIVE", id: { ne: id } }))
          fail("Ya existe un vehículo activo con esta placa", 409);
        await r.vehicles.update({ id }, details);
      } else {
        if (await r.payments.one({ vehicle_id: id, reversed: 0 }))
          fail("Registro pagado: requiere ajuste financiero aún no disponible");
        await r.vehicles.update({ id }, { status: "CANCELLED" });
      }
      record = target;
      break;
    }
    default: fail("Ruta no disponible", 404);
  }
  await r.audit.insert({ at: now, user_id: uid, action: auditAction, detail: JSON.stringify(
    record ? { id: record.id, uuid: record.uuid } : path === "settings" ? { changed: Object.keys(b) } : {},
  ) });
  return result;
}
