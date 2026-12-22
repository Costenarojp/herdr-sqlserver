import { test } from "node:test";
import assert from "node:assert/strict";
import { complete, resultLinks, aliasFor } from "../mods/sqlserver/complete.js";
import { catalog } from "./catalog.fixture.mjs";

// The cursor is the | in the text.
const at = (text, options) => { const offset = text.indexOf("|"); return complete(text.replace("|", ""), offset, catalog, options); };
const labels = (text, options) => at(text, options)?.items.map((i) => i.label) ?? [];
const accept = (text, label) => {
  const c = at(text);
  const item = c?.items.find((i) => i.label === label);
  assert.ok(item, `${label} not in ${c?.items.map((i) => i.label).slice(0, 12)}`);
  const clean = text.replace("|", "");
  return clean.slice(0, c.from) + item.insert + clean.slice(c.to);
};

test("statements start with statements", () => {
  assert.equal(labels("sel|")[0], "select");
  assert.equal(labels("SEL|")[0], "SELECT");
  assert.equal(labels("SELECT 1;\n\nIN|")[0], "INSERT INTO");
  assert.deepEqual(labels("|"), []);
  assert.ok(labels("|", { manual: true }).includes("SELECT"));
});

test("tables after FROM, JOIN, UPDATE and INTO", () => {
  assert.equal(labels("SELECT * FROM |")[0], "Customer");
  assert.equal(accept("SELECT * FROM ord|", "Order_Item"), "SELECT * FROM sales.Order_Item");
  assert.equal(accept("SELECT * FROM cust|", "Customer"), "SELECT * FROM dbo.Customer");
  assert.equal(accept("SELECT * FROM sales.|", "Order_Item"), "SELECT * FROM sales.Order_Item");
  assert.ok(!labels("SELECT * FROM |").includes("SP_Close_Order"));
  assert.equal(accept("UPDATE sal|", "Sales_Order"), "UPDATE dbo.Sales_Order");
  assert.equal(accept("SELECT * FROM notes|", "Order Notes"), "SELECT * FROM dbo.[Order Notes]");
  assert.equal(labels("SELECT * FROM so|")[0], "Sales_Order", "by its initials");
});

test("columns, through the alias and with their type", () => {
  assert.deepEqual(labels("SELECT c.| FROM dbo.Customer c"), ["Customer_Id", "Name", "Email"]);
  assert.equal(at("SELECT c.| FROM dbo.Customer c").items[1].detail, "nvarchar(50)");
  assert.equal(accept("SELECT na| FROM dbo.Customer", "Name"), "SELECT Name FROM dbo.Customer");
  assert.equal(accept("SELECT na| FROM dbo.Customer c", "Name"), "SELECT c.Name FROM dbo.Customer c");
  assert.equal(accept("SELECT * FROM Customer c JOIN Sales_Order o ON 1 = 1 WHERE cre|", "Created_At"), "SELECT * FROM Customer c JOIN Sales_Order o ON 1 = 1 WHERE o.Created_At");
  assert.deepEqual(labels("SELECT [Order Notes].| FROM dbo.[Order Notes]"), ["Order_Id", "User"]);
  assert.equal(accept("SELECT n.us| FROM dbo.[Order Notes] n", "User"), "SELECT n.[User] FROM dbo.[Order Notes] n");
  assert.equal(accept("SELECT n.[us|] FROM dbo.[Order Notes] n", "User"), "SELECT n.[User] FROM dbo.[Order Notes] n");
});

test("columns of what the query itself defines", () => {
  assert.deepEqual(labels("WITH a AS (SELECT Customer_Id, Name AS who, COUNT(*) AS n FROM Customer) SELECT a.| FROM a"), ["Customer_Id", "who", "n"]);
  assert.deepEqual(labels("SELECT v.| FROM (SELECT 1 AS one, two = 2) v"), ["one", "two"]);
  assert.deepEqual(labels("CREATE TABLE #t (id int, amount decimal(9,2) NOT NULL, PRIMARY KEY (id))\nSELECT t.| FROM #t t"), ["id", "amount"]);
  assert.deepEqual(labels("DECLARE @t TABLE (id int)\nSELECT x.| FROM @t x"), ["id"]);
  assert.ok(labels("SELECT Name AS who INTO #c FROM Customer\nSELECT * FROM #|").includes("#c"));
});

