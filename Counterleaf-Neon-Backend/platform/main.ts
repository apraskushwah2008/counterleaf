import { port, production } from "./env.ts";
import { load, startJobs } from "./registry.ts";
import { gateway } from "./http.ts";
load();
startJobs();
const listener = gateway.listen(
  port,
  production ? "0.0.0.0" : "127.0.0.1",
  () => {
    const address = listener.address();
    if (address && typeof address !== "string")
      console.log("Counterleaf API listening on port", address.port);
  },
);
