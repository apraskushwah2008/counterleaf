import { networkInterfaces } from "node:os";
import { BlockList, isIPv4, Socket } from "node:net";
import { createServer, type RequestListener } from "node:http";
import mdns from "multicast-dns";
import { notify } from "./live.ts";
import type { Wifi } from "../shared/domain.ts";

const local = new BlockList();
local.addSubnet("10.0.0.0", 8);
local.addSubnet("172.16.0.0", 12);
local.addSubnet("192.168.0.0", 16);

export function detect(adapter: string, interfaces = networkInterfaces()) {
  return interfaces[adapter]?.find(
    (i) => i.family === "IPv4" && !i.internal && local.check(i.address),
  );
}

export function guestRoute(url: string) {
  const path = url.split("?")[0];
  if (/^\/food\/[a-f0-9]{64}\.webp$/.test(path)) return true;
  if (
    [
      "/chef.svg",
      "/pickup-worker.js",
      "/pickup-192.png",
      "/pickup-512.png",
      "/api/push",
    ].includes(path)
  )
    return true;
  if (/^\/(?:pickup\/\d+|t\/[a-f0-9]{64}\/manifest\.webmanifest)$/.test(path))
    return true;
  return /^(?:\/(?:t|o|api\/(?:visit|loyalty|menu|order|bill|watch\/(?:menu|order)))\/[a-f0-9]{64}|\/assets\/[a-zA-Z0-9_.-]+|\/sound\.mp3)$/.test(
    path,
  );
}

// The guest listener never forwards its root to the staff sign-in page.
export function isWifiTest(method: string, url: string) {
  return (method === "GET" || method === "HEAD") && url.split("?")[0] === "/";
}
const testPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Wi-Fi connected</title>
<style>body{background:#fffaf0;color:#33221c;font:18px/1.5 system-ui;margin:10vh auto;padding:24px;max-width:440px}h1{color:#365e41;font: bold 38px Georgia}</style></head>
<body><h1>Wi-Fi connected</h1><p>This device can reach the restaurant.</p>
<p>Scan the QR code for your table to open the menu.</p></body></html>`;

export function menuBase(
  custom: string,
  wifi: Wifi | undefined,
  temporary = false,
) {
  if (temporary) return wifi?.ipUrl || "";
  return custom || (wifi?.available ? wifi.stableUrl : "");
}
export function qrLink(origin: string, token: string) {
  return origin + "/t/" + token;
}

let state: Wifi | undefined;
let poll = () => {};
export function wifiStatus() {
  poll();
  return state;
}
function update(next: Wifi) {
  if (JSON.stringify(state) === JSON.stringify(next)) return;
  state = next;
  notify("staff");
}

export function startWifi(
  app: RequestListener,
  port: number,
  adapter: string,
  hostname: string,
) {
  if (!/^[a-z0-9][a-z0-9-]{1,60}[a-z0-9]\.local$/.test(hostname))
    throw Error("Use a fixed, unique QR_HOST ending in .local");
  const stableUrl = "http://" + hostname + ":" + port;
  const offline = { stableUrl, ipUrl: "", available: false };
  let previous = "",
    stop = () => {};
  const check = () => {
    const nic = detect(adapter);
    const key = nic?.cidr || nic?.address || "offline";
    if (previous === key) return;
    previous = key;
    stop();
    stop = () => {};
    update(offline);
    if (!nic) return;
    const { address, netmask } = nic;
    const ipUrl = "http://" + address + ":" + port;
    const nearby = (ip: string) =>
      isIPv4(ip) &&
      local.check(ip) &&
      ip.split(".").every((octet, i) => {
        const mask = Number(netmask.split(".")[i]);
        return (
          (Number(octet) & mask) === (Number(address.split(".")[i]) & mask)
        );
      });
    let lastSignal = 0;
    function signal(result: string) {
      const now = Date.now();
      if (!state || now - lastSignal < 1000) return;
      lastSignal = now;
      console.log(new Date(now).toISOString(), "Guest connection:", result);
      update({ ...state, lastCheck: { time: now, result } });
    }
    const http = createServer((req, res) => {
      const remote = req.socket.remoteAddress || "";
      if (!nearby(remote)) {
        signal("Device outside the Wi-Fi subnet");
        res.writeHead(404).end();
        return;
      }
      const url = req.url || "";
      if (isWifiTest(req.method || "", url)) {
        if (remote !== address) signal("Wi-Fi test reached this PC");
        res
          .writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "Content-Security-Policy":
              "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
          })
          .end(testPage);
        return;
      }
      if (!guestRoute(url)) {
        res.writeHead(404).end();
        return;
      }
      if (remote !== address && url.startsWith("/t/"))
        signal("Table link reached this PC");
      app(req, res);
    });
    http.on("clientError", (error, socket) => {
      const bytes = (error as Error & { rawPacket?: Buffer }).rawPacket;
      if (
        socket instanceof Socket &&
        socket.remoteAddress !== address &&
        nearby(socket.remoteAddress || "") &&
        bytes?.[0] === 22 &&
        bytes[1] === 3
      )
        signal("Browser requested HTTPS on the HTTP port");
      socket.destroy();
    });
    let dns: ReturnType<typeof mdns> | undefined;
    let active = true;
    stop = () => {
      active = false;
      http.close();
      http.closeAllConnections();
      dns?.destroy();
    };
    http.on("error", (e) => {
      if (active) {
        console.error("Wi-Fi listener unavailable", e.message);
        previous = "";
        update(offline);
      }
    });
    http.listen(port, address, () => {
      if (!active) return;
      console.log("Guest Wi-Fi", ipUrl, stableUrl);
      update({ ...offline, ipUrl });
      dns = mdns({ interface: address, bind: "0.0.0.0" });
      const record = {
        name: hostname,
        type: "A" as const,
        ttl: 15,
        flush: true,
        data: address,
      };
      dns.on("error", (e) => {
        if (active) {
          console.error("Local name unavailable", e.message);
          previous = "";
          update({ ...offline, ipUrl });
        }
      });
      dns.on("networkInterface", () => {
        if (!active) return;
        update({ stableUrl, ipUrl, available: true });
        dns?.respond([record]);
      });
      dns.on("query", (packet, peer) => {
        if (
          !active ||
          !nearby(peer.address) ||
          !packet.questions.some(
            (q) =>
              q.name.toLowerCase() === hostname &&
              ["A", "ANY"].includes(q.type),
          )
        )
          return;
        if (peer.port !== 5353)
          dns?.respond(
            { id: packet.id, questions: packet.questions, answers: [record] },
            peer,
          );
        else dns?.respond([record]);
      });
    });
  };
  poll = check;
  check();
  const timer = setInterval(check, 5000);
  return () => {
    clearInterval(timer);
    stop();
    state = undefined;
    poll = () => {};
  };
}
