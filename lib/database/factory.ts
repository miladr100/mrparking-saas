import { environment } from "../environment";
import type { Store } from "./types";
import { bootstrap } from "./bootstrap";

let initialization: Promise<Store> | undefined;
export function storage(): Promise<Store> {
  initialization ??= initialize().catch((error) => {
    initialization = undefined;
    throw error;
  });
  return initialization;
}
async function initialize() {
  const { mode, role } = environment();
  const store = mode === "cloud"
    ? await (await import("./mongo")).mongoStore(role)
    : (await import("./sqlite")).sqliteStore();
  await bootstrap(store);
  return store;
}
