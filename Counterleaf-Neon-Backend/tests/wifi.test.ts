import test from "node:test";
import assert from "node:assert/strict";
import { type NetworkInterfaceInfoIPv4 } from "node:os";
process.env.DB_PATH = ":memory:";
const { detect, menuBase, guestRoute, qrLink, isWifiTest } =
  await import("../server/wifi.ts");
const nic = (address: string) =>
  ({
    address,
    family: "IPv4",
    internal: false,
    netmask: "255.255.255.0",
    cidr: address + "/24",
    mac: "00:00:00:00:00:00",
  }) as NetworkInterfaceInfoIPv4;
const token = "a".repeat(64);
test("only guest root reads show the Wi-Fi check and never route to staff", () => {
  assert.ok(isWifiTest("GET", "/"));
  assert.ok(isWifiTest("HEAD", "/?check"));
  assert.equal(isWifiTest("POST", "/"), false);
  assert.equal(isWifiTest("GET", "/staff"), false);
  assert.equal(guestRoute("/"), false);
});
test("Wi-Fi selection excludes virtual and public addresses and follows DHCP without changing the printed link", () => {
  const link = (ip: string, temp = false) => {
    const adapter = detect("Wi-Fi", {
      Virtual: [nic("172.18.0.4")],
      "Wi-Fi": [nic(ip)],
    });
    assert.equal(adapter?.address, ip);
    return qrLink(
      menuBase(
        "",
        {
          stableUrl: "http://restaurant.local:3000",
          ipUrl: "http://" + adapter!.address + ":3000",
          available: true,
        },
        temp,
      ),
      token,
    );
  };
  assert.equal(link("192.168.1.35"), link("192.168.1.97"));
  assert.notEqual(link("192.168.1.35", true), link("192.168.1.97", true));
  assert.equal(detect("Wi-Fi", { "Wi-Fi": [nic("203.0.113.10")] }), undefined);
  assert.equal(
    menuBase("https://example.com", undefined),
    "https://example.com",
  );
  assert.equal(menuBase("", undefined), "");
});
test("Wi-Fi guest listener only permits menu, order, bill and asset paths", () => {
  assert.ok(guestRoute("/food/" + token + ".webp"));
  assert.equal(guestRoute("/food/unknown.webp"), false);
  assert.equal(guestRoute("/food/" + token + ".svg"), false);
  for (const path of [
    "/pickup-worker.js",
    "/pickup-192.png",
    "/pickup-512.png",
    "/api/push",
    "/pickup/42",
    "/t/" + token + "/manifest.webmanifest",
  ])
    assert.ok(guestRoute(path));
  assert.equal(guestRoute("/pickup/staff"), false);
  assert.equal(guestRoute("/api/push/staff"), false);
  for (const path of [
    "/t/",
    "/o/",
    "/api/menu/",
    "/api/visit/",
    "/api/order/",
    "/api/watch/menu/",
    "/api/watch/order/",
    "/api/bill/",
  ])
    assert.ok(guestRoute(path + token));
  for (const path of [
    "/",
    "/api/login",
    "/staff",
    "/api/watch/staff",
    "/api/staff/catalog",
    "/api/staff/pay",
    "/api/staff/bill/1",
    "/assets/../staff",
  ])
    assert.equal(guestRoute(path), false);
});
