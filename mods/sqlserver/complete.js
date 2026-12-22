// What to suggest at the cursor: keywords, tables, columns (through their aliases), join
// conditions from the foreign keys, procedures with their parameters, variables.
import { tokenize, statements, statementAt, splitBatches } from "./sql.js";
import { findObject, isRowSource, matchScore } from "./catalog.js";
import { quoteName, objectName, execScript } from "./script.js";

const KEYWORDS = `SELECT FROM WHERE JOIN|INNER JOIN|LEFT JOIN|RIGHT JOIN|FULL JOIN|CROSS JOIN|CROSS APPLY|OUTER APPLY|ON|AND|OR|NOT|IN|EXISTS|BETWEEN|LIKE|IS NULL|IS NOT NULL|NULL|
AS|DISTINCT|TOP|GROUP BY|ORDER BY|HAVING|ASC|DESC|UNION ALL|UNION|EXCEPT|INTERSECT|CASE|WHEN|THEN|ELSE|END|WITH|OVER|PARTITION BY|OFFSET|ROWS|FETCH NEXT|ONLY|
WITH (NOLOCK)|INSERT INTO|VALUES|UPDATE|SET|DELETE FROM|OUTPUT|INSERTED|DELETED|MERGE|USING|MATCHED|INTO|DECLARE|EXEC|BEGIN|IF|WHILE|RETURN|PRINT|RAISERROR|THROW|BEGIN TRY|
END TRY|BEGIN CATCH|END CATCH|BEGIN TRANSACTION|COMMIT|ROLLBACK|CREATE TABLE|CREATE OR ALTER|ALTER TABLE|DROP TABLE IF EXISTS|TRUNCATE TABLE|GO|SET NOCOUNT ON|FOR JSON PATH|FOR XML PATH|OPTION`
  .replace("SELECT FROM WHERE JOIN", "SELECT|FROM|WHERE|JOIN").split("|").map((k) => k.trim());
const COMMON = new Set(["SELECT", "FROM", "WHERE", "INNER JOIN", "LEFT JOIN", "ORDER BY", "GROUP BY", "AND", "OR", "ON", "AS", "IN", "IS NULL", "NOT"]);
const STARTERS = ["SELECT", "INSERT INTO", "UPDATE", "DELETE FROM", "EXEC", "DECLARE", "WITH", "MERGE", "IF", "BEGIN", "CREATE TABLE", "CREATE OR ALTER", "ALTER TABLE", "DROP TABLE IF EXISTS", "TRUNCATE TABLE", "SET", "PRINT", "WHILE", "GO"];
const SIGNATURES = {
  ISNULL: "value, replacement", COALESCE: "a, b, ...", NULLIF: "a, b", CAST: "value AS type", CONVERT: "type, value, style", TRY_CAST: "value AS type", TRY_CONVERT: "type, value", FORMAT: "value, format",
  COUNT: "*", SUM: "value", AVG: "value", MIN: "value", MAX: "value", STRING_AGG: "value, separator", ROW_NUMBER: "", RANK: "", DENSE_RANK: "", LAG: "value", LEAD: "value", FIRST_VALUE: "value", LAST_VALUE: "value",
  GETDATE: "", SYSDATETIME: "", DATEADD: "part, number, date", DATEDIFF: "part, start, end", DATEPART: "part, date", DATENAME: "part, date", EOMONTH: "date", YEAR: "date", MONTH: "date", DAY: "date", DATEFROMPARTS: "year, month, day",
  LEN: "text", DATALENGTH: "value", LEFT: "text, length", RIGHT: "text, length", SUBSTRING: "text, start, length", CHARINDEX: "find, text", REPLACE: "text, old, new", LTRIM: "text", RTRIM: "text", TRIM: "text", UPPER: "text", LOWER: "text", CONCAT: "a, b, ...", REPLICATE: "text, times", STUFF: "text, start, length, new", STRING_SPLIT: "text, separator",
  ROUND: "value, decimals", ABS: "value", CEILING: "value", FLOOR: "value", IIF: "condition, yes, no", CHOOSE: "index, a, b", OBJECT_ID: "name", OBJECT_NAME: "id", SCOPE_IDENTITY: "", ERROR_MESSAGE: "", NEWID: "", JSON_VALUE: "json, path", JSON_QUERY: "json, path", OPENJSON: "json",
};
const TYPES = ["int", "bigint", "smallint", "tinyint", "bit", "decimal(18,2)", "numeric(18,2)", "money", "float", "varchar(50)", "nvarchar(50)", "varchar(max)", "nvarchar(max)", "char(1)", "date", "datetime", "datetime2", "time", "uniqueidentifier", "varbinary(max)"];
const NOT_ALIAS = new Set("ON WHERE JOIN INNER LEFT RIGHT FULL CROSS OUTER GROUP ORDER HAVING UNION EXCEPT INTERSECT SET VALUES SELECT WITH AS OPTION FOR USING WHEN OUTPUT FROM INTO DEFAULT EXEC EXECUTE PIVOT UNPIVOT APPLY TABLESAMPLE GO IF ELSE BEGIN END WINDOW OFFSET INSERT UPDATE DELETE MERGE DECLARE PRINT RETURN AND OR NOT".split(" "));
const CLAUSES = new Set("SELECT FROM WHERE JOIN APPLY ON GROUP ORDER HAVING INTO UPDATE SET VALUES EXEC EXECUTE USING MERGE TABLE DELETE INSERT DECLARE TOP WHEN THEN ELSE CASE AND OR BY WITH AS OUTPUT RETURN PRINT IF WHILE IN LIKE BETWEEN OPTION".split(" "));

