import type { Repositories, Repository } from "./database/types";
import { appendEvent, saveMeta } from "./hybrid/local-state";
import { canonical, eventTypes, generalFields, operationalEntities, project, type Change } from "./hybrid/protocol";
import type { Input } from "./operations";

type Row = { id: number; uuid?: string } & Input;

export async function recordChanges<T>(
  repos: Repositories,
  installation: string,
  path: string,
  work: (tracking: Repositories) => Promise<T>,
  tariff = false,
  timestamp = Date.now(),
) {
  const changes: Change[] = [];
  const tracking = { ...repos };
  for (const table of operationalEntities) {
    const base = repos[table] as unknown as Repository<Row>;
    const capture: Repository<Row> = {
      ...base,
      async insert(values) {
        const row = await base.insert(values);
        changes.push(project(table, row));
        return row;
      },
      async update(filter, values) {
        const rows = await base.list(filter);
        const count = await base.update(filter, values);
        for (const row of rows) {
          const next = project(table, { ...row, ...values });
          if (table === "settings") {
            const previous = project(table, row).row.config as Input, config = next.row.config as Input;
            for (const key of generalFields)
              if (canonical(previous[key]) !== canonical(config[key]))
                await saveMeta(repos, "clock:" + installation + ":" + key, timestamp);
          }
          changes.push(next);
        }
        return count;
      },
    };
    Object.assign(tracking, { [table]: capture });
  }
  const result = await work(tracking);
  const type = tariff ? "TARIFF_PUBLISHED" : eventTypes[path];
  if (type && changes.length) await appendEvent(repos, installation, type, changes);
  return result;
}
