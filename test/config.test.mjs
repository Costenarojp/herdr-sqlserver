import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEnv, parseConfig, loadConnections, risk } from "../mods/sqlserver/config.js";

const ENV = 'APP_ENV=local\nAPP_KEY=base64:abc\nDB_CONNECTION=sqlsrv\nDB_HOST=db.example # note\nDB_PORT=1433\nDB_DATABASE="Shop"\nDB_USERNAME=app\nDB_PASSWORD=hunter2\n';
const project = (files) => async (path) => files[path] ?? null;

test("secrets are never kept from a .env", () => {
  const env = parseEnv(ENV);
  assert.equal(env.DB_HOST, "db.example");
  assert.equal(env.DB_DATABASE, "Shop");
  assert.doesNotMatch(JSON.stringify(env), /hunter2|base64/);
});

test("the .env's own connection", async () => {
  const { connections, timeout, maxRows } = await loadConnections(project({ ".env": ENV }));
  assert.equal(connections.length, 1);
  assert.deepEqual([timeout, maxRows], [30, 1000]);
  const [c] = connections;
  assert.deepEqual([c.host, c.port, c.database, c.username, c.passwordKey, c.risk], ["db.example", "1433", "Shop", "app", "DB_PASSWORD", "development"]);
});

test("another database engine's .env gives no connection", async () => {
  assert.deepEqual((await loadConnections(project({ ".env": "DB_CONNECTION=mysql\nDB_HOST=x" }))).connections, []);
  assert.deepEqual((await loadConnections(project({}))).connections, []);
});

test("extra connections fill in from their env file", async () => {
  const config = JSON.stringify({ timeout: 9999, connections: [{ name: "events", database: "Events" }, { name: "live", envFile: ".env.live", production: true }] });
  const r = await loadConnections(project({ ".env": ENV, ".env.live": "DB_HOST=h2", ".herdr/sqlserver.json": config }));
  assert.deepEqual(r.connections.map((c) => [c.name, c.host, c.database, c.risk]), [[".env", "db.example", "Shop", "development"], ["events", "db.example", "Events", "development"], ["live", "h2", "", "production"]]);
  assert.equal(r.timeout, 540);
});

test("a wrong config says what is wrong", async () => {
  assert.throws(() => parseConfig("{"), /not valid JSON/);
  assert.throws(() => parseConfig('{"connections":[{"name":"a","password":"x"}]}'), /passwordKey/);
  assert.throws(() => parseConfig('{"connections":[{}]}'), /"name"/);
  await assert.rejects(loadConnections(project({ ".herdr/sqlserver.json": '{"connections":[{"name":"a"}]}' })), /no host/);
});

test("risk", () => {
  assert.equal(risk({ host: "sql-prod-01", database: "x" }, undefined, "local"), "production");
  assert.equal(risk({ host: "h", database: "Products" }, undefined, "local"), "development");
  assert.equal(risk({ host: "h", database: "x" }, undefined, undefined), "unknown");
  assert.equal(risk({ host: "h", database: "x" }, undefined, "production"), "production");
  assert.equal(risk({ host: "sql-prod", database: "x" }, false, "production"), "development");
});

test("an env file stays inside the project", () => {
  const at = (envFile) => () => parseConfig(JSON.stringify({ connections: [{ name: "x", envFile }] }));
  for (const bad of ["../other/.env", "a/../../.env", "..\\x.env", "/etc/x.env", "C:/x/.env", "\\\\server\\x", "", 1]) assert.throws(at(bad), /inside the project/, String(bad));
  for (const good of [".env.reports", "config/.env", "a..b.env"]) assert.equal(at(good)().connections.length, 1);
});
