// Sorting, filtering and picking rows of a result, without asking the server again.
import { isNumeric } from "./format.js";

const compareText = (a, b) => { const x = a.toLowerCase(), y = b.toLowerCase(); return x < y ? -1 : x > y ? 1 : 0; };

// Big numbers don't fit a double: when two look equal as numbers, their digits decide.
function compareNumbers(a, b) {
  const d = Number(a) - Number(b);
  if (d || a === b) return d;
  try { const x = BigInt(a), y = BigInt(b); return x < y ? -1 : x > y ? 1 : 0; } catch { return 0; }
}

// The rows to show, as indexes: filtered by text (every word, in any cell; "column:value" in
// one), then sorted. NULLs come first, as in SQL Server. Kept until something changes.
export function visibleRows(result) {
  const { filter = "", sort = null } = result;
  const key = `${filter}\n${sort?.column}\n${sort?.descending}`;
  if (result.view?.key === key) return result.view.rows;
  let rows = result.rows.map((_r, i) => i);
  const names = result.columns.map((c) => c.name.toLowerCase());
  for (const word of filter.toLowerCase().split(/\s+/).filter(Boolean)) {
    const [, name, value] = /^([^:]+):(.*)$/.exec(word) ?? [];
    const column = name ? names.indexOf(name) : -1;
    const has = (v, text) => (v === null ? text === "null" : v.toLowerCase().includes(text));
    rows = rows.filter((i) => (column >= 0 ? has(result.rows[i][column], value) : result.rows[i].some((v) => has(v, word))));
  }
  if (sort) {
    const c = sort.column, compare = isNumeric(result.columns[c]) ? compareNumbers : compareText, way = sort.descending ? -1 : 1;
    rows.sort((x, y) => {
      const a = result.rows[x][c], b = result.rows[y][c];
      if (a === null || b === null) return (a === b ? x - y : a === null ? -1 : 1) * (a === b ? 1 : way);
      return compare(a, b) * way || x - y;
    });
  }
  result.view = { key, rows };
  return rows;
}

// Ascending, descending, then back to the server's order.
export function nextSort(sort, column) {
  if (sort?.column !== column) return { column, descending: false };
  return sort.descending ? null : { column, descending: true };
}

// What a copy or the agent takes: the picked rows, else the ones shown.
export function takenRows(result) {
  const shown = visibleRows(result);
  const picked = result.picked?.size ? shown.filter((i) => result.picked.has(i)) : shown;
  const rows = picked.map((i) => result.rows[i]);
  const all = rows.length === result.rows.length;
  return { ...result, rows, count: all ? result.count : rows.length, more: all && result.more, view: null };
}
