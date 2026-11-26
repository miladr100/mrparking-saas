"use client";
import { useEffect, useRef, useState } from "react";
import { clearEntryDraft, readEntryDraft, writeEntryDraft, type EntryDraft } from "../lib/drafts";
import { formatMxn, MAX_CENTS, pesosToCents } from "../lib/money";
import { DEFAULT_LOCALE, isLocale, locales, translate, type Locale } from "../lib/i18n";
class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}
async function api(path: string, body?: unknown, requestKey?: string) {
  const r = await fetch("/api/" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", ...(requestKey ? { "Idempotency-Key": requestKey } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  const v = await r.json();
  if (!r.ok) throw new ApiError(v.error, r.status);
  return v;
}
const emptyDraft: EntryDraft = { model: "", color: "", terminal: "01" };
const maxPesos = MAX_CENTS / 100;
const protectedWrites = new Set(["entry", "exit", "cash/open", "cash/close", "movement"]);
type UserAccount = {
  id: number;
  username: string;
  role: "admin" | "operator";
  active: number;
};

type SettingsSection = "general" | "rates";
type SettingsSave = { status: "saving" | "saved" } | { status: "error"; message: string };

type LocalSave = "idle" | "saving" | "saved" | "failed" | "unconfirmed";

function HeaderStatus({ label, tone }: { label: string; tone: "positive" | "negative" | "neutral" }) {
  return (
    <span className="header-status">
      <span className={"status-dot " + tone} aria-hidden="true" />
      {label}
    </span>
  );
}

type EntryField = "plate" | "terminal" | "received";
type EntryErrors = Partial<Record<EntryField, string>>;

const requiredMark = <span className="required-mark" aria-hidden="true"> *</span>;

function entryFieldError(field: EntryField, message?: string) {
  return message && <small id={`entry-${field}-error`} className="field-error">{message}</small>;
}

const sidebarIcons = {
  "Panel principal": "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  "Registrar entrada": "M13 3h7v18h-7 M3 12h13m-4-4 4 4-4 4",
  "Registrar salida": "M11 3H4v18h7 M9 12h12m-4-4 4 4-4 4",
  "Vehículos": "M5 17v2m14-2v2M3 13l2-2 2-5h10l2 5 2 2v4H3z M5 11h14 M7 14h1m8 0h1",
  "Historial": "M3 12a9 9 0 1 1 3 6.7 M3 7v5h5 M12 7v5l3 2",
  "Caja": "M3 7h18v13H3z M3 13h18 M10 16h4 M7 7V4h5",
  "Reportes": "M4 4v16h16 M8 16v-4m5 4V8m5 8V5",
  "Usuarios": "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0Z M22 21v-2a4 4 0 0 0-3-3.9 M17 3.2a4 4 0 0 1 0 7.6",
  "Configuración": "M3 6h5m4 0h9 M3 12h10m4 0h4 M3 18h3m4 0h11 M8 4v4m5 2v4m-7 2v4",
  "Auditoría": "M9 5H5v16h14V5h-4 M9 3h6v4H9z M8 14l2 2 5-5",
  logout: "M10 4H4v16h6 M9 12h12m-4-4 4 4-4 4",
  parking: "M3 3h18v18H3z M9 17V7h4a2.5 2.5 0 0 1 0 5H9",
};

function SidebarIcon({ name }: { name: keyof typeof sidebarIcons }) {
  return (
    <svg className="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={sidebarIcons[name]} />
    </svg>
  );
}

export default function Page() {
  const [locale, setLocale] = useState<Locale>(DEFAULT_LOCALE);
  const t = (message: string, values?: Record<string, string>) => translate(locale, message, values);
  const money = formatMxn;
  const errorLabel = (message: string) => {
    if (message.includes("UNIQUE constraint failed: vehicles.plate"))
      return t("Ya existe un vehículo activo con esta placa");
    return translate(locale, message, undefined, "No se pudo completar la operación.");
  };
  const [entryDraft, setEntryDraft] = useState(emptyDraft);
  const draftRevision = useRef(0);
  const sessionUser = useRef<string | undefined>(undefined);
  const pendingWrites = useRef(new Map<string, { body: string; key: string }>());
  const actionReady = useRef(true);
  const exitDialog = useRef<HTMLDialogElement>(null);
  const exitQuoteRequest = useRef(0);
  const [exitError, setExitError] = useState("");
  const [updatingQuote, setUpdatingQuote] = useState(false);
  const [localSave, setLocalSave] = useState<LocalSave>("idle");
  const [countedCash, setCountedCash] = useState("");
  const [entryErrors, setEntryErrors] = useState<EntryErrors>({});
  const [editingUser, setEditingUser] = useState<UserAccount | null>(null);
  const [userNotice, setUserNotice] = useState("");
  const [settingsSave, setSettingsSave] = useState<Partial<Record<SettingsSection, SettingsSave>>>({});
  const [s, S] = useState<any>(null),
    [ready, R] = useState(false),
    [err, E] = useState(""),
    [offline, O] = useState(false),
    [tab, T] = useState("Panel principal"),
    [dark, D] = useState(false),
    [ticket, K] = useState<any>(null),
    [q, Q] = useState<any>(null),
    [selected, V] = useState<any>(null),
    [mode, M] = useState("time"),
    [pre, P] = useState(false),
    [method, H] = useState("cash"),
    [received, C] = useState(""),
    [settings, G] = useState<any>(null),
    [search, F] = useState(""),
    [closing, B] = useState<any>(null),
    [busy, U] = useState(false);
  const date = (n: number) => new Date(n).toLocaleString(locale, { timeZone: s?.timeZone });
  const draftUser = s?.user?.uuid as string | undefined;
  useEffect(() => {
    setEntryDraft(emptyDraft);
    const revision = ++draftRevision.current;
    if (draftUser) void readEntryDraft(draftUser).then((draft) => {
      if (draft && draftRevision.current === revision) setEntryDraft(draft);
    });
    return () => { draftRevision.current += 1; };
  }, [draftUser]);

  function editDraft(field: keyof EntryDraft, value: string) {
    draftRevision.current += 1;
    const draft = { ...entryDraft, [field]: value };
    setEntryDraft(draft);
    if (draftUser) void writeEntryDraft(draftUser, draft);
  }
  const showExitDialog = Boolean(s && tab === "Registrar salida" && selected && q);
  useEffect(() => {
    const dialog = exitDialog.current;
    if (showExitDialog && dialog && !dialog.open) dialog.showModal();
  }, [showExitDialog]);

  function clearSessionData() {
    if (sessionUser.current) void clearEntryDraft(sessionUser.current);
    sessionUser.current = undefined;
    draftRevision.current += 1;
    pendingWrites.current.clear();
    setEntryDraft(emptyDraft);
    setEntryErrors({});
    setCountedCash("");
    setEditingUser(null);
    setUserNotice("");
    setSettingsSave({});
    setLocalSave("idle");
    exitQuoteRequest.current += 1;
    exitDialog.current?.close();
    setExitError("");
    setUpdatingQuote(false);
    T("Panel principal");
    K(null);
    B(null);
    V(null);
    Q(null);
    G(null);
    F("");
    C("");
    H("cash");
    M("time");
    P(false);
  }

  async function refresh() {
    try {
      const v = await api("state");
      if (sessionUser.current && sessionUser.current !== v.user.uuid) clearSessionData();
      sessionUser.current = v.user.uuid;
      S(v);
      O(false);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.message === "HYBRID_REPLICA") {
        window.location.replace("/remote");
        return;
      }
      if (e instanceof ApiError && e.status === 401) {
        S(null);
        O(false);
        if (sessionUser.current) clearSessionData();
      }
      else O(true);
    } finally {
      R(true);
    }
  }
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 3000);
    D(localStorage.getItem("theme") === "dark");
    const savedLocale = localStorage.getItem("locale");
    if (isLocale(savedLocale)) setLocale(savedLocale);
    if (typeof indexedDB !== "undefined") indexedDB.deleteDatabase("parking-cache");
    if ("serviceWorker" in navigator)
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    document.documentElement.lang = locale;
    document.title = translate(locale, "Estacionamiento");
  }, [locale]);
  function changeLocale(value: string) {
    if (!isLocale(value)) return;
    setLocale(value);
    localStorage.setItem("locale", value);
  }
  function changeTheme(value: boolean) {
    D(value);
    localStorage.setItem("theme", value ? "dark" : "light");
  }
  async function act(path: string, b: any, done?: (v: any) => void, failed?: (message: string) => void) {
    if (!actionReady.current) return;
    if (offline && path !== "logout") {
      const message = "Servidor no disponible";
      if (failed) failed(message);
      else E(message);
      return;
    }
    actionReady.current = false;
    U(true);
    E("");
    const savesLocally = path !== "login" && path !== "logout";
    if (savesLocally) setLocalSave("saving");
    let requestKey: string | undefined;
    if (protectedWrites.has(path)) {
      // Keep a key in memory only while the outcome of this exact request is unknown.
      const body = JSON.stringify(Object.fromEntries(Object.entries(b).filter(([key]) => key !== "password")));
      const pending = pendingWrites.current.get(path);
      requestKey = pending?.body === body ? pending.key :
        Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, "0")).join("");
      pendingWrites.current.set(path, { body, key: requestKey });
    }
    try {
      const v = await api(path, b, requestKey);
      pendingWrites.current.delete(path);
      if (savesLocally) setLocalSave("saved");
      done?.(v);
      await refresh();
    } catch (e) {
      const rejected = e instanceof ApiError && e.status < 500;
      if (rejected) pendingWrites.current.delete(path);
      if (savesLocally) setLocalSave(rejected ? "failed" : "unconfirmed");
      const message = (e as Error).message;
      if (failed) failed(message);
      else E(message);
    } finally {
      actionReady.current = true;
      U(false);
    }
  }
  function clearSettingsFeedback(section: SettingsSection) {
    setSettingsSave((previous) => ({ ...previous, [section]: undefined }));
  }
  function saveSettings(section: SettingsSection, values: object) {
    if (busy) return;
    setSettingsSave((previous) => ({ ...previous, [section]: { status: "saving" } }));
    const finish = (result: SettingsSave) => {
      setSettingsSave((previous) => previous[section]?.status === "saving"
        ? { ...previous, [section]: result }
        : previous);
    };
    act("settings", values, () => finish({ status: "saved" }),
      (message) => finish({ status: "error", message }));
  }
  function settingsSaveControls(section: SettingsSection) {
    const feedback = settingsSave[section];
    return (
      <>
        <button disabled={busy}>{t(feedback?.status === "saving" ? "Guardando configuración…" : "Guardar configuración")}</button>
        {feedback?.status === "saved" && (
          <p className="settings-saved" role="status">{t("Configuración guardada.")}</p>
        )}
        {feedback?.status === "error" && (
          <p className="error" role="alert">{t("No se pudo guardar la configuración.")} {errorLabel(feedback.message)}</p>
        )}
      </>
    );
  }
  const fields = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    return Object.fromEntries(new FormData(e.currentTarget));
  };
  const cents = pesosToCents;
  const payment = () => ({
    method,
    received: received === "" ? 0 : cents(received),
    cardApproved: method === "card",
  });
  const payFields = (amount: number, entryError?: string) => (
    <>
      <label>
        <span>{t("Método")}{entryError !== undefined && requiredMark}</span>
        <select required={entryError !== undefined} value={method} onChange={(e) => {
          H(e.target.value);
          if (entryError !== undefined) setEntryErrors((errors) => ({ ...errors, received: undefined }));
        }}>
          <option value="cash">{t("Efectivo")}</option>
          <option value="card">{t("Tarjeta")}</option>
        </select>
      </label>
      {method === "cash" ? (
        <>
          <label>
            <span>{t("Efectivo recibido (MXN)")}{entryError !== undefined && requiredMark}</span>
            <input
              name="received"
              aria-invalid={entryError ? true : undefined}
              aria-describedby={entryError ? "entry-received-error" : undefined}
              type="number"
              min="0"
              step="0.01"
              required
              value={received}
              onChange={(e) => C(e.target.value)}
            />
            {entryFieldError("received", entryError && t(entryError))}
          </label>
          <p>
            {t("Cambio")}:{" "}
            <strong>{money(Math.max(0, (cents(received) || 0) - amount))}</strong>
          </p>
        </>
      ) : (
        <p>{t("Confirme el pago en la terminal bancaria antes de continuar.")}</p>
      )}
    </>
  );
  if (!ready) return <main>{t("Cargando…")}</main>;
  if (!s)
    return (
      <main className="login">
        <h1>{t("Estacionamiento")}</h1>
        <form onSubmit={(e) => act("login", fields(e))}>
          <label>
            {t("Usuario")}
            <input name="username" required />
          </label>
          <label>
            {t("Contraseña")}
            <input name="password" type="password" required />
          </label>
          <button disabled={busy}>{t("Iniciar sesión")}</button>
        </form>
        <p className="error">
          {err ? errorLabel(err) : offline ? t("Servidor no disponible") : ""}
        </p>
      </main>
    );
  const admin = s.user.role === "admin",
    active = s.vehicles.filter((v: any) => v.status === "ACTIVE"),
    cfg = s.config;
  const localSaveLabels: Record<LocalSave, string> = {
    idle: "Guardado local disponible",
    saving: "Guardando localmente…",
    saved: "Guardado localmente",
    failed: "No se guardó localmente",
    unconfirmed: "Guardado local sin confirmar",
  };
  const onlineSaveLabels: Record<LocalSave, string> = {
    idle: "Guardado en línea disponible",
    saving: "Guardando en línea…",
    saved: "Guardado en línea",
    failed: "No se guardó en línea",
    unconfirmed: "Guardado en línea sin confirmar",
  };
  const menu: (keyof typeof sidebarIcons)[] = [
    "Panel principal",
    "Registrar entrada",
    "Registrar salida",
    "Vehículos",
    "Historial",
    "Caja",
    ...(admin ? (["Reportes", "Usuarios"] as const) : []),
    "Configuración",
    ...(admin ? (["Auditoría"] as const) : []),
  ];
  function closeExitDialog() {
    exitQuoteRequest.current += 1;
    exitDialog.current?.close();
    setExitError("");
    setUpdatingQuote(false);
    V(null);
    Q(null);
  }
  async function loadExitQuote(id: number, update = false) {
    const request = ++exitQuoteRequest.current;
    setUpdatingQuote(update);
    try {
      const quote = await api("quote", { id });
      if (request !== exitQuoteRequest.current) return;
      Q(quote);
      if (update) setExitError("La tarifa cambió. Revise el nuevo importe antes de confirmar.");
    } catch (error) {
      if (request !== exitQuoteRequest.current) return;
      const message = (error as Error).message;
      if (update) setExitError(message);
      else E(message);
    } finally {
      if (request === exitQuoteRequest.current) setUpdatingQuote(false);
    }
  }
  function pick(v: any) {
    if (busy) return;
    V(v);
    Q(null);
    E("");
    setExitError("");
    loadExitQuote(v.id);
    T("Registrar salida");
  }
  function table(rows: any[]) {
    return (
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>{t("Folio")}</th>
              <th>{t("Placa")}</th>
              <th>{t("Entrada")}</th>
              <th>{t("Salida")}</th>
              <th>{t("Estado")}</th>
              <th>{t("Acciones")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((v) => (
              <tr key={v.id}>
                <td>{v.id}</td>
                <td>{v.plate}</td>
                <td>{date(v.entered)}</td>
                <td>{v.exited ? date(v.exited) : "—"}</td>
                <td>{t(v.status)}</td>
                <td>
                  {v.status === "ACTIVE" && (
                    <button onClick={() => pick(v)}>{t("Salida")}</button>
                  )}{" "}
                  <button
                    onClick={() =>
                      K({
                        vehicle: v,
                        paid: v.paid,
                        reprint: true,
                      })
                    }
                  >
                    {t("Boleto")}
                  </button>
                  {admin && (
                    <>
                      <button
                        onClick={() => {
                          const plate = prompt(t("Placa"), v.plate);
                          if (plate) act("vehicle/edit", { ...v, plate });
                        }}
                      >
                        {t("Editar placa")}
                      </button>
                      <button
                        onClick={() =>
                          confirm(t("¿Cancelar registro?")) &&
                          act("vehicle/cancel", { id: v.id })
                        }
                      >
                        {t("Cancelar")}
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  return (
    <div className={dark ? "shell dark" : "shell"}>
      <aside>
        <h2><SidebarIcon name="parking" /> {t("Estacionamiento")}</h2>
        <small>
          {s.user.username} · {admin ? t("Administrador") : t("Operador")}
        </small>
        {menu.map((m) => (
          <button
            className={tab === m ? "current" : ""}
            key={m}
            onClick={() => {
              T(m);
              E("");
              if (m === "Configuración" && admin) {
                G({
                  ...structuredClone(cfg),
                  daily: String(cfg.daily / 100),
                  rates: cfg.rates.map((rate: { minutes: number; cents: number }) => ({
                    minutes: rate.minutes, price: String(rate.cents / 100),
                  })),
                });
                setSettingsSave({});
              }
            }}
          >
            <SidebarIcon name={m} />
            {t(m)}
          </button>
        ))}
        <div className="sidebar-footer">
          <button
            onClick={() =>
              act("logout", {}, () => {
                S(null);
                clearSessionData();
              })
            }
          >
            <SidebarIcon name="logout" />
            {t("Cerrar sesión")}
          </button>
        </div>
      </aside>
      <main>
        <header>
          <h1>{t(tab)}</h1>
          <div className="header-statuses">
            <HeaderStatus
              label={t(offline ? "Estado de caja no disponible" : s.cash ? "Caja abierta" : "Caja cerrada")}
              tone={offline ? "neutral" : s.cash ? "positive" : "negative"}
            />
            <HeaderStatus
              label={t(!offline && s.remoteConnected ? "Servidor remoto conectado" : "Servidor remoto sin conexión")}
              tone={!offline && s.remoteConnected ? "positive" : "negative"}
            />
            <span role="status">
              <HeaderStatus
                label={t(s.appMode === "cloud" ? onlineSaveLabels[offline ? "unconfirmed" : localSave] :
                  offline ? "Servidor local no disponible" : localSaveLabels[localSave])}
                tone={offline || localSave === "failed" ? "negative" : localSave === "saved" || localSave === "idle" ? "positive" : "neutral"}
              />
            </span>
            {s.pendingEvents !== null && s.pendingEvents !== undefined && (
              <HeaderStatus label={t("Eventos pendientes: {count}", { count: String(s.pendingEvents) })} tone="neutral" />
            )}
          </div>
        </header>
        {err && <p className="error">{errorLabel(err)}</p>}
        {offline && (
          <p className="error">
            {t("Datos desactualizados. Operaciones no disponibles.")}
          </p>
        )}
        {tab === "Panel principal" && (
          <>
            {admin && s.appMode === "hybrid" && s.sync && (
              <section className="remote-card" aria-labelledby="local-sync-heading">
                <h2 id="local-sync-heading">Sincronización híbrida</h2>
                <p>{s.sync.ready ? "Carga inicial aplicada" : s.sync.approved ?
                  "Carga histórica preparada" : "Carga histórica pendiente de autorización"}</p>
                <p>Eventos pendientes: {s.sync.pending ?? 0} · Última secuencia confirmada: {s.sync.cursor}</p>
                {s.sync.lastSync && <p>Última sincronización: {date(s.sync.lastSync)}</p>}
                {s.sync.lastError && <p className="error">{s.sync.lastError}</p>}
                {s.sync.configured && !s.sync.approved && (
                  <button disabled={busy || offline} onClick={() => {
                    if (confirm("¿Autoriza preparar el historial de esta instalación para la réplica HTTPS configurada?"))
                      act("hybrid/bootstrap", { confirm: true });
                  }}>Autorizar carga histórica</button>
                )}
                <button disabled={busy || offline} onClick={() =>
                  act("hybrid/backup", {}, (response) => {
                    if (response.result !== "ok") E("No se pudo crear el respaldo");
                    else alert("Respaldo local creado");
                  })}>Crear respaldo local</button>
                {s.sync.tasks?.length > 0 && <h3>Solicitudes pendientes de confirmación local</h3>}
                {s.sync.tasks?.map((task: { id: string; type: string; target?: string; requestedBy: string; expires: number }) => (
                  <form key={task.id} onSubmit={(e) => {
                    const values = fields(e);
                    act("hybrid/task", { ...values, id: task.id, refunded: values.refunded === "on" });
                  }}>
                    <strong>{task.type === "REQUEST_PAYMENT_REVERSAL" ? "Confirmar devolución efectuada" :
                      task.type === "UPDATE_CASH_AUTHORIZATION_PASSWORD" ? "Cambiar clave de caja" :
                        task.type === "CREATE_USER" ? "Activar usuario" : "Restablecer contraseña local"}</strong>
                    <small>{task.requestedBy} · {task.target ?? "Caja"} · Vence: {date(task.expires)}</small>
                    {task.type === "REQUEST_PAYMENT_REVERSAL" ? <>
                      <label><input name="refunded" type="checkbox" required /> Confirmo que la devolución ya se efectuó</label>
                      <label>Motivo<input name="reason" required maxLength={200} /></label>
                    </> : <label>Nueva contraseña
                      <input name="password" type="password" required autoComplete="new-password"
                        minLength={task.type === "UPDATE_CASH_AUTHORIZATION_PASSWORD" ? 8 : 10} maxLength={256} />
                    </label>}
                    <button disabled={busy || offline}>Confirmar localmente</button>
                  </form>
                ))}
              </section>
            )}
            <div className="metrics">
              {[
                [t("Estacionados"), active.length],
                [t("Disponibles"), Math.max(0, cfg.capacity - active.length)],
                [t("Exceso"), Math.max(0, active.length - cfg.capacity)],
                [t("Capacidad"), cfg.capacity],
              ].map(([k, v]) => (
                <section key={k}>
                  <small>{k}</small>
                  <h2>{v}</h2>
                </section>
              ))}
            </div>
            {!s.cash && (
              <button onClick={() => T("Caja")}>{t("Abrir jornada y caja")}</button>
            )}
            {table(active.slice(0, 10))}
          </>
        )}
        {tab === "Registrar entrada" && (
          <form
            noValidate
            onInput={(e) => {
              if (!(e.target instanceof HTMLInputElement)) return;
              const { name } = e.target;
              if (name === "plate" || name === "terminal" || name === "received")
                setEntryErrors((errors) => ({ ...errors, [name]: undefined }));
            }}
            onSubmit={(e) => {
              const form = e.currentTarget;
              const f = fields(e);
              const errors: EntryErrors = {};
              if (!String(f.plate ?? "").toUpperCase().replace(/[^A-Z0-9]/g, ""))
                errors.plate = "Ingrese una placa con letras o números.";
              if (!String(f.terminal ?? "").trim())
                errors.terminal = "Ingrese la terminal.";
              if (mode === "daily" && pre && method === "cash") {
                const input = form.elements.namedItem("received") as HTMLInputElement;
                if (input.validity.badInput || input.validity.stepMismatch || input.validity.rangeUnderflow ||
                  (received !== "" && !Number.isFinite(cents(received))))
                  errors.received = "Ingrese un importe válido con hasta dos decimales.";
                else if (!received.trim())
                  errors.received = "Ingrese el efectivo recibido.";
                else if (cents(received) < cfg.daily)
                  errors.received = "El efectivo recibido no cubre el importe.";
              }
              E("");
              setEntryErrors(errors);
              const firstError = Object.keys(errors)[0];
              if (firstError) {
                (form.elements.namedItem(firstError) as HTMLInputElement)?.focus();
                return;
              }
              if (!s.cash) {
                E("Abra la caja antes de registrar una entrada.");
                return;
              }
              if (
                active.length >= cfg.capacity &&
                !confirm(t("Estacionamiento lleno. ¿Continuar?"))
              )
                return;
              if (
                mode === "daily" &&
                pre &&
                method === "card" &&
                !confirm(t("¿Pago aprobado?"))
              )
                return;
              act(
                "entry",
                {
                  ...f,
                  mode,
                  prepaid: pre,
                  confirm: active.length >= cfg.capacity,
                  ...payment(),
                },
                (v) => {
                  K(v);
                  form.reset();
                  if (draftUser) void clearEntryDraft(draftUser);
                  setEntryDraft(emptyDraft);
                  alert(
                    t("Entrada registrada") +
                      (v.change ? " · " + t("Cambio") + ": " + money(v.change) : ""),
                  );
                },
              );
            }}
          >
            <label>
              <span>{t("Placa")}{requiredMark}</span>
              <input
                name="plate"
                maxLength={30}
                required
                autoFocus
                aria-invalid={!!entryErrors.plate}
                aria-describedby={entryErrors.plate ? "entry-plate-error" : undefined}
              />
              {entryFieldError("plate", entryErrors.plate && t(entryErrors.plate))}
            </label>
            <label>
              {t("Modelo")}
              <input name="model" maxLength={200} value={entryDraft.model} onChange={(e) => editDraft("model", e.target.value)} />
            </label>
            <label>
              {t("Color")}
              <input name="color" maxLength={200} value={entryDraft.color} onChange={(e) => editDraft("color", e.target.value)} />
            </label>
            <label>
              {t("Observaciones")}
              <input name="notes" />
            </label>
            <label>
              <span>{t("Terminal")}{requiredMark}</span>
              <input
                name="terminal"
                maxLength={200}
                value={entryDraft.terminal}
                onChange={(e) => editDraft("terminal", e.target.value)}
                required
                aria-invalid={!!entryErrors.terminal}
                aria-describedby={entryErrors.terminal ? "entry-terminal-error" : undefined}
              />
              {entryFieldError("terminal", entryErrors.terminal && t(entryErrors.terminal))}
            </label>
            <label>
              <span>{t("Modalidad")}{requiredMark}</span>
              <select required value={mode} onChange={(e) => {
                M(e.target.value);
                setEntryErrors((errors) => ({ ...errors, received: undefined }));
              }}>
                <option value="time">{t("Por tiempo")}</option>
                <option value="daily">{t("Diaria")}</option>
              </select>
            </label>
            {mode === "daily" && (
              <>
                <p>{t("Diaria")}: {money(cfg.daily)}</p>
                <label>
                  <input
                    type="checkbox"
                    checked={pre}
                    onChange={(e) => {
                      P(e.target.checked);
                      setEntryErrors((errors) => ({ ...errors, received: undefined }));
                    }}
                  />{" "}
                  {t("Pagar ahora")}
                </label>
                {pre && payFields(cfg.daily, entryErrors.received ?? "")}
              </>
            )}
            <button disabled={busy || offline}>
              {t("Registrar entrada")}
            </button>
          </form>
        )}
        {tab === "Registrar salida" && (
          <>
            <label>
              {t("Buscar placa o folio")}
              <input value={search} onChange={(e) => F(e.target.value)} />
            </label>
            {table(
              active.filter(
                (v: any) =>
                  String(v.id) === search ||
                  v.plate.includes(
                    search.toUpperCase().replace(/[^A-Z0-9]/g, ""),
                  ),
              ),
            )}
            {showExitDialog && (
              <dialog
                ref={exitDialog}
                className="exit-dialog"
                aria-labelledby="exit-dialog-title"
                onCancel={(e) => {
                  e.preventDefault();
                  closeExitDialog();
                }}
                onClick={(e) => {
                  if (e.target === e.currentTarget) closeExitDialog();
                }}
              >
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (busy || updatingQuote) return;
                    setExitError("");
                    if (
                      !q.paid &&
                      method === "card" &&
                      !confirm(t("¿Pago aprobado?"))
                    )
                      return;
                    act(
                      "exit",
                      { id: selected.id, expected: q.cents, ...payment() },
                      (v) => {
                        alert(t("Salida registrada") + " · " + t("Cambio") + ": " + money(v.change));
                        closeExitDialog();
                      },
                      (message) => {
                        if (!exitDialog.current?.open) {
                          E(message);
                        } else if (message === "La tarifa cambió; calcule nuevamente") {
                          loadExitQuote(selected.id, true);
                        } else {
                          setExitError(message);
                        }
                      },
                    );
                  }}
                >
                  <div className="exit-dialog-heading">
                    <h2 id="exit-dialog-title">{selected.plate}</h2>
                    <button type="button" className="exit-dialog-close" aria-label={t("Cerrar")} onClick={closeExitDialog}>
                      <span aria-hidden="true">×</span>
                    </button>
                  </div>
                  <p>
                    {t("Estancia")}: {q.minutes} min · {t("Facturado")}: {q.billed} min
                  </p>
                  <h2>{money(q.cents)}</h2>
                  {q.paid ? <p>{t("Diaria pagada")}</p> : payFields(q.cents)}
                  {exitError && <p className="error" role="alert">{errorLabel(exitError)}</p>}
                  <button disabled={busy || updatingQuote || offline || !s.cash}>
                    {t("Confirmar salida")}
                  </button>
                </form>
              </dialog>
            )}
          </>
        )}
        {tab === "Vehículos" && table(active)}
        {tab === "Historial" && table(s.vehicles)}
        {tab === "Caja" && (
          <>
            {!s.cash ? (
              <form onSubmit={(e) => {
                const values = fields(e);
                act("cash/open", { ...values, opening: cents(values.opening) });
              }}>
                <label>
                  <span>{t("Fondo inicial (MXN)")}{requiredMark}</span>
                  <input name="opening" type="number" min="0" max={maxPesos} step="0.01" defaultValue={500} required />
                </label>
                {!admin && (
                  <label>
                    {t("Clave de autorización")}
                    <input name="password" type="password" required />
                  </label>
                )}
                <button disabled={busy || offline}>{t("Abrir caja")}</button>
              </form>
            ) : (
              <>
                <button
                  onClick={() =>
                    api("cash/summary")
                      .then((summary) => {
                        if (closing?.id !== summary.id) setCountedCash("");
                        B(summary);
                        E("");
                      })
                      .catch((e) => E(e.message))
                  }
                >
                  {t("Ver resumen para cierre")}
                </button>
                {closing?.id === s.cash.id && (
                  <>
                    <dl className="cash-summary">
                      {([
                        ["Fondo inicial", closing.opening],
                        ["Efectivo", closing.ef],
                        ["Tarjeta", closing.card],
                        ["Suplemento", closing.deposits],
                        ["Retiro", closing.withdrawals],
                        ["Reembolsos y ajustes", closing.refunds],
                        ["Ingresos netos", closing.revenue],
                        ["Esperado", closing.expected],
                      ] as [string, number][]).map(([label, value]) => (
                        <div key={label}><dt>{t(label)}</dt><dd>{money(value)}</dd></div>
                      ))}
                    </dl>
                    <form
                      onSubmit={(e) => {
                        const f = fields(e);
                        if (
                          active.length &&
                          !confirm(t("Hay vehículos estacionados. ¿Cerrar?"))
                        )
                          return;
                        act(
                          "cash/close",
                          { ...f, counted: cents(f.counted), expected: closing.expected, confirm: true },
                          () => {
                            B(null);
                            setCountedCash("");
                          },
                        );
                      }}
                    >
                      <label>
                        <span>{t("Efectivo contado (MXN)")}{requiredMark}</span>
                        <input
                          value={countedCash}
                          onChange={(e) => setCountedCash(e.target.value)}
                          name="counted"
                          type="number"
                          min="0"
                          max={maxPesos}
                          step="0.01"
                          required
                        />
                      </label>
                      <output aria-live="polite">
                        {t("Diferencia de caja")}:{" "}
                        <strong>{Number.isFinite(cents(countedCash)) ? money(cents(countedCash) - closing.expected) : "—"}</strong>
                      </output>
                      <label>
                        {t("Justificación de diferencia")}
                        <input name="note" />
                      </label>
                      {!admin && (
                        <label>
                          {t("Clave de autorización")}
                          <input name="password" type="password" required />
                        </label>
                      )}
                      <button disabled={busy || offline}>
                        {t("Cerrar jornada y caja")}
                      </button>
                    </form>
                  </>
                )}
                {admin && (
                  <form
                    onSubmit={(e) => {
                      const f = fields(e);
                      act("movement", { ...f, amount: cents(f.amount) });
                    }}
                  >
                    <label>
                      {t("Movimiento")}
                      <select name="kind">
                        <option value="supply">{t("Suplemento")}</option>
                        <option value="withdrawal">{t("Retiro")}</option>
                      </select>
                    </label>
                    <label>
                      {t("Importe")}
                      <input
                        name="amount"
                        type="number"
                        min="0.01"
                        step="0.01"
                        required
                      />
                    </label>
                    <label>
                      {t("Motivo")}
                      <input name="note" required />
                    </label>
                    <button>{t("Registrar movimiento")}</button>
                  </form>
                )}
              </>
            )}
          </>
        )}
        {tab === "Reportes" && admin && (
          <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>{t("Jornada")}</th>
                <th>{t("Fondo inicial")}</th>
                <th>{t("Efectivo")}</th>
                <th>{t("Tarjeta")}</th>
                <th>{t("Esperado")}</th>
                <th>{t("Contado")}</th>
                <th>{t("Diferencia de caja")}</th>
              </tr>
            </thead>
            <tbody>
              {s.history.map((c: any) => (
                <tr key={c.id}>
                  <td>{new Date(c.day + "T00:00:00").toLocaleDateString(locale)}</td>
                  <td>{money(c.opening)}</td>
                  <td>{money(c.ef)}</td>
                  <td>{money(c.card)}</td>
                  <td>{money(c.expected)}</td>
                  <td>{c.counted === null ? "—" : money(c.counted)}</td>
                  <td>{c.difference === null ? "—" : money(c.difference)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
        {tab === "Usuarios" && admin && (
          <>
            <form
              key={editingUser?.id ?? "new"}
              onSubmit={(e) => {
                const form = e.currentTarget;
                const data = fields(e);
                setUserNotice("");
                act(
                  editingUser ? "users/edit" : "users",
                  editingUser
                    ? { ...data, id: editingUser.id, role: data.role ?? editingUser.role }
                    : data,
                  (response) => {
                    if (response.reactivated) {
                      setUserNotice(String(data.username).trim());
                    }
                    form.reset();
                    setEditingUser(null);
                  },
                );
              }}
            >
              {editingUser && <h3>{t("Editar usuario")}</h3>}
              <label>
                {t("Usuario")}
                <input name="username" defaultValue={editingUser?.username} maxLength={80} required />
              </label>
              <label>
                {t("Contraseña")}
                <input
                  name="password"
                  type="password"
                  autoComplete="new-password"
                  minLength={10}
                  maxLength={256}
                  required={!editingUser}
                  aria-describedby={editingUser ? "user-password-help" : undefined}
                />
              </label>
              {editingUser && (
                <small id="user-password-help">
                  {t("Deje este campo vacío para conservar la contraseña actual.")}
                </small>
              )}
              <label>
                {t("Perfil")}
                <select
                  name="role"
                  defaultValue={editingUser?.role ?? "operator"}
                  disabled={editingUser?.id === s.user.id}
                >
                  <option value="operator">{t("Operador")}</option>
                  <option value="admin">{t("Administrador")}</option>
                </select>
              </label>
              <button disabled={busy}>{editingUser ? t("Guardar cambios") : t("Crear usuario")}</button>
              {editingUser && (
                <button type="button" disabled={busy} onClick={() => { setEditingUser(null); E(""); }}>
                  {t("Cancelar")}
                </button>
              )}
            </form>
            {userNotice && <p role="status">{t("El usuario {user} ya existía y se reactivó con la nueva contraseña.", { user: userNotice })}</p>}
            <ul className="user-list" aria-label={t("Usuarios activos")}>
              {(s.users as UserAccount[]).filter((u) => u.active === 1).map((u) => (
                <li className="user-row" key={u.id}>
                  <div className="user-details">
                    <strong>{u.username}</strong>
                    <small>{u.role === "admin" ? t("Administrador") : t("Operador")}</small>
                  </div>
                  <div className="user-actions">
                    <button
                      aria-label={t("Editar a {user}", { user: u.username })}
                      disabled={busy}
                      onClick={() => {
                        E("");
                        setUserNotice("");
                        setEditingUser(u);
                      }}
                    >
                      {t("Editar")}
                    </button>
                    {u.id !== s.user.id && (
                      <button
                        className="user-delete"
                        aria-label={t("Eliminar a {user}", { user: u.username })}
                        disabled={busy}
                        onClick={() => {
                          if (!window.confirm(t("¿Eliminar al usuario {user}?", { user: u.username }))) return;
                          setUserNotice("");
                          act("users/delete", { id: u.id }, () => {
                            if (editingUser?.id === u.id) setEditingUser(null);
                          });
                        }}
                      >
                        {t("Eliminar")}
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
        {tab === "Configuración" && (
          <section className="preferences" aria-labelledby="preferences-heading">
            <h2 id="preferences-heading">{t("Preferencias")}</h2>
            <label>
              {t("Idioma")}
              <select value={locale} onChange={(e) => changeLocale(e.target.value)}>
                {Object.entries(locales).map(([value, name]) => (
                  <option key={value} value={value} lang={value}>{name}</option>
                ))}
              </select>
            </label>
            <label>
              {t("Tema")}
              <select value={dark ? "dark" : "light"} onChange={(e) => changeTheme(e.target.value === "dark")}>
                <option value="light">{t("Claro")}</option>
                <option value="dark">{t("Oscuro")}</option>
              </select>
            </label>
          </section>
        )}
        {tab === "Configuración" && admin && settings && (
          <>
            <form
              className="settings-card"
              aria-labelledby="general-settings-heading"
              onChange={() => clearSettingsFeedback("general")}
              onSubmit={(e) => {
                e.preventDefault();
                const { name, address, capacity, tolerance, daily, paper } = settings;
                saveSettings("general", { name, address, capacity, tolerance, daily: cents(daily), paper });
              }}
            >
              <h2 id="general-settings-heading">{t("Configuración general")}</h2>
              {[
                ["name", t("Nombre")],
                ["address", t("Dirección")],
                ["capacity", t("Capacidad")],
                ["tolerance", t("Tolerancia (min)")],
              ].map(([k, l]) => (
                <label key={k}>
                  {l}
                  <input
                    value={settings[k]}
                    type={["name", "address"].includes(k) ? "text" : "number"}
                    onChange={(e) =>
                      G({
                        ...settings,
                        [k]: ["name", "address"].includes(k)
                          ? e.target.value
                          : Number(e.target.value),
                      })
                    }
                  />
                </label>
              ))}
              <label>
                {t("Diaria (MXN)")}
                <input
                  type="number"
                  min="0.01"
                  step="0.01"
                  required
                  max={maxPesos}
                  value={settings.daily}
                  onChange={(e) => G({ ...settings, daily: e.target.value })}
                />
              </label>
              <label>
                {t("Ancho del papel del boleto")}
                <select
                  aria-describedby="ticket-paper-help"
                  value={settings.paper}
                  onChange={(e) =>
                    G({ ...settings, paper: Number(e.target.value) })
                  }
                >
                  <option value={58}>58 mm</option>
                  <option value={80}>80 mm</option>
                </select>
                <small id="ticket-paper-help">{t("Seleccione el ancho del papel de su impresora térmica.")}</small>
              </label>
              {settingsSaveControls("general")}
            </form>
            <form
              className="settings-card"
              aria-labelledby="rates-heading"
              onChange={() => clearSettingsFeedback("rates")}
              onSubmit={(e) => {
                e.preventDefault();
                const rates = settings.rates.map((rate: { minutes: number; price: string }) => ({
                  minutes: rate.minutes, cents: cents(rate.price),
                }));
                saveSettings("rates", { rates });
              }}
            >
              <h2 id="rates-heading">{t("Tarifas")}</h2>
              {settings.rates.map((r: any, i: number) => (
                <div className="line" key={i}>
                  <label>
                    {t("Minutos")}
                    <input
                      type="number"
                      min="1"
                      value={r.minutes}
                      onChange={(e) =>
                        G({
                          ...settings,
                          rates: settings.rates.map((x: any, j: number) =>
                            i === j
                              ? { ...x, minutes: Number(e.target.value) }
                              : x,
                          ),
                        })
                      }
                    />
                  </label>
                  <label>
                    {t("Precio MXN")}
                    <input
                      type="number"
                      step="0.01"
                      min="0.01"
                      max={maxPesos}
                      required
                      value={r.price}
                      onChange={(e) =>
                        G({
                          ...settings,
                          rates: settings.rates.map((x: any, j: number) =>
                            i === j
                              ? { ...x, price: e.target.value }
                              : x,
                          ),
                        })
                      }
                    />
                  </label>
                  <button
                    type="button"
                    className="rate-remove"
                    aria-label={t("Eliminar intervalo de {minutes} minutos", { minutes: String(r.minutes) })}
                    onClick={() => {
                      clearSettingsFeedback("rates");
                      G({
                        ...settings,
                        rates: settings.rates.filter(
                          (_: any, j: number) => i !== j,
                        ),
                      });
                    }}
                  >
                    <span aria-hidden="true">×</span>
                  </button>
                </div>
              ))}
              <button
                type="button"
                onClick={() => {
                  clearSettingsFeedback("rates");
                  G({
                    ...settings,
                    rates: [...settings.rates, { minutes: 120, price: "100" }],
                  });
                }}
              >
                {t("Agregar intervalo")}
              </button>
              {settingsSaveControls("rates")}
            </form>
            <form onSubmit={(e) => act("cash/password", fields(e))}>
              <label>
                {t("Nueva clave de caja")}
                <input name="password" type="password" minLength={8} required />
              </label>
              <button>{t("Cambiar clave")}</button>
            </form>
          </>
        )}
        {tab === "Auditoría" &&
          admin &&
          s.audit.map((a: any) => (
            <p key={a.id}>
              {date(a.at)} · {a.user_id} · {t(a.action)}
            </p>
          ))}
      </main>
      {ticket && (
        <div className="overlay">
          <div
            className="ticket"
            style={{ width: JSON.parse(ticket.vehicle.snapshot).paper + "mm" }}
          >
            {(() => {
              const v = ticket.vehicle,
                c = JSON.parse(v.snapshot);
              return (
                <>
                  <h2>{c.name}</h2>
                  <p>{c.address}</p>
                  <p>
                    {t("BOLETO DE ENTRADA")} {ticket.reprint ? t("· REIMPRESIÓN") : ""}
                  </p>
                  <h2>
                    {t("Folio")} {v.id} · {v.plate}
                  </h2>
                  <p>{date(v.entered)}</p>
                  {v.model && <p>{v.model}</p>}
                  {v.color && <p>{v.color}</p>}
                  <p>{t("Terminal")} {v.terminal}</p>
                  <p>{t("Modalidad")}: {t(v.mode === "daily" ? "Diaria" : "Por tiempo")}</p>
                  {v.mode === "daily" ? (
                    <p>{t("Diaria")}: {money(c.daily)}</p>
                  ) : (
                    <>
                      <h3>{t("Tarifa por tiempo")}</h3>
                      {[...c.rates]
                        .sort((a: any, b: any) => a.minutes - b.minutes)
                        .map((r: any) => (
                          <p key={r.minutes}>
                            {r.minutes} min — {money(r.cents)}
                          </p>
                        ))}
                      <p>{t("Tolerancia")}: {c.tolerance} min. {t("Sin límite máximo.")}</p>
                    </>
                  )}
                  <p>
                    {ticket.paid ? t("PAGADO") : t("PAGO PENDIENTE")}
                  </p>
                  <p>{t("Conserve su boleto. MXN.")}</p>
                </>
              );
            })()}
            <div className="no-print">
              <button onClick={() => window.print()}>{t("Imprimir")}</button>
              <button onClick={() => K(null)}>{t("Cerrar")}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