const isName = (t) => t?.type === "word" || t?.type === "name";
const depths = (tokens) => { let d = 0; return tokens.map((t) => { if (t.text === ")") d--; const at = d; if (t.text === "(") d++; return at; }); };

// The index after the parenthesis that closes the one at i.
function closing(tokens, i) {
  let depth = 0;
  for (; i < tokens.length; i++) {
    if (tokens[i].text === "(") depth++;
    else if (tokens[i].text === ")" && --depth === 0) return i;
  }
  return tokens.length;
}

function readName(tokens, i) {
  const parts = [];
  while (isName(tokens[i])) {
    parts.push(tokens[i].text);
    i++;
    if (tokens[i]?.text !== ".") break;
    i++;
    while (tokens[i]?.text === ".") i++; // db..table
  }
  return { name: parts.join("."), next: i };
}

// The names a select list gives its columns: aliases, or the last part of a plain name.
function selectColumns(tokens) {
  let i = tokens.findIndex((t) => t.upper === "SELECT");
  if (i < 0) return [];
  const columns = [];
  let item = [];
  const flush = () => {
    const last = item.at(-1);
    if (item.length > 1 && item[1].text === "=" && isName(item[0])) columns.push(item[0].text);
    else if (isName(last) && !(last.upper === "END" && item.length > 1)) columns.push(last.text);
    item = [];
  };
  for (i++; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.text === "(") { const end = closing(tokens, i); item.push({ type: "group", text: "()" }); i = end; continue; }
    if (t.text === ")" || ["FROM", "INTO", "UNION", "WHERE"].includes(t.upper)) break;
    if (["DISTINCT", "ALL"].includes(t.upper) && !item.length) continue;
    if (t.upper === "TOP" && !item.length) { if (tokens[i + 1]?.text !== "(") i++; else i = closing(tokens, i + 1); continue; }
    if (t.text === ",") flush();
    else item.push(t);
  }
  flush();
  return columns.map((name) => ({ name, type: "" }));
}

// "(id int, name varchar(20))" → its columns.
function definedColumns(tokens, open) {
  const end = closing(tokens, open);
  const columns = [];
  let start = true, depth = 0;
  for (let i = open + 1; i < end; i++) {
    const t = tokens[i];
    if (start && isName(t) && !["PRIMARY", "CONSTRAINT", "UNIQUE", "CHECK", "INDEX", "FOREIGN"].includes(t.upper)) columns.push({ name: t.text, type: tokens[i + 1]?.text ?? "" });
    start = false;
    if (t.text === "(") depth++;
    else if (t.text === ")") depth--;
    else if (t.text === "," && !depth) start = true;
  }
  return columns;
}

