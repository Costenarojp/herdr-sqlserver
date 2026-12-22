// Runs runner.ps1 against a real server, in tempdb only. Skipped unless SQLSERVER_TEST_ENV
// is the path of a .env with DB_HOST, DB_USERNAME and DB_PASSWORD.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv, resolveConnection } from "../mods/sqlserver/config.js";
import { splitBatches } from "../mods/sqlserver/sql.js";

const envPath = process.env.SQLSERVER_TEST_ENV;
const live = { skip: envPath ? false : "set SQLSERVER_TEST_ENV" };
const runner = fileURLToPath(new URL("../mods/sqlserver/runner.ps1", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "herdr-sqlserver-"));
const table = `tempdb.dbo.herdr_test_${process.pid}`;
let n = 0;

async function run(sql, { mode = "rollback", cancelAfter, ...extra } = {}) {
  const connection = resolveConnection({ database: "tempdb" }, parseEnv(readFileSync(envPath, "utf8")), ".env");
  const path = join(dir, `${++n}.json`);
  writeFileSync(path, JSON.stringify({ ...connection, envPath, mode, timeout: 20, maxRows: 100, batches: splitBatches(sql), ...extra }));
  const child = spawn("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", runner, path]);
  if (cancelAfter) setTimeout(() => writeFileSync(`${path}.cancel`, ""), cancelAfter);
  let out = "", err = "";
  child.stdout.setEncoding("utf8").on("data", (d) => { out += d; });
  child.stderr.setEncoding("utf8").on("data", (d) => { err += d; });
  await new Promise((done) => child.on("close", done));
  assert.ok(!existsSync(path) && !existsSync(`${path}.cancel`), "request files are deleted");
  try { return JSON.parse(out); } catch { assert.fail(`not JSON: ${out.slice(0, 500)}\n${err}`); }
}
const errors = (r) => r.messages.filter((m) => m.kind === "error");
const exists = async () => (await run(`SELECT OBJECT_ID('${table}')`)).results[0].rows[0][0] !== null;

// Each run is its own process and connection, and only one test uses the table.
describe("runner", { concurrency: 4 }, () => {

test("values, types and several results", live, async () => {
  const r = await run("SELECT 1 a, CAST(NULL AS int) b, N'açúcar \"x\"\n→' c, CAST('2026-01-02' AS date) d, CAST(1.50 AS decimal(9,2)) e, CAST(1 AS bit) f, 0x0AFF g, CAST('2026-01-02T03:04:05.120' AS datetime2(3)) h\nSELECT 2 WHERE 1 = 0");
  assert.equal(r.fatal, null);
  assert.equal(r.results.length, 2);
  assert.deepEqual(r.results[0].rows[0], ["1", null, 'açúcar "x"\n→', "2026-01-02", "1.50", "1", "0x0AFF", "2026-01-02 03:04:05.12"]);
  assert.equal(r.results[1].count, 0);
  assert.equal(r.ended, "rolled back");
});

test("errors keep earlier results and point at the editor's line", live, async () => {
  const r = await run("PRINT 'hi'\nSELECT 1\nGO\n\nSELECT 1/0\nGO\nSELECT 3");
  assert.equal(r.messages[0].text, "hi");
  assert.deepEqual(errors(r).map((m) => [m.number, m.line]), [[8134, 5]]);
  assert.ok(r.results.every((x) => x.rows[0]?.[0] !== "3"), "stops at the failed batch");
  const syntax = await run("SELECT 1\nSELEC 2");
  assert.equal(errors(syntax)[0].line, 2);
});

test("at most maxRows are kept, all are counted", live, async () => {
  const r = await run("SELECT TOP (5000) a.object_id FROM sys.all_objects a CROSS JOIN sys.all_objects b", { maxRows: 10 });
  assert.deepEqual([r.results[0].rows.length, r.results[0].count, r.results[0].more], [10, 5000, false]);
});

test("rollback undoes, commit keeps, a failed commit undoes", live, async () => {
  try {
    assert.equal((await run(`CREATE TABLE ${table} (id int)\nGO\nINSERT ${table} VALUES (1)`)).ended, "rolled back");
    assert.equal(await exists(), false);
    assert.equal((await run(`CREATE TABLE ${table} (id int)\nSELECT 1/0`, { mode: "commit" })).ended, "rolled back");
    assert.equal(await exists(), false);
    assert.equal((await run(`CREATE TABLE ${table} (id int)`, { mode: "commit" })).ended, "committed");
    assert.equal(await exists(), true);
  } finally {
    await run(`DROP TABLE IF EXISTS ${table}`, { mode: "commit" });
  }
  assert.equal(await exists(), false);
});

test("a batch that ends the transaction is noticed", live, async () => {
  assert.equal((await run("COMMIT")).escaped, true);
  assert.equal((await run("ROLLBACK\nBEGIN TRAN")).escaped, true);
  assert.equal((await run("SELECT 1")).escaped, false);
});

test("cancel and timeout", live, async () => {
  const c = await run("WAITFOR DELAY '00:00:15'", { cancelAfter: 1500 });
  assert.equal(c.cancelled, true);
  assert.ok(c.ms < 8000, `${c.ms} ms`);
  const t = await run("WAITFOR DELAY '00:00:15'", { timeout: 1 });
  assert.equal(errors(t).length > 0, true);
  assert.equal(t.cancelled, false);
});

test("a missing password variable is a readable error, without connecting", live, async () => {
  const r = await run("SELECT 1", { passwordKey: "NO_SUCH_KEY" });
  assert.match(r.fatal, /NO_SUCH_KEY is not in/);
});

});
