import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
test(
  "production startup, safe health, import, tenant binding, restart and missing DATABASE_URL guard",
  { timeout: 30000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "counterleaf-prod-"));
    const env = {
      ...process.env,
      DATABASE_URL: "",
      PLATFORM_DATA: dir,
      NODE_ENV: "production",
      FRONTEND_ORIGIN: "https://thekriyeta.online",
      PLATFORM_ORIGIN: "https://admin.example.org",
      PORT: "0",
    };
    const cli = (...args: string[]) =>
      execFileSync(process.execPath, ["platform/cli.ts", ...args], {
        env,
        stdio: "pipe",
      });
    try {
      cli("migrate");
      const source = join(dir, "legacy.sqlite");
      const original = new DatabaseSync(source);
      for (let i = 1; i <= 13; i++)
        original.exec(
          readFileSync("server/" + String(i).padStart(3, "0") + ".sql", "utf8"),
        );
      original.exec(
        "UPDATE restaurant SET name='Legacy'; INSERT INTO staff(login,hash) VALUES('owner','disabled');INSERT INTO customers(email,created) VALUES('test@example.org',123)",
      );
      original.close();
      cli("import-local", "legacy", source, "Asia/Kolkata");
      cli("migrate");
      const check = new DatabaseSync(source, { readOnly: true });
      assert.equal(
        check.prepare("PRAGMA user_version").get()?.user_version,
        13,
      );
      check.close();
      const reg = new DatabaseSync(join(dir, "registry.sqlite"), {
        readOnly: true,
      });
      const id = String(reg.prepare("SELECT id FROM restaurants").get()?.id);
      reg.close();
      const migrated = new DatabaseSync(join(dir, id, "restaurant.sqlite"), {
        readOnly: true,
      });
      assert.equal(
        migrated.prepare("SELECT count(*) n FROM customers").get()?.n,
        1,
      );
      assert.equal(
        migrated.prepare("SELECT restaurantId FROM installation").get()
          ?.restaurantId,
        id,
      );
      migrated.close();
      for (let i = 0; i < 2; i++) {
        const child = spawn(process.execPath, ["platform/main.ts"], {
          env,
          windowsHide: true,
        });
        try {
          const result = await Promise.race([
            once(child.stdout, "data"),
            once(child, "exit"),
          ]);
          const port = String(result[0]).match(/port (\d+)/)?.[1];
          assert.ok(port);
          const base = "http://127.0.0.1:" + port;
          assert.deepEqual(await (await fetch(base + "/health")).json(), {
            ok: true,
          });
          assert.equal(
            (await fetch(base + "/platform/restaurants")).status,
            403,
          );
        } finally {
          if (child.exitCode === null) {
            const stopped = once(child, "exit");
            child.kill();
            await stopped;
          }
        }
      }
      assert.throws(
        () =>
          execFileSync(process.execPath, ["platform/cli.ts", "migrate"], {
            env: { ...env, RENDER: "true" },
            stdio: "pipe",
          }),
        /DATABASE_URL/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
