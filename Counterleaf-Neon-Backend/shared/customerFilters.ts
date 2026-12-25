import type { Directory } from "../server/customers.ts";
export function segments({ rows, month }: Directory) {
  const groups = [
    ["All", rows],
    ["New this month", rows.filter((r) => r.first?.startsWith(month))],
    ["Returning", rows.filter((r) => r.visits >= 2)],
    ["Frequent", rows.filter((r) => r.recent >= 5)],
    ["Eligible today", rows.filter((r) => r.eligible)],
  ] as const;
  return groups;
}
export function matching(data: Directory, filter: number, query: string) {
  const groups = segments(data);
  const matches = groups[filter][1].filter((r) =>
    r.email.includes(query.trim().toLowerCase()),
  );
  return matches;
}
