import { test } from "node:test";
import assert from "node:assert/strict";
import { tokenize, splitBatches, classify } from "../mods/sqlserver/sql.js";

const level = (sql) => classify(sql).level;

test("strings, comments and quoted names hide what is in them", () => {
  assert.equal(level("SELECT 'DELETE FROM x', N'it''s; DROP TABLE y' -- UPDATE z\n/* a /* nested */ TRUNCATE TABLE k */"), "read");
  assert.equal(level("SELECT [delete], \"update\", [a]]b] FROM [insert].[merge]"), "read");
  assert.deepEqual(tokenize("[a]]b].c").map((t) => t.text), ["a]]b", ".", "c"]);
});

test("plain reads", () => {
  for (const sql of [
    "", "SELECT 1", ";WITH a AS (SELECT 1 x) SELECT * FROM a", "DECLARE @i int = 1; SET @i += 1; PRINT @i",
    "IF EXISTS (SELECT 1) SELECT 2 ELSE SELECT 3", "SET NOCOUNT ON; SELECT * FROM t WITH (UPDLOCK)", "USE master\nGO\nSELECT 1",
    "SELECT * FROM a INNER MERGE JOIN b ON a.i = b.i OPTION (MERGE JOIN)", "(SELECT 1) UNION (SELECT 2)",
    "BEGIN SELECT 1 END", "BEGIN TRY SELECT 1 END TRY BEGIN CATCH SELECT 2 END CATCH", "EXEC sp_helptext 'dbo.x'", "sp_help 'dbo.x'",
    "exec sys.sp_columns @table_name = 'x'",
  ]) assert.equal(level(sql), "read", sql);
});

test("temporary tables and table variables are not writes", () => {
  for (const sql of [
    "CREATE TABLE #t (id int); INSERT INTO #t VALUES (1); UPDATE #t SET id = 2; DELETE FROM #t; TRUNCATE TABLE #t; DROP TABLE IF EXISTS #t",
    "DECLARE @t TABLE (id int); INSERT @t SELECT 1; INSERT TOP (5) INTO @t SELECT 2; SELECT * FROM @t",
    "SELECT * INTO #copy FROM dbo.Orders", "CREATE INDEX ix ON #t (id)", "FETCH NEXT FROM c INTO @id",
  ]) assert.equal(level(sql), "read", sql);
});

test("writes are named", () => {
  const reasons = (sql) => { const c = classify(sql); assert.equal(c.level, "write", sql); return c.reasons; };
  assert.deepEqual(reasons("update top (10) dbo.[Orders] set a = 1"), ["UPDATE dbo.Orders"]);
  assert.deepEqual(reasons("INSERT INTO a.b VALUES (1); DELETE c WHERE id = 1"), ["INSERT a.b", "DELETE c"]);
  assert.deepEqual(reasons("SELECT COUNT(*) INTO dbo.x FROM y"), ["SELECT INTO dbo.x"]);
  assert.deepEqual(reasons("WITH a AS (SELECT 1 x) DELETE FROM a"), ["DELETE a"]);
  assert.deepEqual(reasons("MERGE INTO dbo.t USING s ON 1 = 1 WHEN MATCHED THEN DELETE;"), ["MERGE dbo.t", "DELETE"]);
  assert.deepEqual(reasons("DECLARE @r int; EXEC @r = app.SP_Activate @id = 1"), ["EXEC app.SP_Activate"]);
  assert.deepEqual(reasons("app.SP_Activate 1"), ["EXEC app.SP_Activate"]);
  assert.deepEqual(reasons("EXEC ('DROP TABLE x')"), ["EXEC (dynamic SQL)"]);
  assert.deepEqual(reasons("DISABLE TRIGGER tr ON dbo.x"), ["DISABLE TRIGGER tr"]);
  assert.deepEqual(reasons("ALTER TABLE dbo.x ALTER COLUMN a int"), ["ALTER TABLE dbo.x"]);
  assert.match(reasons("SELECT * FROM OPENQUERY(srv, 'delete x')")[0], /^OPENQUERY/);
  assert.match(reasons("SELECT NEXT VALUE FOR dbo.seq")[0], /^NEXT VALUE FOR dbo.seq/);
  assert.equal(level("SELECT 1\nGO\nDELETE x"), "write");
});

test("the body of a module is not run, so it doesn't count", () => {
  assert.deepEqual(classify("CREATE OR ALTER PROCEDURE dbo.p AS BEGIN TRAN; DELETE x; COMMIT"), { level: "write", reasons: ["CREATE PROCEDURE dbo.p"] });
});

test("what a transaction can't hold back", () => {
  for (const sql of ["BEGIN TRAN; DELETE x; COMMIT", "ROLLBACK", "BACKUP DATABASE x TO DISK = 'a'", "DROP DATABASE x", "KILL 52", "DBCC FREEPROCCACHE", "SET IMPLICIT_TRANSACTIONS ON"]) {
    assert.equal(level(sql), "direct", sql);
  }
  assert.equal(level("DELETE x; COMMIT"), "direct");
  assert.equal(level("COMMIT; DELETE x"), "direct");
});

test("GO splits batches and keeps their lines", () => {
  const b = splitBatches("SELECT 1\nGO\n\nSELECT 'a\nGO\nb'\ngo 3 -- again\n/*\nGO\n*/ SELECT 2\n");
  assert.deepEqual(b.map((x) => [x.line, x.count]), [[1, 1], [3, 3], [8, 1]]);
  assert.match(b[1].sql, /GO\nb'/);
  assert.equal(splitBatches("GO\nGO\n-- nothing").length, 0);
  assert.equal(splitBatches("SELECT 1 AS go").length, 1);
  assert.deepEqual(splitBatches("SELECT 1\r\nGO\r\nSELECT 2").map((x) => x.line), [1, 3]);
});
