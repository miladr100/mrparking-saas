import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, appendFileSync } from "node:fs";
import { resolve, join } from "node:path";

if (existsSync(".env.local")) process.loadEnvFile(".env.local");
if (!["local", "hybrid"].includes(process.env.APP_MODE ?? "local")) {
  console.error("El respaldo SQLite solo está disponible en LOCAL y HYBRID.");
  process.exit(1);
}
const { DatabaseSync } = await import("node:sqlite");
const source = resolve(process.env.SQLITE_PATH || "./data/parking.sqlite");
const directory = resolve(process.env.BACKUP_DIR || "./backups");
const interval = Number(process.env.BACKUP_INTERVAL_MINUTES || 60);
const retention = Number(process.env.BACKUP_RETENTION_DAYS || 30);
if (!Number.isSafeInteger(interval) || interval < 1 || interval > 1440 ||
  !Number.isSafeInteger(retention) || retention < 1 || retention > 3650) {
  console.error("Intervalo o retención de respaldos inválidos.");
  process.exit(1);
}
mkdirSync(directory, { recursive: true });

function log(message) {
  const line = new Date().toISOString() + " " + message;
  console.log(line);
  appendFileSync(join(directory, "backup.log"), line + "\n");
}
function backup() {
  let database;
  try {
    database = new DatabaseSync(source, { readOnly: true });
    database.exec("PRAGMA busy_timeout=5000");
    const name = "parking-" + new Date().toISOString().replace(/[:.]/g, "-") + ".sqlite";
    database.prepare("VACUUM INTO ?").run(join(directory, name));
    for (const file of readdirSync(directory)) {
      if (/^parking-[\dTZ-]+\.sqlite$/.test(file) && Date.now() - statSync(join(directory, file)).mtimeMs > retention * 86400000)
        unlinkSync(join(directory, file));
    }
    log("Respaldo creado: " + name);
    return true;
  } catch (error) {
    log("Error al generar respaldo: " + (error.code ?? "SQLITE_ERROR"));
    return false;
  } finally {
    database?.close();
  }
}
if (process.argv.includes("--once")) process.exitCode = backup() ? 0 : 1;
else {
  backup();
  setInterval(backup, interval * 60_000);
}
