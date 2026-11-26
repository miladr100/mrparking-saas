import type { Rate } from "../tariffs";

export type Role = "admin" | "operator";
export interface Configuration {
  name: string;
  address: string;
  capacity: number;
  daily: number;
  tolerance: number;
  paper: number;
  rates: Rate[];
  tariffVersion?: number;
  hours: { open: string; close: string }[];
  holidays: Record<string, { open: string; close: string } | null>;
}
export interface Identity { id: number; uuid: string }
export interface User extends Identity { username: string; password: string; role: Role; active: number }
export interface Session { token: string; user_id: number; expires: number }
export interface Attempt { key: string; count: number; until: number }
export interface Settings { id: number; config: string; cash_hash: string }
export interface Cash extends Identity {
  day: string; opened: number; closed: number | null; opening: number; counted: number | null;
  note: string | null; opened_by: number; closed_by: number | null;
}
export interface Vehicle extends Identity {
  plate: string; model: string; color: string; notes: string; mode: "time" | "daily";
  snapshot: string; entered: number; exited: number | null; status: "ACTIVE" | "COMPLETED" | "CANCELLED";
  entry_user: number; exit_user: number | null; terminal: string; total: number | null;
}
export interface Payment extends Identity {
  vehicle_id: number; cash_id: number; method: "cash" | "card"; amount: number;
  received: number; change: number; at: number; user_id: number; reversed: number;
}
export interface Movement extends Identity { cash_id: number; amount: number; note: string; at: number; user_id: number }
export interface Audit extends Identity { at: number; user_id: number; action: string; detail: string }
export interface SyncMeta { key: string; value: string }
export interface RequestRecord { key: string; fingerprint: string; response: string }
export interface Outbox extends Identity {
  at: number; payload: string; sent: number; type: string; installation: string; record: string;
  version: number; attempts: number; last_attempt: number | null; confirmed: number | null; error: string | null;
}
export interface Tables {
  users: User; auth: Session; attempts: Attempt; settings: Settings; cash: Cash;
  vehicles: Vehicle; payments: Payment; movements: Movement; audit: Audit;
  requests: RequestRecord; outbox: Outbox; sync_meta: SyncMeta;
}
export const identityTables = ["users", "cash", "vehicles", "payments", "movements", "audit", "outbox"] as const;
export type Table = keyof Tables;
export type Filter<T> = { [K in keyof T]?: T[K] | { ne?: T[K]; gt?: T[K]; gte?: T[K]; lt?: T[K] } };
export interface Repository<T> {
  one(filter?: Filter<T>): Promise<T | null>;
  list(filter?: Filter<T>, options?: { order?: keyof T; descending?: boolean; limit?: number }): Promise<T[]>;
  count(filter?: Filter<T>): Promise<number>;
  insert(values: Partial<T>): Promise<T>;
  update(filter: Filter<T>, values: Partial<T>): Promise<number>;
  remove(filter: Filter<T>): Promise<number>;
}
export type UserRepository = Repository<User>;
export type AuthRepository = Repository<Session>;
export type ParkingRepository = Repository<Vehicle>;
export type PaymentRepository = Repository<Payment>;
export type TariffRepository = Pick<SettingsRepository, "one" | "update">;
export type CashRepository = Repository<Cash>;
export type SettingsRepository = Repository<Settings>;
export type AuditRepository = Repository<Audit>;
export type SyncRepository = Repository<Outbox>;
export type ReportRepository = Pick<CashRepository, "list">;
export interface Repositories {
  users: UserRepository;
  auth: AuthRepository;
  vehicles: ParkingRepository;
  payments: PaymentRepository;
  cash: CashRepository;
  settings: SettingsRepository;
  audit: AuditRepository;
  outbox: SyncRepository;
  attempts: Repository<Attempt>;
  movements: Repository<Movement>;
  requests: Repository<RequestRecord>;
  sync_meta: Repository<SyncMeta>;
}
export function repositories(make: <K extends Table>(table: K) => Repository<Tables[K]>): Repositories {
  return {
    users: make("users"), auth: make("auth"), attempts: make("attempts"), settings: make("settings"),
    cash: make("cash"), vehicles: make("vehicles"), payments: make("payments"),
    movements: make("movements"), audit: make("audit"), requests: make("requests"), outbox: make("outbox"), sync_meta: make("sync_meta"),
  };
}

export interface Store {
  close?(): void;
  read<T>(work: (repos: Repositories) => Promise<T>): Promise<T>;
  transaction<T>(work: (repos: Repositories) => Promise<T>): Promise<T>;
}
