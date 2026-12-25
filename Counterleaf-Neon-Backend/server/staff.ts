import { audit } from "./audit.ts";
import { Writable } from "node:stream";
import { scryptSync } from "node:crypto";
import { run, token, check, tx } from "./db.ts";
import { createInterface } from "node:readline/promises";
const login = process.argv[2]?.trim();
check(login && login.length <= 64, "Supply a username after npm run staff --");
async function password() {
  if (process.env.STAFF_PASSWORD) return process.env.STAFF_PASSWORD;
  const rl = createInterface({
    input: process.stdin,
    terminal: !!process.stdin.isTTY,
    output: new Writable({
      write(_data, _encoding, done) {
        done();
      },
    }),
  });
  process.stdout.write("New password (12+ characters, hidden): ");
  try {
    return await rl.question("");
  } finally {
    rl.close();
  }
}
const pass = await password();
check(pass.length >= 12 && pass.length <= 256, "Use 12 to 256 characters.");
const salt = token();
const hash = salt + ":" + scryptSync(pass, salt, 64).toString("hex");
tx(() => {
  run(
    "INSERT INTO staff(login,hash) VALUES (?,?) ON CONFLICT(login) DO UPDATE SET hash=excluded.hash",
    login,
    hash,
  );
  audit("local CLI", "account.password", "staff", login);
  run("DELETE FROM sessions WHERE login=?", login);
});
console.log("Staff password set. Previous sessions revoked.");
