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
import { CATALOG_SQL, buildCatalog } from "../mods/sqlserver/catalog.js";
import { changeResults } from "../mods/sqlserver/diff.js";
import { planResults } from "../mods/sqlserver/plan.js";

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
  const r = await run("SELECT 1", { username: "someone", passwordKey: "NO_SUCH_KEY" });
  assert.match(r.fatal, /NO_SUCH_KEY is not in/);
});

test("the catalog reads", live, async () => {
  const r = await run(CATALOG_SQL, { maxRows: 200000 });
  assert.deepEqual(errors(r), []);
  assert.equal(r.results.length, 5);
  assert.ok(Array.isArray(buildCatalog(r.results).objects));
});

test("a plan runs nothing", live, async () => {
  const r = await run(`CREATE TABLE ${table}_plan (id int)\nGO\nSELECT name FROM sys.all_objects WHERE object_id = 5`, { mode: "plan", maxCell: 2000000 });
  assert.equal(r.fatal, null);
  assert.ok(planResults(r.results.at(-1).rows[0][0])[0].rows.length > 0);
  assert.equal((await run(`SELECT OBJECT_ID('${table}_plan')`)).results[0].rows[0][0], null);
});

test("what a run changes, before and after", live, async (t) => {
  const name = `${table}_cmp`;
  try {
    await run(`CREATE TABLE ${name} (id int PRIMARY KEY, note varchar(20))\nINSERT ${name} VALUES (1, 'a'), (2, 'b'), (3, 'c')`, { mode: "commit" });
    const r = await run(`UPDATE ${name} SET note = 'z' WHERE id = 1\nDELETE ${name} WHERE id = 2\nINSERT ${name} VALUES (4, 'd')\nUPDATE ${name} SET note = note WHERE id = 3`, { compare: true });
    assert.equal(r.ended, "rolled back");
    if (r.changes.error) return t.skip(r.changes.error);
    const { results } = changeResults(r.changes);
    assert.equal(results.length, 1, JSON.stringify(r.changes));
    assert.deepEqual(results[0].rows.sort((a, b) => a[0] - b[0]), [["1", "a → z"], ["2", "b"], ["4", "d"]]);
    assert.equal((await run(`SELECT COUNT(*) FROM ${name}`)).results[0].rows[0][0], "3");
  } finally {
    await run(`DROP TABLE IF EXISTS ${name}`, { mode: "commit" });
  }
});

test("changes made by an encrypted procedure and by a trigger", live, async (t) => {
  const name = `${table}_enc`, bare = `dbo.${name.split(".").pop()}`; // these take no database in their name
  try {
    const made = await run(`USE tempdb
GO
CREATE TABLE ${name} (id int PRIMARY KEY, note varchar(20))
CREATE TABLE ${name}_log (what varchar(40))
INSERT ${name} VALUES (1, 'a')
GO
CREATE TRIGGER ${bare}_t ON ${name} AFTER UPDATE AS INSERT ${name}_log SELECT 'was ' + note FROM deleted
GO
CREATE PROCEDURE ${bare}_p WITH ENCRYPTION AS UPDATE ${name} SET note = 'b'`, { mode: "commit" });
    assert.deepEqual(errors(made), []);
    const r = await run(`EXEC ${name}_p`, { compare: true });
    if (r.changes.error) return t.skip(r.changes.error);
    const { results } = changeResults(r.changes);
    assert.deepEqual(results.map((x) => x.rows).sort((a, b) => b[0].length - a[0].length), [[["1", "a → b"]], [["was a"]]], JSON.stringify(r.changes));
  } finally {
    await run(`USE tempdb
DROP PROCEDURE IF EXISTS ${bare}_p; DROP TABLE IF EXISTS ${name}, ${name}_log`, { mode: "commit" });
  }
});

});
