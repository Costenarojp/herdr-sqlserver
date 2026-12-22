// An estimated execution plan (showplan XML) as something to read: a result per statement, an
// operator per row, indented, with its share of the cost; and what the server warns about.

const ENTITIES = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (all, e) => (e[0] === "#" ? String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e] ?? all));

function parseXml(text) {
  const root = { name: "", attrs: {}, children: [], parent: null };
  let at = root;
  for (const m of text.matchAll(/<(\/?)([\w:]+)((?:\s+[\w:]+="[^"]*")*)\s*(\/?)>/g)) {
    if (m[1]) { at = at.parent ?? root; continue; }
    const attrs = {};
    for (const a of m[3].matchAll(/([\w:]+)="([^"]*)"/g)) attrs[a[1]] = decode(a[2]);
    const node = { name: m[2], attrs, children: [], parent: at };
    at.children.push(node);
    if (!m[4]) at = node;
  }
  return root;
}

function find(node, name, stop = null, out = []) {
  for (const c of node.children) {
    if (c.name === name) out.push(c);
    if (c.name !== stop) find(c, name, stop, out);
  }
  return out;
}

const bare = (s = "") => s.replace(/[[\]]/g, "");
const number = (n) => (n >= 100 ? String(Math.round(n)) : String(Number(n.toPrecision(3)))).replace(/\B(?=(\d{3})+$)/g, ",");

export function planResults(xml) {
  const root = parseXml(xml);
  const results = [];
  const statements = [...find(root, "StmtSimple"), ...find(root, "StmtCond"), ...find(root, "StmtCursor")];
  for (const s of statements) {
    const plan = s.children.find((c) => c.name === "QueryPlan") ?? find(s, "QueryPlan", "StmtSimple")[0];
    if (!plan) continue;
    const total = Number(s.attrs.StatementSubTreeCost) || Number(find(plan, "RelOp")[0]?.attrs.EstimatedTotalSubtreeCost) || 1;
    const rows = [], marks = [];
    const walk = (node, depth) => {
      const own = find(node, "RelOp", "RelOp");
      const cost = Math.max(0, Number(node.attrs.EstimatedTotalSubtreeCost) - own.reduce((n, c) => n + Number(c.attrs.EstimatedTotalSubtreeCost), 0));
      const object = find(node, "Object", "RelOp")[0]?.attrs;
      const share = Math.round((cost / total) * 100);
      const { PhysicalOp: physical, LogicalOp: logical } = node.attrs;
      rows.push([
        "  ".repeat(depth) + physical + (logical && logical !== physical ? ` (${logical})` : ""), `${share}%`,
        number(Number(node.attrs.EstimateRows) || 0), object ? [bare(object.Schema), bare(object.Table)].filter(Boolean).join(".") : "", bare(object?.Index),
      ]);
      marks.push(share >= 20 ? { kind: "changed", cells: [1] } : { kind: "", cells: [] });
      for (const c of own) walk(c, depth + 1);
    };
    for (const top of find(plan, "RelOp", "RelOp")) walk(top, 0);
    const notes = [];
    for (const g of find(plan, "MissingIndexGroup")) {
      const index = find(g, "MissingIndex")[0];
      if (!index) continue;
      const columns = (usage) => find(index, "ColumnGroup").filter((c) => usage.includes(c.attrs.Usage)).flatMap((c) => find(c, "Column").map((k) => k.attrs.Name));
      const include = columns(["INCLUDE"]);
      notes.push(`An index could help (${Math.round(Number(g.attrs.Impact))}% by the server's estimate): CREATE INDEX IX_name ON ${index.attrs.Schema}.${index.attrs.Table} (${columns(["EQUALITY", "INEQUALITY"]).join(", ")})${include.length ? ` INCLUDE (${include.join(", ")})` : ""}`);
    }
    for (const w of find(plan, "PlanAffectingConvert")) notes.push(`A type conversion gets in the way of ${w.attrs.ConvertIssue === "Seek Plan" ? "an index" : "the estimates"}: ${bare(w.attrs.Expression)}`);
    if (find(plan, "Warnings").some((w) => w.attrs.NoJoinPredicate === "1" || w.attrs.NoJoinPredicate === "true")) notes.push("A join has no condition: every row meets every row.");
    if (rows.length) {
      results.push({
        title: `Plan ${results.length + 1}`, statement: s.attrs.StatementText ?? "", notes, cost: total, count: rows.length, more: false, rows, marks,
        columns: [{ name: "operator", type: "varchar" }, { name: "cost", type: "varchar" }, { name: "rows (estimate)", type: "varchar" }, { name: "table", type: "varchar" }, { name: "index", type: "varchar" }],
      });
    }
  }
  return results;
}
