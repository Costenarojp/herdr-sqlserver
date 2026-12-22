// The database's own description of itself: tables, columns, keys, procedures and their
// parameters. Read once per connection and kept in memory; the explorer, the suggestions,
// the generated scripts and the foreign key links all come from it.

const SEP = "\u001f";
// Names come in more than one collation, which CONCAT refuses to mix.
const text = (part) => (/\.name$|^RTRIM/.test(part) ? `CAST(${part} AS nvarchar(128)) COLLATE DATABASE_DEFAULT` : part);
const join = (...parts) => `CONCAT(${parts.map(text).join(", CHAR(31), ")})`;
const USER = "o.is_ms_shipped = 0 AND o.type IN ('U', 'V', 'P', 'FN', 'IF', 'TF')";

// One column per row: a process that reads thousands of rows pays per cell.
export const CATALOG_SQL = [
  `SELECT ${join("o.object_id", "s.name", "o.name", "RTRIM(o.type)", "ISNULL(OBJECTPROPERTY(o.object_id, 'IsEncrypted'), 0)")}
FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id WHERE ${USER} ORDER BY s.name, o.name`,
  `SELECT ${join("c.object_id", "c.column_id", "c.name", "t.name", "c.max_length", "c.precision", "c.scale", "c.is_nullable", "c.is_identity", "c.is_computed")}
FROM sys.columns c JOIN sys.objects o ON o.object_id = c.object_id JOIN sys.types t ON t.user_type_id = c.user_type_id
WHERE ${USER} ORDER BY c.object_id, c.column_id`,
  `SELECT ${join("i.object_id", "ic.column_id")}
FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id JOIN sys.objects o ON o.object_id = i.object_id
WHERE i.is_primary_key = 1 AND ${USER} ORDER BY i.object_id, ic.key_ordinal`,
  `SELECT ${join("k.constraint_object_id", "f.name", "k.parent_object_id", "k.parent_column_id", "k.referenced_object_id", "k.referenced_column_id")}
FROM sys.foreign_key_columns k JOIN sys.foreign_keys f ON f.object_id = k.constraint_object_id ORDER BY k.constraint_object_id, k.constraint_column_id`,
  `SELECT ${join("p.object_id", "p.parameter_id", "p.name", "t.name", "p.max_length", "p.precision", "p.scale", "p.is_output")}
FROM sys.parameters p JOIN sys.objects o ON o.object_id = p.object_id JOIN sys.types t ON t.user_type_id = p.user_type_id
WHERE ${USER} ORDER BY p.object_id, p.parameter_id`,
].join(";\n");

const KINDS = { U: "table", V: "view", P: "procedure", FN: "function", IF: "table function", TF: "table function" };
export const isRowSource = (o) => o.kind === "table" || o.kind === "view" || o.kind === "table function";

// "decimal(9,2)", "nvarchar(50)", "varchar(max)", as one would write it.
export function typeText(name, length, precision, scale) {
  const n = Number(length);
  if (/^n(var)?char$/i.test(name)) return `${name}(${n < 0 ? "max" : n / 2})`;
  if (/^(var)?(char|binary)$/i.test(name)) return `${name}(${n < 0 ? "max" : n})`;
  if (/^(decimal|numeric)$/i.test(name)) return `${name}(${precision},${scale})`;
  if (/^(datetime2|time|datetimeoffset)$/i.test(name)) return `${name}(${scale})`;
  return name;
}

// From the results of CATALOG_SQL, in its order.
export function buildCatalog(results) {
  const rows = (i) => (results[i]?.rows ?? []).map((r) => r[0].split(SEP));
  const objects = rows(0).map(([id, schema, name, type, encrypted]) => ({
    id, schema, name, kind: KINDS[type] ?? type, encrypted: encrypted === "1", columns: [], params: [], fks: [], referencedBy: [],
  }));
  const byId = new Map(objects.map((o) => [o.id, o]));
  const column = (object, id) => byId.get(object)?.columns.find((c) => c.id === id);
  for (const [object, id, name, type, length, precision, scale, nullable, identity, computed] of rows(1)) {
    byId.get(object)?.columns.push({ id, name, type: typeText(type, length, precision, scale), nullable: nullable === "1", identity: identity === "1", computed: computed === "1", pk: false });
  }
  for (const [object, id] of rows(2)) { const c = column(object, id); if (c) c.pk = true; }
  const keys = new Map();
  for (const [id, name, parent, parentColumn, ref, refColumn] of rows(3)) {
    const from = byId.get(parent), to = byId.get(ref);
    const a = column(parent, parentColumn), b = column(ref, refColumn);
    if (!a || !b) continue;
    if (!keys.has(id)) {
      const fk = { name, from, to, columns: [], refColumns: [] };
      keys.set(id, fk);
      from.fks.push(fk);
      to.referencedBy.push(fk);
    }
    keys.get(id).columns.push(a.name);
    keys.get(id).refColumns.push(b.name);
  }
  for (const [object, id, name, type, length, precision, scale, output] of rows(4)) {
    if (id !== "0") byId.get(object)?.params.push({ name, type: typeText(type, length, precision, scale), output: output === "1" });
  }
  const byName = new Map();
  for (const o of objects) {
    byName.set(`${o.schema}.${o.name}`.toLowerCase(), o);
    const short = o.name.toLowerCase();
    if (!byName.has(short) || o.schema === "dbo") byName.set(short, o);
  }
  return { objects, byName, schemas: [...new Set(objects.map((o) => o.schema))] };
}

// An object by "name", "schema.name" or "database.schema.name" (the database is ignored).
export function findObject(catalog, name) {
  const parts = String(name).toLowerCase().split(".").filter(Boolean);
  return catalog?.byName.get(parts.slice(-2).join(".")) ?? (parts.length === 1 ? catalog?.byName.get(parts[0]) : null) ?? null;
}

// How well a name answers what was typed: 0 no, higher is better.
//   exact, then a prefix, then the start of a word in it ("prod" in Cad_Produto), then anywhere.
export function matchScore(name, typed) {
  if (!typed) return 1;
  const n = name.toLowerCase(), t = typed.toLowerCase();
  if (n === t) return 100;
  if (n.startsWith(t)) return 80;
  const words = name.split(/[_\s.]+|(?<=[a-z0-9])(?=[A-Z])/).map((w) => w.toLowerCase());
  if (words.some((w) => w.startsWith(t))) return 60;
  if (words.map((w) => w[0]).join("").startsWith(t) && t.length > 1) return 45; // "cp" for Cad_Produto
  return t.length > 1 && n.includes(t) ? 30 : 0;
}

// The explorer's search: every word must match the name, or a column's name when `columns`.
export function searchObjects(catalog, text, { kinds = null, limit = 2000 } = {}) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const found = [];
  for (const o of catalog.objects) {
    if (kinds && !kinds.includes(o.kind)) continue;
    let score = 0, column = null;
    if (words.length) {
      const scores = words.map((w) => (w.includes(".") ? (`${o.schema}.${o.name}`.toLowerCase().includes(w.toLowerCase()) ? 70 : 0) : matchScore(o.name, w)));
      score = Math.min(...scores);
      if (!score && words.length === 1) {
        column = o.columns.find((c) => matchScore(c.name, words[0]) >= 80)?.name ?? null;
        if (column) score = 10;
      }
      if (!score) continue;
    }
    found.push({ object: o, score, column });
  }
  if (words.length) found.sort((a, b) => b.score - a.score || a.object.name.length - b.object.name.length || a.object.name.localeCompare(b.object.name));
  return found.slice(0, limit);
}
