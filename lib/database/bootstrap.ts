import { hash } from "../security";
import type { Configuration, Repositories, Store } from "./types";

export function defaultConfiguration(): Configuration {
  return {
    capacity: 50,
    rates: [
      { minutes: 15, cents: 5000 },
      { minutes: 30, cents: 10000 },
      { minutes: 60, cents: 18000 },
    ],
    daily: 80000,
    tariffVersion: 1,
    tolerance: 5,
    name: "Estacionamiento",
    address: "",
    paper: 80,
    hours: Array.from({ length: 7 }, () => ({ open: "07:00", close: "22:00" })),
    holidays: {},
  };
}

export function publicConfiguration(value: Configuration): Configuration {
  const { name, address, capacity, daily, tolerance, paper, rates, hours, holidays, tariffVersion } = value;
  return { name, address, capacity, daily, tolerance, paper, rates, hours, holidays, tariffVersion: tariffVersion ?? 1 };
}

export async function configuration(repos: Pick<Repositories, "settings">): Promise<Configuration> {
  const settings = await repos.settings.one({ id: 1 });
  if (!settings) throw Error("Configuración no inicializada");
  return publicConfiguration(JSON.parse(settings.config));
}

export async function bootstrap(store: Store) {
  if (await store.read(async (repos) => !!await repos.settings.one({ id: 1 }) && !!await repos.users.one())) return;
  await store.transaction(async (repos) => {
    const existingUser = await repos.users.one();
    const settings = await repos.settings.one({ id: 1 });
    if (!existingUser) {
      const username = (process.env.ADMIN_USERNAME ?? "admin").trim();
      const password = process.env.ADMIN_PASSWORD;
      if (!username || username.length > 80 || !password || password.length < 10 || password.length > 256)
        throw Error("Configure ADMIN_USERNAME y ADMIN_PASSWORD (10–256 caracteres)");
      await repos.users.insert({ username, password: hash(password), role: "admin", active: 1 });
    }
    if (!settings) {
      const password = process.env.CASH_PASSWORD;
      if (!password || password.length < 8 || password.length > 256)
        throw Error("Configure CASH_PASSWORD (8–256 caracteres)");
      await repos.settings.insert({ id: 1, config: JSON.stringify(defaultConfiguration()), cash_hash: hash(password) });
    }
  });
}
