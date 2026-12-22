import { test } from "node:test";
import assert from "node:assert/strict";
import { diffRows, changeResults, compareResults, summary } from "../mods/sqlserver/diff.js";
import { visibleRows, nextSort, takenRows } from "../mods/sqlserver/grid.js";
import { toCsv, toJson } from "../mods/sqlserver/format.js";
import { planResults } from "../mods/sqlserver/plan.js";

const columns = [{ name: "id", type: "int" }, { name: "name", type: "varchar" }];
const result = (rows, extra) => ({ columns, rows, count: rows.length, more: false, ...extra });

test("differences: added, changed, removed, and what stayed", () => {
  const d = diffRows(columns, [["1", "a"], ["2", "b"], ["3", "c"]], [["1", "a"], ["2", null], ["4", "d"]], (r) => r[0]);
  assert.deepEqual(d.rows, [["2", "b → NULL"], ["4", "d"], ["3", "c"]]);
  assert.deepEqual(d.marks.map((m) => m.kind), ["changed", "added", "removed"]);
  assert.deepEqual([d.same, summary(d)], [1, "1 added, 1 changed, 1 removed"]);
});

test("the runner's changes, a result per table", () => {
  const { results, notes } = changeResults({ error: null, tables: [
    { table: "dbo.a", locked: 1, whole: false, columns: [{ name: "place" }, ...columns], before: [["(x)", "1", "a"]], after: [["(x)", "1", "b"]] },
    { table: "dbo.b", locked: 0, whole: true }, { table: "dbo.c", locked: 1, whole: false, columns: [{ name: "place" }, ...columns], before: [["(x)", "1", "a"]], after: [["(x)", "1", "a"]] },
  ] });
  assert.deepEqual(results.map((r) => [r.title, r.rows]), [["dbo.a: 1 changed", [["1", "a → b"]]]]);
  assert.match(notes[0], /dbo\.b: changed in so many rows/);
});

test("comparing with a pinned result", () => {
  assert.equal(summary(compareResults(result([["1", "a"], ["2", "b"]]), result([["2", "x"], ["1", "a"]]))), "1 changed");
  assert.equal(summary(compareResults(result([["1", "a"], ["1", "a"]]), result([["1", "a"], ["1", "b"]]))), "1 changed", "by position");
  assert.ok(compareResults(result([]), { columns: [{ name: "x" }], rows: [] }).error);
});

test("sorting and filtering", () => {
  const r = result([["10", "b"], ["9", null], ["100", "A"]]);
  r.sort = nextSort(null, 0);
  assert.deepEqual(visibleRows(r), [1, 0, 2]);
  r.sort = nextSort(r.sort, 0);
  assert.deepEqual(visibleRows(r), [2, 0, 1]);
  assert.equal(nextSort(r.sort, 0), null);
  r.sort = { column: 1, descending: false };
  assert.deepEqual(visibleRows(r), [1, 2, 0]);
  r.filter = "name:a";
  assert.deepEqual(visibleRows(r), [2]);
  r.filter = "10";
  assert.deepEqual(takenRows(r).rows.length, 2);
  r.picked = new Set([0]);
  assert.deepEqual(takenRows(r).rows, [["10", "b"]]);
  const big = result([["9007199254740993", ""], ["9007199254740992", ""]], { sort: { column: 0, descending: false } });
  assert.deepEqual(visibleRows(big), [1, 0]);
});

test("csv and json", () => {
  const r = { columns: [{ name: "a", type: "decimal" }, { name: "a", type: "varchar" }], rows: [["1.50", 'x;"y'], ["12345678901234567890", null]] };
  assert.equal(toCsv(r, ";"), 'a;a\r\n1.50;"x;""y"\r\n12345678901234567890;');
  assert.deepEqual(JSON.parse(toJson(r)), [{ a: 1.5, a_2: 'x;"y' }, { a: "12345678901234567890", a_2: null }]);
});

test("a plan as rows", () => {
  const xml = `<ShowPlanXML><StmtSimple StatementText="SELECT &lt; 1" StatementSubTreeCost="10"><QueryPlan><MissingIndexes><MissingIndexGroup Impact="87.4"><MissingIndex Schema="[dbo]" Table="[t]"><ColumnGroup Usage="EQUALITY"><Column Name="[a]" /></ColumnGroup></MissingIndex></MissingIndexGroup></MissingIndexes>
    <RelOp PhysicalOp="Nested Loops" LogicalOp="Inner Join" EstimateRows="1500" EstimatedTotalSubtreeCost="10"><NestedLoops><RelOp PhysicalOp="Index Scan" LogicalOp="Index Scan" EstimateRows="0.5" EstimatedTotalSubtreeCost="9"><IndexScan><Object Schema="[dbo]" Table="[t]" Index="[PK_t]" /></IndexScan></RelOp></NestedLoops></RelOp></QueryPlan></StmtSimple></ShowPlanXML>`;
  const [p] = planResults(xml);
  assert.equal(p.statement, "SELECT < 1");
  assert.deepEqual(p.rows, [["Nested Loops (Inner Join)", "10%", "1,500", "", ""], ["  Index Scan", "90%", "0.5", "dbo.t", "PK_t"]]);
  assert.match(p.notes[0], /87%.*ON \[dbo\]\.\[t\] \(\[a\]\)/);
});
