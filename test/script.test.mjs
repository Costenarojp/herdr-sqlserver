import { test } from "node:test";
import assert from "node:assert/strict";
import * as s from "../mods/sqlserver/script.js";
import { searchObjects, findObject, typeText } from "../mods/sqlserver/catalog.js";
import { statementAt, statements, runnableStatement, variablesOf, substitute } from "../mods/sqlserver/sql.js";
import { catalog } from "./catalog.fixture.mjs";

const get = (name) => findObject(catalog, name);

test("catalog", () => {
  assert.equal(get("[x]") ?? null, null);
  assert.equal(get("SALES.order_item").columns.length, 3);
  assert.deepEqual(get("Order_Item").columns.map((c) => c.pk), [true, true, false]);
  assert.equal(get("Customer").referencedBy[0].from.name, "Sales_Order");
  assert.equal(get("FN_Total").params.length, 1, "the return value is not a parameter");
  assert.equal(typeText("nvarchar", -1), "nvarchar(max)");
  assert.deepEqual(searchObjects(catalog, "order item").map((f) => f.object.name), ["Order_Item"]);
  assert.equal(searchObjects(catalog, "email")[0].column, "Email");
  assert.deepEqual(searchObjects(catalog, "", { kinds: ["procedure"] }).map((f) => f.object.name), ["SP_Close_Order"]);
});

test("scripts", () => {
  const exec = s.execScript(get("SP_Close_Order"), { "@note": "'x'" });
  assert.match(exec, /^DECLARE @Done bit;\nEXEC sales\.SP_Close_Order\n    @Order_Id = NULL, -- int\n    @Note     = 'x', -- varchar\(20\), its default\n    @Done     = @Done OUTPUT -- bit\n;\nSELECT @Done AS Done;$/);
  assert.match(s.insertScript(get("Customer")), /\(Name, Email\)/);
  assert.match(s.updateScript(get("Customer")), /WHERE Customer_Id = \? /);
  assert.match(s.structureText(get("Sales_Order")), /\| Customer_Id \| int \| no \| FK → dbo\.Customer\.Customer_Id \|[\s\S]*Referenced by: sales\.Order_Item/);
  assert.equal(s.followScript(get("Sales_Order").fks[0], ["7"], [{ type: "int" }]), "SELECT *\nFROM dbo.Customer\nWHERE Customer_Id = 7;");
});

test("values as T-SQL", () => {
  const result = { columns: [{ name: "id", type: "int" }, { name: "at", type: "datetime" }, { name: "", type: "nvarchar" }], rows: [["1", "2026-01-02 03:04:05.12", "it's"], ["1", null, null]] };
  assert.equal(s.rowsAsInsert(result), "INSERT INTO #rows (id, at, column3)\nVALUES\n    (1, '2026-01-02T03:04:05.12', N'it''s'),\n    (1, NULL, NULL);");
  assert.equal(s.inList(result, 0), "(1)");
  assert.equal(s.inList(result, 2), "(N'it''s')");
});

test("defaults are read from a definition", () => {
  assert.deepEqual(s.parameterDefaults("CREATE PROC p @a int = 5, @b varchar(10) = 'x,y', @c decimal(9,2), @d int = -1 OUTPUT, @e bit = NULL AS SELECT @z = 1"), { "@a": "5", "@b": "'x,y'", "@d": "-1", "@e": "NULL" });
});

const parts = (text) => statements(text).map((x) => text.slice(x.start, x.end).replace(/\s+/g, " "));

test("statements without semicolons", () => {
  assert.deepEqual(parts("SELECT 1\nSELECT 2\n\nUPDATE t\nSET a = 1\nWHERE b = 2\nDELETE t"), ["SELECT 1", "SELECT 2", "UPDATE t SET a = 1 WHERE b = 2", "DELETE t"]);
  assert.deepEqual(parts("INSERT INTO t (a)\nSELECT 1\nUNION ALL\nSELECT 2\nSELECT 3"), ["INSERT INTO t (a) SELECT 1 UNION ALL SELECT 2", "SELECT 3"]);
  assert.deepEqual(parts(";WITH a AS (\n  SELECT 1 x\n)\nSELECT * FROM a\nSELECT 2"), ["WITH a AS ( SELECT 1 x ) SELECT * FROM a", "SELECT 2"]);
  assert.deepEqual(parts("INSERT t\nEXEC p\nEXEC q"), ["INSERT t EXEC p", "EXEC q"]);
});

test("blocks stay whole", () => {
  assert.deepEqual(parts("IF 1 = 1\n  SELECT 1\nELSE\n  SELECT 2\nSELECT 3"), ["IF 1 = 1 SELECT 1 ELSE SELECT 2", "SELECT 3"]);
  assert.deepEqual(parts("WHILE @i < 3\nBEGIN\n  SELECT 1;\n  SET @i += 1;\nEND\nSELECT 3"), ["WHILE @i < 3 BEGIN SELECT 1; SET @i += 1; END", "SELECT 3"]);
  assert.deepEqual(parts("CREATE PROC p AS\nSELECT 1;\nSELECT 2\nGO\nSELECT 3"), ["CREATE PROC p AS SELECT 1; SELECT 2", "SELECT 3"]);
  assert.deepEqual(parts("BEGIN TRY\n SELECT 1\nEND TRY\nBEGIN CATCH\n SELECT 2\nEND CATCH\nSELECT 3"), ["BEGIN TRY SELECT 1 END TRY BEGIN CATCH SELECT 2 END CATCH", "SELECT 3"]);
});

test("the statement at the cursor", () => {
  const text = "SELECT 1\n\nSELECT 2 -- two\nGO\nSELECT 3";
  const pick = (n) => { const x = statementAt(text, n); return text.slice(x.start, x.end); };
  assert.equal(pick(3), "SELECT 1");
  assert.equal(pick(text.indexOf("two")), "SELECT 2");
  assert.equal(pick(text.length), "SELECT 3");
  assert.equal(statementAt("  -- nothing", 1), null);
});

test("running one statement keeps its line and brings its variables", () => {
  const text = "DECLARE @a int = 1\nDECLARE @b int\nDELETE FROM x\nSET @a = 2\nSELECT @a\nSELECT 9";
  const { sql } = runnableStatement(text, text.indexOf("SELECT @a"));
  assert.doesNotMatch(sql, /DELETE|@b|9/);
  assert.match(sql, /DECLARE @a int = 1;[\s\S]*SET @a = 2;[\s\S]*SELECT @a;/);
  assert.equal(sql.slice(0, sql.indexOf("SELECT @a")).split("\n").length, 5);
});

test("{{variables}} are quoted by where they are", () => {
  const text = "SELECT * FROM t WHERE id = {{id}} AND n = {{ name }} AND m LIKE '%{{name}}%' -- {{no}}";
  assert.deepEqual(variablesOf(text), ["id", "name"]);
  assert.equal(substitute(text, { id: "5", name: "O'Hara" }), "SELECT * FROM t WHERE id = 5 AND n = N'O''Hara' AND m LIKE '%O''Hara%' -- {{no}}");
  assert.equal(substitute("SELECT {{x}}", { x: "1; DROP TABLE t" }), "SELECT N'1; DROP TABLE t'");
  assert.equal(substitute("SELECT {{x}}", { x: "null" }), "SELECT null");
});