test("joins come ready from the foreign keys", () => {
  assert.equal(accept("SELECT * FROM dbo.Sales_Order o JOIN |", "Customer ON o.Customer_Id = C.Customer_Id"), "SELECT * FROM dbo.Sales_Order o JOIN dbo.Customer C ON o.Customer_Id = C.Customer_Id");
  assert.equal(labels("SELECT * FROM Customer c JOIN Sales_Order o ON |")[0], "c.Customer_Id = o.Customer_Id");
  assert.equal(labels("SELECT * FROM Sales_Order o JOIN [Order Notes] n ON |")[0], "o.Order_Id = n.Order_Id", "no foreign key, same key column");
  assert.equal(aliasFor("Order_Item", ["OI"]), "OI2");
});

test("INSERT and UPDATE offer the target's columns", () => {
  assert.equal(accept("INSERT INTO dbo.Customer (|", "all columns"), "INSERT INTO dbo.Customer (Name, Email");
  assert.deepEqual(labels("INSERT INTO dbo.Customer (Name, |)"), ["Email"]);
  assert.equal(accept("UPDATE dbo.Customer SET na|", "Name"), "UPDATE dbo.Customer SET Name");
});

test("procedures, with their parameters", () => {
  assert.equal(accept("EXEC close|", "SP_Close_Order"), "EXEC sales.SP_Close_Order");
  assert.match(accept("EXEC close|", "SP_Close_Order @…"), /@Order_Id += NULL, -- int/);
  assert.deepEqual(labels("EXEC sales.SP_Close_Order @Order_Id = 1, @|"), ["@Done", "@Note"].sort((a, b) => a.length - b.length || a.localeCompare(b)));
});

test("variables", () => {
  assert.deepEqual(labels("DECLARE @start date, @end date\nSELECT @|"), ["@end", "@start"]);
  assert.ok(!labels("DECLARE @a int\nGO\nSELECT @|").includes("@a"));
});

test("silent where a list would be in the way", () => {
  for (const text of ["SELECT 'fro|m'", "SELECT 1 -- sel|", "/* sel| */", "SELECT 12|", "SELECT * FROM Customer |", "SELECT * FROM Customer\n|", "SELECT N'a|"]) assert.equal(at(text), null, text);
  assert.equal(at("SELECT 1 FROM|"), null, "the word is complete");
});

test("works without a catalog yet", () => {
  assert.equal(complete("sel", 3, null).items[0].label, "select");
  assert.equal(complete("SELECT * FROM ", 14, null), null);
});

test("result columns that are foreign keys", () => {
  const links = resultLinks("SELECT o.Order_Id, o.Customer_Id, 1 AS x FROM dbo.Sales_Order o", [{ name: "Order_Id" }, { name: "Customer_Id" }, { name: "x" }], catalog);
  assert.deepEqual(links.map((l) => l?.fk.to.name ?? null), [null, "Customer", null]);
  assert.deepEqual(links[1].columns, [1]);
});

test("a name being given is left alone", () => {
  const all = (text) => { const at = text.indexOf("|"); return complete(text.replace("|", ""), at, catalog); };
  const alias = all("SELECT * FROM Customer c|");
  assert.ok(alias.soft && alias.items.every((i) => i.kind === "keyword"));
  assert.equal(all("SELECT Name AS cus| FROM Customer"), null);
  assert.equal(all("SELECT Name FROM Customer whe|").items[0].label, "where");
  for (const q of ["SELECT TOP 10 na| FROM Customer", "SELECT TOP (10) na| FROM Customer", "SELECT DISTINCT na| FROM Customer"]) assert.equal(all(q).items[0].label, "Name", q);
  assert.equal(all("SELECT CAST(Name AS varc|").items[0].kind, "type");
});
