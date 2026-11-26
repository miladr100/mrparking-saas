"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { formatMxn } from "../../lib/money";

type Row = Record<string, unknown>;
type Item = { row: Row; entityUuid: string; revision: string };
type Command = {
  id: string; type: string; status: string; requestedBy: string; requestedAt: number;
  processedAt?: number; attempts: number; target?: string; result?: { message: string };
};
type Dashboard = {
  username: string; installation: string; ready: boolean; cursor: number; lastContact: number; lastSync: number | null;
  active: number; pending: number; errors: number; history: Command[]; rows: Record<string, Item[]>;
};

const actions: Record<string, { label: string; section?: string; fields: string[]; strict?: boolean }> = {
  UPDATE_TARIFFS: { label: "Cambiar tarifas", section: "settings", fields: ["rates", "daily"], strict: true },
  UPDATE_TOLERANCE: { label: "Cambiar tolerancia", section: "settings", fields: ["tolerance"], strict: true },
  UPDATE_CAPACITY: { label: "Cambiar capacidad", section: "settings", fields: ["capacity"] },
  UPDATE_OPERATING_HOURS: { label: "Cambiar horario", section: "settings", fields: ["hours"] },
  UPDATE_HOLIDAYS: { label: "Cambiar días festivos", section: "settings", fields: ["holidays"] },
  UPDATE_ESTABLISHMENT: { label: "Cambiar datos del establecimiento", section: "settings", fields: ["name", "address", "paper"] },
  CREATE_USER: { label: "Crear usuario con activación local", fields: ["username", "role"] },
  UPDATE_USER: { label: "Editar usuario", section: "users", fields: ["username", "role"], strict: true },
  DEACTIVATE_USER: { label: "Desactivar usuario", section: "users", fields: ["reason"], strict: true },
  REQUEST_PASSWORD_RESET: { label: "Solicitar cambio de contraseña", section: "users", fields: [], strict: true },
  UPDATE_PARKING_ENTRY: { label: "Editar entrada", section: "vehicles", fields: ["plate", "model", "color", "entered", "reason"], strict: true },
  UPDATE_PARKING_EXIT: { label: "Editar salida existente", section: "vehicles", fields: ["exited", "reason"], strict: true },
  CANCEL_PARKING_SESSION: { label: "Cancelar registro", section: "vehicles", fields: ["reason"], strict: true },
  REQUEST_PAYMENT_REVERSAL: { label: "Solicitar devolución", section: "payments", fields: ["reason"], strict: true },
  UPDATE_CASH_AUTHORIZATION_PASSWORD: { label: "Solicitar cambio local de clave de caja", fields: [] },
  REQUEST_SYNC: { label: "Sincronizar ahora", fields: [] },
  REQUEST_BACKUP: { label: "Solicitar respaldo local", fields: [] },
};
const statusLabels: Record<string, string> = {
  PENDING: "Pendiente", PROCESSING: "En proceso", APPLIED: "Aplicado", REJECTED: "Rechazado",
  CONFLICT: "Conflicto", FAILED: "Error", CANCELLED: "Cancelado", EXPIRED: "Vencido",
  ACTIVE: "Estacionado", COMPLETED: "Concluido", admin: "Administrador", operator: "Operador",
  cash: "Efectivo", card: "Tarjeta", ok: "Correcto", failed: "Error", remote: "Remoto", manual: "Manual", automatic: "Automático",
};
const tabs: Record<string, string> = {
  vehicles: "Vehículos", payments: "Pagos y devoluciones", cash: "Cajas",
  movements: "Movimientos", settings: "Tarifas y configuración", users: "Usuarios", audit: "Auditoría", backup: "Respaldos",
};
const fields: Record<string, [string, string][]> = {
  vehicles: [["id","Folio"],["plate","Placa"],["model","Modelo"],["color","Color"],["entered","Entrada"],["exited","Salida"],["status","Estado"],["terminal","Terminal"]],
  payments: [["id","Pago"],["vehicle_id","Folio"],["cash_id","Caja"],["method","Método"],["amount","Importe"],["reversed","Devuelto"],["at","Fecha"]],
  cash: [["id","Caja"],["day","Día"],["opened","Apertura"],["closed","Cierre"],["opening","Fondo inicial"],["counted","Efectivo contado"]],
  movements: [["cash_id","Caja"],["amount","Importe"],["at","Fecha"],["user_id","Responsable"]],
  users: [["username","Usuario"],["role","Perfil"],["active","Activo"]],
  audit: [["at","Fecha"],["user_id","Responsable"],["action","Acción"],["detail","Detalle"]],
  backup: [["at","Fecha"],["size","Tamaño (bytes)"],["kind","Tipo"],["result","Resultado"]],
};
const tableDate = new Intl.DateTimeFormat("es-MX", { dateStyle: "short", timeStyle: "short", timeZone: "America/Mexico_City" });
const label = (value: unknown) => statusLabels[String(value)] ?? String(value);
function display(value: unknown, key = "") {
  if (value === null || value === undefined || value === "") return "—";
  if (["opened", "closed", "entered", "exited", "at"].includes(key)) return tableDate.format(Number(value));
  if (["amount", "opening", "counted"].includes(key)) return formatMxn(Number(value));
  if (["active", "reversed"].includes(key)) return value ? "Sí" : "No";
  return typeof value === "object" ? JSON.stringify(value) : label(value);
}
async function api(path: string, body?: object, requestId?: string) {
  const response = await fetch("/api/admin/" + path, { cache: "no-store", method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json", ...(requestId ? { "Idempotency-Key": requestId } : {}) } : {}, body: body ? JSON.stringify(body) : undefined });
  const parsed = await response.json();
  if (!response.ok) throw Object.assign(new Error(parsed.error), { status: response.status });
  return parsed;
}

export default function RemoteConsole() {
  const [data, setData] = useState<Dashboard | null>(null);
  const [tab, setTab] = useState("vehicles");
  const [type, setType] = useState("UPDATE_CAPACITY");
  const [target, setTarget] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [editedRevision, setEditedRevision] = useState<string>();
  const pending = useRef<{ body: string; id: string } | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [offline, setOffline] = useState(false);
  const [filter, setFilter] = useState({ type: "", status: "", from: "", until: "" });

  async function refresh(query = filter) {
    const params = new URLSearchParams(Object.entries(query).filter(([, value]) => value));
    if (query.until) params.set("until", query.until + "T23:59:59.999Z");
    try {
      setData(await api("dashboard?" + params));
      setOffline(false);
    } catch (failure) {
      if ((failure as { status?: number }).status === 401) setData(null);
      else setOffline(true);
    }
  }
  useEffect(() => {
    void refresh(filter);
    const timer = setInterval(() => void refresh(filter), 3000);
    return () => clearInterval(timer);
  }, [filter]);

  const action = actions[type];
  const choices = (action.section ? data?.rows[action.section] ?? [] : []).filter(({ row }) =>
    type !== "UPDATE_PARKING_EXIT" || row.status === "COMPLETED");
  const selected = action.section === "settings" ? choices[0] : choices.find(({ entityUuid }) => entityUuid === target);
  const config = data?.rows.settings?.[0]?.row.config as Row | undefined;
  const row = action.section === "settings" ? config : selected?.row;
  const stale = offline || !data?.lastContact || Date.now() - data.lastContact > 150_000;
  const currencies = new Set(["daily"]);
  function initialValue(field: string) {
    if (field === "reason") return "";
    const initial = row?.[field];
    if (initial === undefined) return field === "role" ? "operator" : "";
    if (field === "entered" || field === "exited") return initial === null ? "" : new Date(Number(initial)).toISOString();
    if (field === "rates") return JSON.stringify((initial as { minutes: number; cents: number }[])
      .map(({ minutes, cents }) => ({ minutos: minutes, mxn: cents / 100 })), null, 2);
    if (currencies.has(field)) return String(Number(initial) / 100);
    return typeof initial === "object" ? JSON.stringify(initial, null, 2) : String(initial ?? "");
  }
  function mxn(value: string) {
    if (!/^\d+(?:\.\d{1,2})?$/.test(value)) throw Error("Indique un importe en MXN con hasta dos decimales.");
    const [whole, fraction = ""] = value.split(".");
    return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  }
  function changeField(field: string, value: string) {
    if (!editedRevision && selected?.revision) setEditedRevision(selected.revision);
    setValues((draft) => ({ ...draft, [field]: value }));
  }
  async function act(path: string, body: object, success: string) {
    setBusy(true); setNotice(""); setError("");
    let requestId: string | undefined;
    if (path === "commands") {
      const serialized = JSON.stringify(body);
      requestId = pending.current?.body === serialized ? pending.current.id : crypto.randomUUID();
      pending.current = { body: serialized, id: requestId };
    }
    try {
      await api(path, body, requestId);
      if (requestId || path === "logout") pending.current = null;
      setNotice(success);
      await refresh();
    } catch (failure) {
      if (requestId && ((failure as { status?: number }).status ?? 500) < 500) pending.current = null;
      setError((failure as Error).message);
    } finally { setBusy(false); }
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError("");
    try {
      const payload: Row = {};
      for (const field of action.fields) {
        const value = values[field] ?? initialValue(field);
        if (!value) {
          if (field === "reason") throw Error("Indique el motivo.");
          continue;
        }
        if (["capacity", "tolerance", "paper"].includes(field)) payload[field] = Number(value);
        else if (field === "daily") payload[field] = mxn(value);
        else if (["entered", "exited"].includes(field)) {
          const timestamp = Date.parse(value);
          if (!Number.isFinite(timestamp) || !value.endsWith("Z")) throw Error("Indique la fecha y hora en ISO 8601 UTC.");
          payload[field] = timestamp;
        } else if (field === "rates") payload.rates = JSON.parse(value).map((rate: { minutos: number; mxn: number }) =>
          ({ minutes: rate.minutos, cents: mxn(String(rate.mxn)) }));
        else if (field === "hours" || field === "holidays") payload[field] = JSON.parse(value);
        else payload[field] = value;
      }
      if (action.section && !selected) throw Error("Seleccione un registro.");
      void act("commands", { type, payload,
        ...(action.section && action.section !== "settings" ? { target } : {}),
        ...(action.strict ? { expectedVersion: editedRevision ?? selected?.revision } : {}),
      }, "Solicitud registrada. Pendiente de confirmación local.");
    } catch (failure) {
      setError(failure instanceof SyntaxError ? "Revise el formato JSON." : (failure as Error).message);
    }
  }

  if (!data) return (
    <main className="login">
      <h1>Administración remota</h1>
      <form onSubmit={(e) => {
        e.preventDefault();
        void act("login", Object.fromEntries(new FormData(e.currentTarget)), "Sesión iniciada.");
      }}>
        <label>Usuario <input name="username" required autoComplete="username" /></label>
        <label>Contraseña <input name="password" type="password" required autoComplete="current-password" /></label>
        <button disabled={busy}>Iniciar sesión</button>
        {(error || offline) && <p className="error" role="alert">{error || "No se pudo conectar con el panel."}</p>}
      </form>
    </main>
  );

  const labels: Record<string, string> = {
    rates: "Intervalos en MXN (JSON)", daily: "Tarifa diaria (MXN)", tolerance: "Tolerancia (min)",
    capacity: "Capacidad", hours: "Horario (JSON)", holidays: "Días festivos (JSON)", name: "Establecimiento",
    address: "Dirección", paper: "Ancho de papel (mm)", username: "Usuario", role: "Perfil",
    plate: "Placa", model: "Modelo", color: "Color", entered: "Entrada (UTC)", exited: "Salida (UTC)", reason: "Motivo",
  };
  return (
    <main className="remote-console">
      <header>
        <div><h1>Administración remota</h1><p>{data.installation} · {data.username}</p></div>
        <button onClick={() => void act("logout", {}, "Sesión cerrada.")}>Cerrar sesión</button>
      </header>
      <section className="remote-card" aria-labelledby="sync-heading">
        <h2 id="sync-heading">Sincronización</h2>
        <dl className="remote-metrics">
          <div><dt>Estado</dt><dd>{!data.ready ? "Carga inicial pendiente" : stale ? "Datos desactualizados" : "Conexión reciente"}</dd></div>
          <div><dt>Último contacto</dt><dd>{data.lastContact ? tableDate.format(data.lastContact) : "—"}</dd></div>
          <div><dt>Última sincronización</dt><dd>{data.lastSync ? tableDate.format(data.lastSync) : "—"}</dd></div>
          <div><dt>Última secuencia recibida</dt><dd>{data.cursor}</dd></div>
          <div><dt>Estacionados según la réplica</dt><dd>{data.ready ? data.active : "—"}</dd></div>
          <div><dt>Comandos pendientes</dt><dd>{data.pending}</dd></div>
          <div><dt>Comandos con error o conflicto</dt><dd>{data.errors}</dd></div>
        </dl>
        {!data.ready && <p role="status">La sincronización inicial está pendiente. Los registros aparecerán al completarse.</p>}
        {stale && <p className="error">Sin conexión reciente con el servidor local.{data.ready ? " Se muestran los últimos datos recibidos." : ""}</p>}
      </section>

      <section className="remote-card" aria-labelledby="records-heading">
        <h2 id="records-heading">Registros de la réplica</h2>
        <nav className="remote-tabs" aria-label="Categorías de registros">
          {Object.entries(tabs).map(([key, name]) => <button key={key} aria-pressed={tab === key} onClick={() => setTab(key)}>{name}</button>)}
        </nav>
        {tab === "settings" ? config ? <pre>{JSON.stringify({
          ...config, daily: formatMxn(Number(config.daily)),
          rates: (config.rates as { minutes: number; cents: number }[]).map(({ minutes, cents }) => ({ minutos: minutes, precio: formatMxn(cents) })),
        }, null, 2)}</pre> : <p>Sin configuración sincronizada.</p> : (
          <div className="scroll"><table>
            <thead><tr>{fields[tab].map(([key, name]) => <th key={key}>{name}</th>)}</tr></thead>
            <tbody>{(data.rows[tab] ?? []).map(({ row, entityUuid }) => <tr key={entityUuid}>
              {fields[tab].map(([key]) => <td key={key}>{display(row[key], key)}</td>)}</tr>)}</tbody>
          </table></div>
        )}
      </section>

      <form onSubmit={submit}>
        <h2>Solicitar cambio administrativo</h2>
        <label>Comando
          <select value={type} onChange={(e) => { setType(e.target.value); setTarget(""); setValues({}); setEditedRevision(undefined); }}>
            {Object.entries(actions).map(([key, item]) => <option key={key} value={key}>{item.label}</option>)}
          </select>
        </label>
        {action.section && action.section !== "settings" && <label>Registro
          <select required value={target} onChange={(e) => { setTarget(e.target.value); setValues({}); setEditedRevision(undefined); }}>
            <option value="">Seleccione un registro</option>
            {choices.map(({ entityUuid, row }) => <option key={entityUuid} value={entityUuid}>
              {String(row.username ?? row.plate ?? "Pago " + row.id)}
            </option>)}
          </select>
        </label>}
        {action.fields.map((field) => <label key={field}>{labels[field]}
          {field === "role" ? <select value={values[field] ?? initialValue(field)}
            onChange={(e) => changeField(field, e.target.value)}><option value="operator">Operador</option><option value="admin">Administrador</option></select>
            : ["rates", "hours", "holidays"].includes(field) ? <textarea rows={5} value={values[field] ?? initialValue(field)}
              onChange={(e) => changeField(field, e.target.value)} />
            : <input value={values[field] ?? initialValue(field)} required={field === "reason" || field === "username"}
              onChange={(e) => changeField(field, e.target.value)} />}
        </label>)}
        <button disabled={busy || offline || !data.ready}>Enviar solicitud</button>
        {notice && <p role="status">{notice}</p>}
        {error && <p className="error" role="alert">{error}</p>}
      </form>
      <section className="remote-card" aria-labelledby="commands-heading">
        <h2 id="commands-heading">Historial de comandos</h2>
        <div className="remote-filters">
          <label>Tipo<select value={filter.type} onChange={(e) => setFilter({ ...filter, type: e.target.value })}>
            <option value="">Todos</option>{Object.entries(actions).map(([key, item]) => <option key={key} value={key}>{item.label}</option>)}
          </select></label>
          <label>Estado<select value={filter.status} onChange={(e) => setFilter({ ...filter, status: e.target.value })}>
            <option value="">Todos</option>{["PENDING","PROCESSING","APPLIED","REJECTED","CONFLICT","FAILED","CANCELLED","EXPIRED"].map((key) =>
              <option key={key} value={key}>{label(key)}</option>)}
          </select></label>
          <label>Desde<input type="date" value={filter.from} onChange={(e) => setFilter({ ...filter, from: e.target.value })} /></label>
          <label>Hasta<input type="date" value={filter.until} onChange={(e) => setFilter({ ...filter, until: e.target.value })} /></label>
        </div>
        <div className="scroll"><table><thead><tr>
          {["Comando", "Administrador", "Solicitud", "Estado", "Ejecución", "Resultado", "Intentos", "Registro", "Acción"].map((name) =>
            <th key={name}>{name}</th>)}
        </tr></thead><tbody>{data.history.map((item) => <tr key={item.id}>
          <td>{actions[item.type]?.label ?? item.type}</td><td>{item.requestedBy}</td><td>{tableDate.format(item.requestedAt)}</td>
          <td>{label(item.status)}</td><td>{item.processedAt ? tableDate.format(item.processedAt) : "—"}</td>
          <td>{item.result?.message ?? "—"}</td><td>{item.attempts}</td><td>{item.target ?? "—"}</td>
          <td>{item.status === "PENDING" && <button disabled={busy} onClick={() => void act("commands/" + item.id + "/cancel", {}, "Comando cancelado.")}>Cancelar</button>}</td>
        </tr>)}</tbody></table></div>
      </section>
    </main>
  );
}
