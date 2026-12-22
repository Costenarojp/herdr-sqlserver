import { test } from "node:test";
import assert from "node:assert/strict";
import { toMarkdown, toTsv, countLabel, errorText, agentPrompt, columnWidth } from "../mods/sqlserver/format.js";
import { remember, search, MAX_ENTRIES } from "../mods/sqlserver/history.js";

const result = { columns: [{ name: "id", type: "int" }, { name: "note", type: "nvarchar" }], rows: [["1", "a|b\nc"], ["2", null]], count: 2, more: false };

test("markdown escapes pipes and line breaks, and tells NULL", () => {
  assert.equal(toMarkdown(result), "| id | note |\n| ---: | --- |\n| 1 | a\\|b ↵ c |\n| 2 | NULL |");
  assert.match(toMarkdown(result, 1), /\(1 of 2 rows\)$/);
});

test("tsv quotes what a spreadsheet would split", () => {
  assert.equal(toTsv(result), 'id\tnote\r\n1\t"a|b\nc"'.replace('"a|b\nc"', "\"a|b\nc\"") + "\r\n2\t");
});

test("row counts", () => {
  assert.equal(countLabel(result), "2 rows");
  assert.equal(countLabel({ ...result, count: 1500 }), "first 2 of 1,500 rows");
  assert.equal(countLabel({ ...result, count: 1500, more: true }), "first 2 of 1,500+ rows");
});

test("errors point at the editor or at the procedure", () => {
  assert.equal(errorText({ number: 208, class: 16, line: 3, procedure: "", text: "Invalid" }), "Msg 208, level 16, line 3: Invalid");
  assert.equal(errorText({ number: 1, class: 16, line: 3, procedure: "dbo.p", text: "x" }), "Msg 1, level 16, line 3 of dbo.p: x");
});

test("the agent gets the query with its result, or its error", () => {
  const connection = { host: "h", database: "Shop" };
  assert.match(agentPrompt({ sql: "SELECT 1", connection, outcome: { messages: [] }, result }), /```sql\nSELECT 1\n```[\s\S]*Result \(2 rows\)/);
  const failed = agentPrompt({ sql: "x", connection, outcome: { messages: [{ kind: "error", number: 1, class: 16, line: 1, procedure: "", text: "bad" }], writes: true, ended: "rolled back" }, result: null });
  assert.match(failed, /It failed:\n- Msg 1[\s\S]*Transaction: rolled back/);
});

test("column widths stay within limits", () => {
  assert.equal(columnWidth(result, 0, 7), 56);
  assert.equal(columnWidth({ columns: [{ name: "a" }], rows: [["x".repeat(500)]] }, 0, 7), 360);
});

test("history keeps the newest first, once each", () => {
  let list = [];
  for (const sql of ["SELECT 1", "SELECT 2", "SELECT 1 "]) list = remember(list, { sql, connection: ".env", at: 1 });
  assert.deepEqual(list.map((e) => e.sql), ["SELECT 1 ", "SELECT 2"]);
  assert.equal(search(list, "2 select").length, 1);
  for (let i = 0; i < 300; i++) list = remember(list, { sql: `q${i}`, connection: "a", at: i });
  assert.equal(list.length, MAX_ENTRIES);
});

test("a PowerShell text can't end early", { skip: process.platform !== "win32" }, async () => {
  const { execFileSync } = await import("node:child_process");
  const { psQuote } = await import("../mods/sqlserver/format.js");
  const names = ["'", "\u2018", "\u2019", "\u201a", "\u201b"].map((q) => `a${q}; Write-Output HACKED; ${q}b$(1)`);
  const script = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; " + names.map((n) => `[Console]::WriteLine(${psQuote(n)})`).join("; ");
  assert.deepEqual(execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" }).trim().split(/\r?\n/), names);
});
