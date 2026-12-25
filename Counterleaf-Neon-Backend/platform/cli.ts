import { postgres } from "./env.ts";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import {
  registry,
  load,
  createRestaurant,
  passwordHash,
  event,
  active,
  accept,
} from "./registry.ts";
import { check } from "../server/db.ts";
async function password() {
  check(process.stdin.isTTY, "Use an interactive terminal.");
  const rl = createInterface({
    input: process.stdin,
    terminal: true,
    output: new Writable({
      write(_d, _e, done) {
        done();
      },
    }),
  });
  try {
    process.stdout.write("New password (12+ characters, hidden): ");
    return await rl.question("");
  } finally {
    rl.close();
    process.stdout.write("\n");
  }
}
const [, , command, username, file, zone] = process.argv;
load();
if (
  command === "migrate" &&
  postgres &&
  !registry.prepare("SELECT 1 FROM operators").get()
) {
  const login = process.env.BOOTSTRAP_LOGIN;
  const password = process.env.BOOTSTRAP_PASSWORD;
  if (login || password) {
    check(
      login && /^[\w.@+-]{1,64}$/.test(login),
      "Set a valid BOOTSTRAP_LOGIN.",
    );
    const hash = await passwordHash(password);
    registry.exec("BEGIN");
    try {
      registry.exec("LOCK TABLE operators IN EXCLUSIVE MODE");
      if (!registry.prepare("SELECT 1 FROM operators").get()) {
        registry.prepare("INSERT INTO operators VALUES(?,?)").run(login, hash);
        event(login, "operator.create");
        console.log(
          "First operator created. Remove both BOOTSTRAP variables after login.",
        );
      }
      registry.exec("COMMIT");
    } catch (e) {
      registry.exec("ROLLBACK");
      throw e;
    }
  }
}
if (command === "bootstrap") {
  check(
    username && /^[\w.@+-]{1,64}$/.test(username),
    "Supply an operator username.",
  );
  const hash = await passwordHash(await password());
  registry.prepare("INSERT INTO operators VALUES(?,?)").run(username, hash);
  event(username, "operator.create");
} else if (command === "onboard") {
  const login = file;
  check(username && login, "Supply restaurant slug and first owner login.");
  await accept(active(username), login, await password());
} else if (command === "import-local") {
  check(
    username && file && zone,
    "Supply slug, source database and original timezone.",
  );
  const source = new DatabaseSync(resolve(file), { readOnly: true });
  const row = source
    .prepare("SELECT name,contact FROM restaurant WHERE id=1")
    .get();
  source.close();
  check(row, "No restaurant found.");
  createRestaurant("local CLI", { ...row, slug: username, zone }, file);
} else check(command === "migrate", "Invalid operation.");
console.log("Completed", command);