// Temporary tables, table variables and CTEs defined in the tokens: Map(lower name → columns).
function localTables(tokens) {
  const local = new Map();
  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i].upper;
    if (w === "TABLE" && tokens[i - 1]?.upper === "CREATE" && tokens[i + 1]?.text.startsWith("#") && tokens[i + 2]?.text === "(") local.set(tokens[i + 1].text.toLowerCase(), definedColumns(tokens, i + 2));
    if (w === "TABLE" && tokens[i - 1]?.text.startsWith("@") && tokens[i + 1]?.text === "(") local.set(tokens[i - 1].text.toLowerCase(), definedColumns(tokens, i + 1));
    if (w === "INTO" && tokens[i + 1]?.text.startsWith("#")) {
      let from = i;
      for (let depth = 0; from >= 0; from--) {
        if (tokens[from].text === ")") depth++;
        else if (tokens[from].text === "(") depth--;
        else if (!depth && tokens[from].upper === "SELECT") break;
        else if (!depth && tokens[from].upper === "INSERT") { from = -1; break; }
      }
      if (from >= 0) local.set(tokens[i + 1].text.toLowerCase(), selectColumns(tokens.slice(from, i)));
    }
    // WITH a AS (...), b (x, y) AS (...)
    if (isName(tokens[i]) && !NOT_ALIAS.has(w) && (tokens[i - 1]?.upper === "WITH" || (tokens[i - 1]?.text === "," && tokens[i - 2]?.text === ")"))) {
      let at = i + 1, columns = null;
      if (tokens[at]?.text === "(") { const end = closing(tokens, at); columns = tokens.slice(at + 1, end).filter(isName).map((t) => ({ name: t.text, type: "" })); at = end + 1; }
      if (tokens[at]?.upper === "AS" && tokens[at + 1]?.text === "(") local.set(tokens[i].text.toLowerCase(), columns ?? selectColumns(tokens.slice(at + 2, closing(tokens, at + 1))));
    }
  }
  return local;
}

// The tables a statement uses: [{alias, name, object, columns, start, depth}].
export function tableRefs(tokens, catalog, local = new Map()) {
  const refs = [];
  const depth = depths(tokens);
  const read = (i) => {
    let name = "", next, columns = null, object = null;
    if (tokens[i]?.text === "(") {
      next = closing(tokens, i);
      if (!["SELECT", "VALUES"].includes(tokens[i + 1]?.upper)) return next + 1;
      columns = selectColumns(tokens.slice(i + 1, next));
      next++;
    } else {
      ({ name, next } = readName(tokens, i));
      if (!name || NOT_ALIAS.has(tokens[i].upper)) return i + 1;
      columns = local.get(name.toLowerCase()) ?? null;
      object = columns ? null : findObject(catalog, name);
      if (tokens[next]?.text === "(" && object?.kind === "table function") next = closing(tokens, next) + 1;
    }
    if (tokens[next]?.upper === "AS") next++;
    let alias = null;
    if (isName(tokens[next]) && !(tokens[next].type === "word" && NOT_ALIAS.has(tokens[next].upper))) alias = tokens[next++].text;
    if (tokens[next]?.text === "(" && alias && !name) { // (VALUES ...) v (a, b)
      const end = closing(tokens, next);
      columns = tokens.slice(next + 1, end).filter(isName).map((t) => ({ name: t.text, type: "" }));
      next = end + 1;
    }
    refs.push({ alias, name, object, columns: columns ?? object?.columns ?? [], start: tokens[i].start, depth: depth[i] });
    if (tokens[next]?.upper === "WITH" && tokens[next + 1]?.text === "(") next = closing(tokens, next + 1) + 1;
    return next;
  };
  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i].upper;
    if (!["FROM", "JOIN", "APPLY", "UPDATE", "INTO", "USING", "MERGE", "DELETE"].includes(w) || tokens[i - 1]?.text === ".") continue;
    if (w === "DELETE" && tokens[i + 1]?.upper === "FROM") continue;
    if (w === "MERGE" && tokens[i + 1]?.upper === "INTO") continue;
    let next = read(i + 1);
    while (w === "FROM" && tokens[next]?.text === ",") next = read(next + 1);
  }
  // "UPDATE p SET ... FROM dbo.Product p": the target is the alias, not another table.
  return refs.filter((r) => r.object || r.columns.length || !refs.some((o) => o !== r && o.alias?.toLowerCase() === r.name.toLowerCase()));
}

