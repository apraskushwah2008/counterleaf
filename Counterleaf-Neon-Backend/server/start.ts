import { schedule } from "./orders.ts";
import { app } from "./app.ts";
import { startWifi } from "./wifi.ts";
import { cleanup } from "./guest.ts";
cleanup();
setInterval(cleanup, 60000).unref();
const host = process.env.HOST || "127.0.0.1",
  port = Number(process.env.PORT || 3000);
schedule();
app.listen(port, host, () => {
  console.log("Counterleaf listening on " + host + ":" + port);
  if (process.env.LAN_INTERFACE && process.env.QR_HOST) {
    if (host !== "127.0.0.1")
      throw Error("Use HOST=127.0.0.1 for guest Wi-Fi mode.");
    startWifi(app, port, process.env.LAN_INTERFACE, process.env.QR_HOST);
  }
});
