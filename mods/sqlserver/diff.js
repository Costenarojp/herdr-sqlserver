// Comparing two sets of rows. The answer is a result like any other, for the same grid, with
// `marks`: per row { kind: "added" | "removed" | "changed", cells: [index of each changed cell] }.

// before and after: rows whose cell `keyOf(row)` names them. A changed row shows "old → new".
export function diffRows(columns, before, after, keyOf) {
  const left = new Map();
  for (const row of before) push(left, keyOf(row), row);
  const rows = [], marks = [];
  let same = 0;
  for (const row of after) {
    const old = left.get(keyOf(row))?.shift();
    if (!old) { rows.push(row); marks.push({ kind: "added", cells: [] }); continue; }
    const cells = row.flatMap((v, i) => (v === old[i] ? [] : [i]));
    if (!cells.length) { same++; continue; }
    rows.push(row.map((v, i) => (cells.includes(i) ? `${old[i] ?? "NULL"} → ${v ?? "NULL"}` : v)));
    marks.push({ kind: "changed", cells });
  }
  for (const list of left.values()) for (const row of list) { rows.push(row); marks.push({ kind: "removed", cells: [] }); }
  return { columns, rows, marks, count: rows.length, more: false, same };
}

function push(map, key, value) {
  if (map.has(key)) map.get(key).push(value);
  else map.set(key, [value]);
}

export const summary = (d) => {
  const n = (kind) => d.marks.filter((m) => m.kind === kind).length;
  const parts = [["added", n("added")], ["changed", n("changed")], ["removed", n("removed")]].filter(([, k]) => k).map(([w, k]) => `${k} ${w}`);
  return parts.join(", ") || "no difference";
};

// What the runner answers for `compare`: a result per table, without the lock key in front.
export function changeResults(changes) {
  const results = [], notes = [];
  if (changes?.error) notes.push(changes.error);
  for (const t of changes?.tables ?? []) {
    if (t.error) { notes.push(`${t.table}: ${t.error}`); continue; }
    if (!t.columns) { notes.push(`${t.table}: changed in so many rows that the server locked the whole table.`); continue; }
    const cut = (rows) => rows.map((r) => r.slice(1));
    const keys = new Map(); // the row's key stays beside its cells
    const tag = (rows) => cut(rows).map((r, i) => { keys.set(r, rows[i][0]); return r; });
    const d = diffRows(t.columns.slice(1), tag(t.before), tag(t.after), (r) => keys.get(r));
    if (t.locked > 200) notes.push(`${t.table}: ${t.locked} rows, the first 200 are shown.`);
    if (d.rows.length) results.push({ ...d, title: `${t.table}: ${summary(d)}`, table: t.table });
  }
  return { results, notes };
}

// A pinned result against another one with the same columns. Rows are matched by the primary key
// when given, else by the first columns that tell every row apart, else by their position.
export function compareResults(pinned, current, keys = []) {
  const names = (r) => r.columns.map((c) => c.name.toLowerCase());
  if (names(pinned).join("\n") !== names(current).join("\n")) return { error: "They don't have the same columns." };
  let key = keys.map((k) => names(current).indexOf(k.toLowerCase()));
  const unique = (list) => [pinned, current].every((r) => new Set(r.rows.map((row) => JSON.stringify(list.map((i) => row[i])))).size === r.rows.length);
  if (!key.length || key.includes(-1) || !unique(key)) {
    key = null;
    for (let n = 1; n <= Math.min(4, current.columns.length) && !key; n++) {
      const list = Array.from({ length: n }, (_, i) => i);
      if (unique(list)) key = list;
    }
  }
  const position = new Map();
  for (const r of [pinned, current]) r.rows.forEach((row, i) => position.set(row, String(i)));
  return diffRows(current.columns, pinned.rows, current.rows, key ? (row) => JSON.stringify(key.map((i) => row[i])) : (row) => position.get(row));
}