const label = (ref) => quoteName(ref.alias ?? ref.name.split(".").pop());

// ON conditions that the foreign keys give between `ref` and the tables before it.
function joinConditions(ref, others) {
  const found = [];
  const pair = (a, b, fk, columns, refColumns) => found.push({
    text: columns.map((c, i) => `${label(b)}.${quoteName(refColumns[i])} = ${label(a)}.${quoteName(c)}`).join(" AND "), fk,
  });
  for (const other of others) {
    if (!ref.object || !other.object) continue;
    for (const fk of ref.object.fks) if (fk.to === other.object) pair(ref, other, fk, fk.columns, fk.refColumns);
    for (const fk of ref.object.referencedBy) if (fk.from === other.object && fk.to !== fk.from) pair(ref, other, fk, fk.refColumns, fk.columns);
  }
  if (found.length) return found;
  // No foreign key between them: the columns of one's primary key that the other also has.
  for (const other of [...others].reverse()) {
    for (const [a, b] of [[ref, other], [other, ref]]) {
      const keys = a.columns.filter((c) => c.pk && !/^id$/i.test(c.name));
      const twins = keys.map((k) => b.columns.find((c) => c.name.toLowerCase() === k.name.toLowerCase()));
      if (!keys.length || twins.includes(undefined)) continue;
      const mine = a === ref ? keys : twins, theirs = a === ref ? twins : keys;
      const text = mine.map((c, i) => `${label(other)}.${quoteName(theirs[i].name)} = ${label(ref)}.${quoteName(c.name)}`).join(" AND ");
      if (!found.some((x) => x.text === text)) found.push({ text, fk: null });
    }
  }
  return found;
}

// A short alias from a name's initials ("Cad_Formula_Mestre" → "CFM"), free among the taken ones.
export function aliasFor(name, taken) {
  const words = name.split(/[_\s]+|(?<=[a-z0-9])(?=[A-Z])/).filter(Boolean);
  const base = (words.map((w) => w[0]).join("").replace(/[^\p{L}]/gu, "") || "T").toUpperCase();
  const cased = (alias) => (name === name.toLowerCase() ? alias.toLowerCase() : alias);
  const used = new Set(taken.map((t) => t.toUpperCase()));
  if (!used.has(base) && !NOT_ALIAS.has(base) && !["AS", "IN", "IS", "BY", "TO", "OF"].includes(base)) return cased(base);
  for (let n = 2; ; n++) if (!used.has(base + n)) return cased(base + n);
}

