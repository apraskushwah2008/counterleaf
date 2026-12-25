import type { Response, RequestHandler } from "express";
import { session, identity, staff } from "./auth.ts";
import { Router } from "express";
import { all, one, check } from "./db.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { tenant, scope, type Tenant } from "./db.ts";
type Clients = Map<
  Response,
  {
    tableKey?: string;
    owner?: boolean;
    topic: string;
    session?: string;
    guest?: string;
  }
>;
const groups = new Map<string, { context?: Tenant; clients: Clients }>();
function current() {
  const context = tenant(),
    id = context?.id || "standalone";
  if (!groups.has(id)) groups.set(id, { context, clients: new Map() });
  return groups.get(id)!.clients;
}
function send(res: Response, comment = false) {
  const client = current().get(res);
  if (!client) return;
  if (
    (client.tableKey &&
      !one(
        "SELECT t.id FROM tables t JOIN floors f ON t.floor=f.id WHERE t.token=? AND t.active AND f.active",
        client.tableKey,
      )) ||
    (client.session && !identity(client.session)) ||
    (client.guest &&
      !one(
        "SELECT 1 FROM guest_sessions WHERE digest=? AND expires>?",
        client.guest,
        Date.now(),
      ))
  ) {
    current().delete(res);
    res.write("data: refresh\n\n");
    res.end();
    return;
  }
  if (!res.write(comment ? ": online\n\n" : "data: refresh\n\n")) {
    current().delete(res);
    res.end();
  }
}
export function resetStreams() {
  for (const res of current().keys()) {
    res.write("data: refresh\n\n");
    res.end();
  }
  current().clear();
}
export function notifyProgress(member: string) {
  const visits = new Set(
    all<{ visit: string }>(
      "SELECT visit FROM loyalty_sessions WHERE member=?",
      member,
    ).map((v) => v.visit),
  );
  for (const [res, c] of current())
    if (c.guest && c.topic.startsWith("menu/") && visits.has(c.guest))
      send(res);
}
export function notify(topic: string) {
  const owner = topic.startsWith("order/")
    ? one<{ guest: string; seat: number }>(
        "SELECT guest,seat FROM orders WHERE id=?",
        Number(topic.slice(6)),
      )
    : null;
  for (const [res, c] of current())
    if (
      c.topic === topic ||
      (topic === "review" && c.owner) ||
      (topic === "menu" && c.topic.startsWith("menu/")) ||
      (owner && c.topic === "menu/" + owner.seat && c.guest === owner.guest)
    )
      send(res);
}
setInterval(() => {
  for (const { context, clients } of groups.values()) {
    const pulse = () => {
      for (const res of clients.keys()) send(res, true);
    };
    if (context) {
      if (context.enabled) scope.run(context, pulse);
    } else pulse();
  }
}, 15000).unref();
export const live = Router();
const open: RequestHandler = (req, res) => {
  const key = String(req.params.key);
  let topic = "staff";
  if (!res.locals.login) {
    const isOrder = req.path.startsWith("/watch/order/");
    if (isOrder) {
      const sale = one<{ id: number }>(
        "SELECT id FROM orders WHERE token=?",
        key,
      );
      check(sale, "Order unavailable.", 404);
      topic = "order/" + sale.id;
    } else {
      const table = one<{ id: number }>(
        "SELECT t.id FROM tables t JOIN floors f ON t.floor=f.id WHERE t.token=? AND t.active AND f.active",
        key,
      );
      check(table, "Table unavailable.", 404);
      topic = "menu/" + table.id;
    }
  }
  res.set({
    "Content-Type": "text/event-stream",
    "X-Accel-Buffering": "no",
    "Cache-Control": "no-cache, no-transform",
  });
  res.write("retry: 2000\n\n");
  const clients = current();
  clients.set(res, {
    topic,
    owner: res.locals.role === "owner",
    tableKey:
      res.locals.visit?.seatToken ??
      (topic.startsWith("menu/") ? key : undefined),
    session: topic === "staff" ? session(req) : undefined,
    guest: res.locals.visit?.digest,
  });
  res.on("close", () => clients.delete(res));
};
live.get("/watch/staff", staff, open);
live.get(["/watch/menu/:key", "/watch/order/:key"], open);
export const changes = Router();
changes.use((req, res, next) => {
  const path = req.path;
  if (req.method === "POST")
    res.on(
      "finish",
      AsyncLocalStorage.bind(() => {
        if (tenant()?.enabled === false) return;
        if (res.statusCode >= 300) return;
        if (path.startsWith("/staff/")) {
          notify("staff");
          if (
            /^\/staff\/(floors|tables|rotate|pause|categories|dishes|invoice|settings|stock)$/.test(
              path,
            )
          )
            notify(
              ["/staff/pause", "/staff/rotate", "/staff/tables"].includes(
                path,
              ) && req.body.id
                ? "menu/" + req.body.id
                : "menu",
            );
          if (
            ["/staff/rotate", "/staff/tables", "/staff/floors"].includes(path)
          ) {
            for (const [response, client] of current())
              if (client.topic.startsWith("order/")) send(response, true);
          }
          if (
            [
              "/staff/status",
              "/staff/pay",
              "/staff/cancel",
              "/staff/correct",
            ].includes(path)
          )
            notify("order/" + req.body.id);
        } else if (
          ["/menu/", "/visit/", "/loyalty/"].some((prefix) =>
            path.startsWith(prefix),
          )
        )
          notify("review");
        else if (path.startsWith("/order/")) {
          const o = one<{ id: number }>(
            "SELECT id FROM orders WHERE token=?",
            path.split("/")[2],
          );
          if (o) notify("order/" + o.id);
        }
      }),
    );
  next();
});
