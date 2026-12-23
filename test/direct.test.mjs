import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowReads, plan, projectOf, readsAllowed } from "../bin/direct.js";

function project(env) {
  const folder = mkdtempSync(join(tmpdir(), "sqlserver-direct-"));
  writeFileSync(join(folder, ".env"), env);
  mkdirSync(join(folder, "app", "deep"), { recursive: true });
  return folder;
}
const DEV = "APP_ENV=local\nDB_CONNECTION=sqlsrv\nDB_HOST=db\nDB_DATABASE=shop\nDB_USERNAME=u\nDB_PASSWORD=never-shown\n";

test("off until the person turns it on", () => {
  const box = mkdtempSync(join(tmpdir(), "sqlserver-direct-"));
  assert.equal(readsAllowed(box), false);
  allowReads(box, true);
  assert.equal(readsAllowed(box), true);
  allowReads(box, false);
  assert.equal(readsAllowed(box), false);
  rmSync(box, { recursive: true });
});

test("a read on a development database runs; the password is never part of it", async () => {
  const folder = project(DEV);
  const { run } = await plan({ sql: "SELECT 1\nGO\nSELECT 2", folder: join(folder, "app", "deep") });
  assert.equal(run.project, folder);
  assert.equal(projectOf(join(folder, "app")), folder);
  assert.equal(run.batches.length, 2);
  assert.doesNotMatch(JSON.stringify(run), /never-shown/);
  rmSync(folder, { recursive: true });
});

test("everything else goes to the person", async () => {
  const folder = project(DEV);
  const writes = ["UPDATE t SET a = 1", "DELETE t", "EXEC dbo.p", "dbo.p", "SELECT * INTO t2 FROM t", "COMMIT; DELETE t", "BACKUP DATABASE x TO DISK = 'y'", "EXEC('DROP TABLE t')",
    "EXEC sp_executesql N'DELETE t'", "EXEC xp_cmdshell 'dir'", "SELECT * FROM OPENQUERY(x, 'y')", "SELECT 1; /* */ TRUNCATE TABLE t", "SELECT 1\nGO\nDROP TABLE t", "SELECT NEXT VALUE FOR s"];
  for (const sql of [...writes, "SELECT {{a}}", "-- nothing"]) assert.ok((await plan({ sql, folder })).ask, sql);
  for (const env of [DEV.replace("local", "production"), DEV.replace("APP_ENV=local\n", ""), DEV.replace("=db", "=sql-prod"), DEV.replace("sqlsrv", "mysql")]) {
    const other = project(env);
    assert.ok((await plan({ sql: "SELECT 1", folder: other })).ask, env);
    rmSync(other, { recursive: true });
  }
  rmSync(folder, { recursive: true });
});