// { from, to, typed, items: [{ label, insert, detail, kind }] } or null. `manual`: asked for with
// Ctrl+Space, so an empty start is fine anywhere.
export function complete(text, offset, catalog, { manual = false, limit = 60 } = {}) {
  const all = tokenize(text, { comments: true });
  const inside = all.find((t) => offset > t.start && (offset < t.end || (offset === t.end && ((t.type === "comment" && (t.open || t.text.startsWith("--"))) || (t.type === "string" && !(t.text.length > 1 && t.text.endsWith("'")))))) && (t.type === "comment" || t.type === "string"));
  if (inside) return null;

  const bracket = /\[([^\]\r\n]*)$/.exec(text.slice(0, offset));
  const typed = bracket ? bracket[1] : /[\p{L}\p{N}_@#$]*$/u.exec(text.slice(0, offset))[0];
  const from = offset - typed.length - (bracket ? 1 : 0);
  if (/^\d/.test(typed)) return null;
  let to = offset;
  if (bracket) { if (text[offset] === "]") to++; }
  else to += /^[\p{L}\p{N}_@#$]*/u.exec(text.slice(offset))[0].length;

  // Everything is read without the word being typed (nor its "c."), which isn't a name yet.
  const lead = /((?:(?:\[[^\]]*\]|[\p{L}_@#$][\p{L}\p{N}_@#$]*)\s*\.\s*)+)$/u.exec(text.slice(0, from));
  const start = from - (lead?.[0].length ?? 0);
  const clean = text.slice(0, start) + " ".repeat(to - start) + text.slice(to);
  const qualifier = lead ? tokenize(lead[1]).filter(isName).map((t) => t.text).join(".") : "";

  const statement = statementAround(clean, start);
  const tokens = statement.tokens;
  const before = tokens.filter((t) => t.end <= start);
  const batchTokens = batchAround(clean, from);
  const local = localTables(batchTokens);
  const refs = tableRefs(tokens, catalog, local);

  const lower = typed ? typed === typed.toLowerCase() && /[a-z]/.test(typed) : /^[a-z]+$/.test(before.findLast((t) => t.type === "word" && CLAUSES.has(t.upper))?.text ?? "");
  const word = (k) => (lower ? k.toLowerCase() : k);
  const items = [];
  const add = (label, insert, detail, kind, boost = 0, match = label) => {
    const score = matchScore(match, typed);
    if (score) items.push({ label, insert, detail, kind, score: score + boost });
  };
  const keywords = (list, boost = 0) => { for (const k of list) add(word(k), word(k), "", "keyword", boost + (COMMON.has(k) ? 4 : 0)); };
  const columnsOf = (ref, prefix, boost) => {
    for (const c of ref.columns) add(c.name, prefix + quoteName(c.name), [c.pk ? "PK" : "", c.type, prefix ? prefix.slice(0, -1) : ""].filter(Boolean).join(" · "), "column", boost + (c.pk ? 1 : 0));
  };
  const objects = (test, boost, insert = objectName) => {
    for (const o of catalog?.objects ?? []) if (test(o)) add(o.name, insert(o), `${o.schema} · ${o.kind}`, o.kind, boost + (o.kind === "table" ? 1 : 0));
  };

  const previous = before.at(-1);
  const depth = depths(before);
  const now = (() => { let d = 0; for (const t of before) { if (t.text === "(") d++; else if (t.text === ")") d--; } return d; })();
  // The clause the cursor is in: the last clause word at this depth, or around it.
  let clause = "", clauseAt = -1;
  for (let i = before.length - 1, d = now; i >= 0; i--) {
    if (depth[i] > d) continue;
    d = Math.min(d, depth[i]);
    if (before[i].type === "word" && CLAUSES.has(before[i].upper) && before[i - 1]?.text !== ".") { clause = before[i].upper; clauseAt = i; break; }
  }
  const sinceClause = before.slice(clauseAt + 1);

  if (qualifier) {
    const q = qualifier.toLowerCase();
    const ref = refs.filter((r) => (r.alias ?? "").toLowerCase() === q).at(-1)
      ?? refs.find((r) => r.name && (r.name.toLowerCase() === q || r.name.toLowerCase().split(".").pop() === q));
    if (ref) columnsOf(ref, "", 10);
    else if (catalog) {
      const schema = catalog.schemas.find((s) => s.toLowerCase() === q.split(".").pop());
      if (schema) objects((o) => o.schema === schema && (["EXEC", "EXECUTE"].includes(clause) ? o.kind === "procedure" : !["FROM", "JOIN", "UPDATE", "INTO", "TABLE"].includes(clause) || isRowSource(o)), 10, (o) => quoteName(o.name));
      else { const o = findObject(catalog, q); if (o) columnsOf({ columns: o.columns }, "", 10); }
    }
    return finish();
  }

  if (typed.startsWith("@") || (["EXEC", "EXECUTE"].includes(clause) && sinceClause.length)) {
    if (["EXEC", "EXECUTE"].includes(clause)) {
      const proc = procedureOf(sinceClause, catalog);
      const used = new Set(sinceClause.filter((t) => t.text.startsWith("@")).map((t) => t.text.toLowerCase()));
      const value = previous?.text === "=";
      if (proc && !value) for (const p of proc.params) if (!used.has(p.name.toLowerCase())) add(p.name, `${p.name} = `, `${p.type}${p.output ? " · output" : ""}`, "parameter", 20);
      if (!typed.startsWith("@")) return finish();
    }
    for (const v of variables(batchTokens)) add(v.name, v.name, v.type, "variable", 10);
    return finish();
  }

  const starting = !before.length || (previous.text === ";" || ["BEGIN", "ELSE", "TRY", "CATCH"].includes(previous.upper));
  if (starting) {
    if (!typed && !manual) return null;
    keywords(STARTERS, 10);
    add("SELECT TOP 100", `${word("SELECT")} ${word("TOP")} (100) * ${word("FROM")} `, "* FROM ...", "snippet", 9);
    return finish();
  }

  const isTablePlace = (["FROM", "JOIN", "APPLY", "USING", "TABLE", "MERGE"].includes(clause) || (clause === "INTO") || clause === "UPDATE" || (clause === "DELETE"))
    && (!sinceClause.length || (clause === "FROM" && previous.text === ","));
  if (isTablePlace) {
    const earlier = refs.filter((r) => r.start < from);
    if (clause === "JOIN") {
      // Tables the foreign keys tie to the ones already here, with their ON.
      const taken = earlier.map((r) => r.alias ?? r.name.split(".").pop());
      const seen = new Set();
      for (const r of earlier) {
        if (!r.object) continue;
        const related = [...r.object.fks.map((fk) => ({ to: fk.to, fk })), ...r.object.referencedBy.map((fk) => ({ to: fk.from, fk }))];
        for (const { to: table, fk } of related) {
          const joined = { object: table, alias: aliasFor(table.name, taken), name: table.name };
          const on = joinConditions(joined, [r]).find((c) => c.fk === fk)?.text;
          if (!on || seen.has(table.id + on)) continue;
          seen.add(table.id + on);
          add(`${table.name} ${word("ON")} ${on}`, `${objectName(table)} ${joined.alias} ${word("ON")} ${on}`, "foreign key", "join", fk.from === r.object ? 15 : 12, table.name);
        }
      }
    }
    for (const [name] of local) add(name, name, "defined here", "table", 12);
    objects(isRowSource, 5);
    if (clause === "UPDATE" || clause === "DELETE") for (const r of refs) if (r.alias) add(r.alias, r.alias, r.name, "alias", 14);
    keywords(clause === "FROM" || clause === "INTO" ? [] : clause === "UPDATE" ? ["TOP", "STATISTICS"] : clause === "DELETE" ? ["FROM", "TOP"] : [], 0);
    return finish();
  }
  if (["EXEC", "EXECUTE"].includes(clause)) {
    for (const o of catalog?.objects ?? []) {
      if (o.kind !== "procedure") continue;
      add(o.name, objectName(o), `${o.schema} · procedure`, "procedure", 6);
      if (o.params.length) add(`${o.name} @…`, execScript(o).replace(/^EXEC /, ""), `with its ${o.params.length} parameters`, "snippet", 5, o.name);
    }
    return finish();
  }
  if (clause === "DECLARE" && previous.text.startsWith("@")) { for (const t of ["TABLE", ...TYPES]) add(t, t, "", "type", 5); return finish(); }
  if (clause === "DECLARE") return manual || typed ? finish() : null;
  if (["GROUP", "ORDER"].includes(previous.upper) || (previous.upper === "PARTITION")) { keywords(["BY"], 20); return finish(); }

  // After AS comes a name of the person's own, or a type inside CAST.
  if (previous.upper === "AS") {
    const open = before.findLastIndex((t, i) => t.text === "(" && depth[i] === now - 1);
    if (/^(TRY_)?CAST$/.test(before[open - 1]?.upper ?? "")) { for (const t of TYPES) add(t, t, "", "type", 5); return finish(); }
    return manual ? finish() : null;
  }
  // After a whole name or value, a new word is an alias being named or an operator: no columns,
  // and Enter stays a line break ("soft").
  const topCount = before.at(-2)?.upper === "TOP" || (previous.text === ")" && before.findLast((t, i) => depth[i] < depth[before.length - 1] || (depth[i] === now && t.text !== "(" && t.text !== ")"))?.upper === "TOP");
  if (!topCount && (previous.text === ")" || ["number", "string"].includes(previous.type) || (isName(previous) && !KEYWORDS.some((k) => k.split(" ").includes(previous.upper))))) {
    keywords(KEYWORDS, 3);
    const list = finish();
    return list && { ...list, soft: true };
  }

  if (clause === "ON" && !sinceClause.length) {
    const earlier = refs.filter((r) => r.start < from);
    const joined = earlier.at(-1);
    if (joined) for (const c of joinConditions(joined, earlier.slice(0, -1))) add(c.text, c.text, c.fk ? "foreign key" : "same key column", "join", 40, c.text);
  }

  // INSERT INTO t (...): the target's columns alone. Same for SET in an UPDATE.
  const insertAt = before.findIndex((t) => t.upper === "INSERT");
  const target = refs[0];
  if (insertAt >= 0 && now === 1 && clause === "INTO" && target) {
    const used = new Set(before.slice(insertAt).filter(isName).map((t) => t.text.toLowerCase()));
    const free = target.columns.filter((c) => !c.computed && !c.identity && !used.has(c.name.toLowerCase()));
    if (previous.text === "(" && free.length > 1) add("all columns", free.map((c) => quoteName(c.name)).join(", "), `${free.length} columns`, "snippet", 30, typed || "all columns");
    for (const c of free) add(c.name, quoteName(c.name), c.type, "column", 10);
    return finish();
  }

  if ((clause !== "TOP" || topCount) && !(clause === "AS" && !sinceClause.length)) {
    // Columns of the tables around: this depth first. With more than one table, through its alias.
    const near = refs.filter((r) => r.depth <= now);
    const many = near.length > 1;
    const assigning = clause === "SET" && (!sinceClause.length || previous.text === ",");
    for (const r of near) columnsOf(r, many && !assigning ? `${label(r)}.` : r.alias && !assigning && clause !== "SET" ? `${label(r)}.` : "", 10);
    for (const r of near) if (r.alias) add(r.alias, r.alias, r.name || "subquery", "alias", 8);
    if (previous.upper === "SELECT" && !typed && near.length) add("*", "*", "every column", "snippet", 30, "");
    for (const [name, args] of Object.entries(SIGNATURES)) add(name, `${name}(${args === "" || args === "*" ? `${args})` : ""}`, `(${args})`, "function", 0);
    for (const o of catalog?.objects ?? []) if (o.kind === "function") add(o.name, `${objectName(o)}(`, `${o.schema} · function`, "function", -5);
    for (const v of typed ? variables(batchTokens) : []) add(v.name, v.name, v.type, "variable", 0);
  }
  keywords(KEYWORDS, 3);
  return finish();

  function finish() {
    // On its own, a list with nothing typed only opens where it says something useful.
    const useful = qualifier || isUsefulEmpty();
    if (!typed && !bracket && !manual && !useful) return null;
    const seen = new Set();
    const shown = items
      // With nothing typed they keep their own order: a table's columns as the table has them.
      .sort((a, b) => b.score - a.score || (typed ? a.label.length - b.label.length || a.label.localeCompare(b.label) : 0))
      .filter((i) => { const key = `${i.label}|${i.insert}`; if (seen.has(key)) return false; seen.add(key); return true; })
      .slice(0, limit);
    // Nothing left to complete: the word is already one of them, whole.
    if (!shown.length || (!manual && typed && shown[0].insert.toLowerCase() === typed.toLowerCase() && !shown.some((i) => i !== shown[0] && i.score >= 80))) return null;
    return { from, to, typed, items: shown };
  }
  function isUsefulEmpty() {
    if (!/\s$|\($|,$/.test(text.slice(0, from)) || /\n[ \t]*$/.test(text.slice(0, from))) return false;
    return (!sinceClause.length && ["FROM", "JOIN", "ON", "EXEC", "EXECUTE", "INTO", "UPDATE", "SET", "TABLE", "APPLY"].includes(clause) && before.at(-1)?.upper === clause) || (clause === "INTO" && now === 1 && ["(", ","].includes(previous?.text));
  }
}

// The statement being written. A half-written one may not be seen as such yet, so a word at the
// end still belongs to the statement right above it, unless a blank line or a ; separates them.
function statementAround(text, offset) {
  const found = statements(text).find((s) => offset >= s.start && offset <= s.end);
  if (found) return found;
  const before = statements(text).filter((s) => s.end <= offset).at(-1);
  if (!before || before.tokens.at(-1).text === ";" || /\n\s*\n/.test(text.slice(before.end, offset)) || /^\s*GO\b/im.test(text.slice(before.end, offset))) return { tokens: [] };
  return before;
}

function batchAround(text, offset) {
  const line = text.slice(0, offset).split("\n").length;
  const batch = splitBatches(text).filter((b) => b.line <= line).at(-1);
  return tokenize(batch?.sql ?? "");
}

function variables(tokens) {
  const found = new Map();
  let declaring = false, depth = 0;
  tokens.forEach((t, i) => {
    if (t.text === "(") depth++;
    if (t.text === ")") depth--;
    if (t.upper === "DECLARE") declaring = true;
    else if (declaring && t.type === "word" && t.text.startsWith("@") && !depth && (tokens[i - 1].upper === "DECLARE" || tokens[i - 1].text === ",")) found.set(t.text.toLowerCase(), { name: t.text, type: tokens[i + 1]?.upper === "AS" ? tokens[i + 2]?.text ?? "" : tokens[i + 1]?.text ?? "" });
    else if (t.text === ";" || ["SELECT", "SET", "EXEC", "INSERT", "UPDATE", "DELETE", "IF"].includes(t.upper)) declaring = false;
  });
  return [...found.values()];
}

function procedureOf(tokens, catalog) {
  let i = 0;
  if (tokens[0]?.text.startsWith("@") && tokens[1]?.text === "=") i = 2;
  const o = findObject(catalog, readName(tokens, i).name);
  return o?.kind === "procedure" ? o : null;
}

// For each column of a result, the foreign key it carries, going by its name and the tables of
// the query: [{ fk, columns: [index in the result of each key column] } | null].
export function resultLinks(sql, columns, catalog) {
  if (!catalog) return columns.map(() => null);
  const tokens = tokenize(sql);
  const refs = tableRefs(tokens, catalog, localTables(tokens)).filter((r) => r.object);
  const index = new Map();
  columns.forEach((c, i) => { const k = c.name.toLowerCase(); index.set(k, index.has(k) ? -1 : i); });
  return columns.map((c) => {
    for (const r of refs) {
      for (const fk of r.object.fks) {
        if (!fk.columns.some((k) => k.toLowerCase() === c.name.toLowerCase())) continue;
        const at = fk.columns.map((k) => index.get(k.toLowerCase()) ?? -1);
        if (at.every((i) => i >= 0)) return { fk, columns: at };
      }
    }
    return null;
  });
}

// The primary key of the one table a query reads, to tell its rows apart. [] when there are more.
export function primaryKeyOf(sql, catalog) {
  if (!catalog) return [];
  const tokens = tokenize(sql);
  const refs = tableRefs(tokens, catalog, localTables(tokens));
  return refs.length === 1 ? refs[0].columns.filter((c) => c.pk).map((c) => c.name) : [];
}
