import { run, dayOf } from "./db.ts";
// Callers explicitly select summary fields. Never pass request bodies or database rows containing credentials.
export function audit(
  actor: string,
  action: string,
  entity: string,
  target: number | string,
  previous?: unknown,
  result?: unknown,
  reason = "",
) {
  const now = Date.now();
  run(
    "INSERT INTO audit(at,day,actor,action,entity,target,reason,previous,result) VALUES(?,?,?,?,?,?,?,?,?)",
    now,
    dayOf(now),
    actor,
    action,
    entity,
    String(target),
    reason,
    JSON.stringify(previous ?? null),
    JSON.stringify(result ?? null),
  );
}
