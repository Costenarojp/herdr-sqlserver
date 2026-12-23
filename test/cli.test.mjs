import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "../bin/sqlserver.js";

const bin = fileURLToPath(new URL("../bin/sqlserver.js", import.meta.url));

function start(home, args, input = "") {
  const child = spawn(process.execPath, [bin, ...args], { env: { ...process.env, HERDR_APP_HOME: home, SQLSERVER_NOTIFY: "off" } });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  child.stdin.end(input);
  return new Promise((done) => child.on("close", (code) => done({ code, out, err })));
}

async function answering(state, text) {
  const home = mkdtempSync(join(tmpdir(), "sqlserver-cli-"));
  try {
    const inbox = join(home, "data", "sqlserver", "inbox"), outbox = join(home, "data", "sqlserver", "outbox");
    const running = start(home, ["ask", "--why", "to know", "--rows", "999", "--wait", "10"], "SELECT 'ação'");
    let name;
    for (let i = 0; i < 100 && !name; i++) {
      await new Promise((r) => setTimeout(r, 50));
      name = existsSync(inbox) ? readdirSync(inbox).find((n) => n.endsWith(".json")) : null;
    }
    const request = JSON.parse(readFileSync(join(inbox, name), "utf8"));
    mkdirSync(outbox, { recursive: true });
    writeFileSync(join(outbox, name), JSON.stringify({ state, text }));
    return { request, result: await running, left: readdirSync(outbox) };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("a request, and each kind of answer", { concurrency: true }, async (t) => {
  await Promise.all([["done", 0], ["refused", 1], ["failed", 2]].map(([state, code]) => t.test(state, async () => {
    const { request, result, left } = await answering(state, "| a |");
    assert.deepEqual([request.sql, request.why, request.rows], ["SELECT 'ação'", "to know", 200]);
    assert.equal(request.folder, process.cwd());
    assert.deepEqual([result.code, result.out.trim(), left], [code, "| a |", []]);
  })));
});

test("no answer yet, and wrong uses", async () => {
  const home = mkdtempSync(join(tmpdir(), "sqlserver-cli-"));
  try {
    const [none, argument, empty, id] = await Promise.all([start(home, ["ask", "--wait", "0"], "SELECT 1"), start(home, ["ask", "SELECT 1"]), start(home, ["ask"], " "), start(home, ["wait", "../x"])]);
    assert.equal(none.code, 3);
    assert.match(none.err, /sqlserver wait [a-z0-9]+/);
    assert.deepEqual([argument.code, empty.code, id.code], [2, 2, 2]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("options", () => {
  assert.deepEqual(parseArgs(["a", "--why=x=1", "--rows", "5"]), { options: { why: "x=1", rows: "5" }, rest: ["a"] });
  assert.throws(() => parseArgs(["--nope", "1"]));
  assert.throws(() => parseArgs(["--why"]));
});
