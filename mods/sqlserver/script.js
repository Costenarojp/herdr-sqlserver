// T-SQL written from the catalog or from a result.
import { tokenize } from "./sql.js";
import { isNumeric } from "./format.js";

const PLAIN = /^[\p{L}_#@][\p{L}\p{N}_@#$]*$/u;
const RESERVED = new Set(`ADD ALL ALTER AND ANY AS ASC AUTHORIZATION BACKUP BEGIN BETWEEN BREAK BROWSE BULK BY CASCADE CASE CHECK CHECKPOINT CLOSE CLUSTERED COALESCE COLLATE COLUMN COMMIT
COMPUTE CONSTRAINT CONTAINS CONTINUE CONVERT CREATE CROSS CURRENT CURSOR DATABASE DBCC DEALLOCATE DECLARE DEFAULT DELETE DENY DESC DISK DISTINCT DOUBLE DROP DUMP ELSE END ERRLVL ESCAPE EXCEPT EXEC
EXECUTE EXISTS EXIT EXTERNAL FETCH FILE FILLFACTOR FOR FOREIGN FREETEXT FROM FULL FUNCTION GOTO GRANT GROUP HAVING HOLDLOCK IDENTITY IF IN INDEX INNER INSERT INTERSECT INTO IS JOIN KEY KILL LEFT LIKE
LINENO LOAD MERGE NATIONAL NOCHECK NONCLUSTERED NOT NULL NULLIF OF OFF OFFSETS ON OPEN OPTION OR ORDER OUTER OVER PERCENT PIVOT PLAN PRIMARY PRINT PROC PROCEDURE PUBLIC RAISERROR READ RECONFIGURE
REFERENCES REPLICATION RESTORE RESTRICT RETURN REVERT REVOKE RIGHT ROLLBACK ROWCOUNT RULE SAVE SCHEMA SELECT SET SHUTDOWN SOME STATISTICS TABLE THEN TO TOP TRAN TRANSACTION TRIGGER TRUNCATE UNION UNIQUE
UNPIVOT UPDATE USE USER VALUES VARYING VIEW WAITFOR WHEN WHERE WHILE WITH`.split(/\s+/));

export const quoteName = (name) => (PLAIN.test(name) && !RESERVED.has(name.toUpperCase()) ? name : `[${name.replace(/]/g, "]]")}]`);
export const objectName = (o) => `${quoteName(o.schema)}.${quoteName(o.name)}`;

// A value as T-SQL, given its column.
export function literal(value, column) {
  if (value === null) return "NULL";
  if (isNumeric(column) || /^bit$/i.test(column.type)) return value;
  if (/binary|image|timestamp|rowversion/i.test(column.type) && /^0x[0-9a-f]*$/i.test(value)) return value;
  // yyyy-MM-ddTHH:mm:ss reads the same whatever the session's DATEFORMAT; with a space, datetime doesn't.
  if (/^(small)?datetime$/i.test(column.type)) return `'${value.replace(" ", "T").replace(/(\.\d{3})\d+$/, "$1")}'`;
  const text = value.replace(/'/g, "''");
  return /^(char|varchar|text|date|time|datetime2|datetimeoffset|uniqueidentifier)$/i.test(column.type) ? `'${text}'` : `N'${text}'`;
}

export const selectTop = (o, n = 100) => `SELECT TOP (${n}) *\nFROM ${objectName(o)}${o.kind === "table function" ? `(${o.params.map((p) => `/* ${p.name} ${p.type} */ NULL`).join(", ")})` : ""};`;
export const selectColumnsScript = (o) => `SELECT ${o.columns.map((c) => quoteName(c.name)).join(",\n       ")}\nFROM ${objectName(o)};`;

// A call with every parameter, a comment saying its type. Output ones get a variable and are shown after.
export function execScript(o, defaults = {}) {
  if (o.kind === "function") return `SELECT ${objectName(o)}(${o.params.map((p) => `/* ${p.name} ${p.type} */ NULL`).join(", ")}) AS result;`;
  if (!o.params.length) return `EXEC ${objectName(o)};`;
  const outputs = o.params.filter((p) => p.output);
  const width = Math.max(...o.params.map((p) => p.name.length));
  const lines = o.params.map((p, i) => {
    const known = defaults[p.name.toLowerCase()];
    const value = p.output ? `${p.name} OUTPUT` : known ?? "NULL";
    return `    ${p.name.padEnd(width)} = ${value}${i < o.params.length - 1 ? "," : ""} -- ${p.type}${known !== undefined && !p.output ? ", its default" : ""}`;
  });
  const call = `EXEC ${objectName(o)}\n${lines.join("\n")}`;
  if (!outputs.length) return call;
  return `DECLARE ${outputs.map((p) => `${p.name} ${p.type}`).join(", ")};\n${call}\n;\nSELECT ${outputs.map((p) => `${p.name} AS ${quoteName(p.name.slice(1))}`).join(", ")};`;
}

// The defaults written in a module's definition: { "@param": "value" }.
export function parameterDefaults(definition) {
  const tokens = tokenize(definition ?? "");
  const defaults = {};
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.text === "(") depth++;
    if (t.text === ")") depth--;
    if (t.upper === "AS" && !tokens[i - 1]?.text.startsWith("@") && i > 2) break;
    if (t.type !== "word" || !t.text.startsWith("@")) continue;
    for (let j = i + 1, d = 0; j < tokens.length && j < i + 12; j++) {
      const x = tokens[j];
      if (x.text === "(") d++;
      else if (x.text === ")" && d-- === 0) break;
      else if (!d && (x.text === "," || x.upper === "AS")) { if (x.text === ",") break; if (j > i + 1) break; }
      else if (!d && x.text === "=") {
        const sign = tokens[j + 1]?.text === "-" ? "-" : "";
        const value = tokens[j + (sign ? 2 : 1)];
        if (value) defaults[t.text.toLowerCase()] = sign + (value.type === "name" ? `'${value.text}'` : value.text);
        break;
      }
    }
  }
  return defaults;
}

const writable = (o) => o.columns.filter((c) => !c.identity && !c.computed && !/^(timestamp|rowversion)$/i.test(c.type));

export function insertScript(o) {
  const columns = writable(o);
  return `INSERT INTO ${objectName(o)}\n    (${columns.map((c) => quoteName(c.name)).join(", ")})\nVALUES\n    (${columns.map((c) => `${c.nullable ? "NULL" : "?"} /* ${c.name} ${c.type} */`).join(",\n     ")});`;
}

export function updateScript(o) {
  const keys = o.columns.filter((c) => c.pk);
  const set = writable(o).filter((c) => !c.pk);
  return `UPDATE ${objectName(o)}\nSET ${set.map((c) => `${quoteName(c.name)} = ${quoteName(c.name)}`).join(",\n    ")}\nWHERE ${(keys.length ? keys : o.columns.slice(0, 1)).map((c) => `${quoteName(c.name)} = ? /* ${c.type} */`).join("\n  AND ")};`;
}

// The rows of a result as INSERTs, a statement per 1000 rows (the most VALUES takes).
export function rowsAsInsert(result, table = "#rows") {
  const names = result.columns.map((c, i) => quoteName(c.name || `column${i + 1}`)).join(", ");
  const parts = [];
  for (let i = 0; i < result.rows.length; i += 1000) {
    parts.push(`INSERT INTO ${table} (${names})\nVALUES\n${result.rows.slice(i, i + 1000).map((r) => `    (${r.map((v, k) => literal(v, result.columns[k])).join(", ")})`).join(",\n")};`);
  }
  return parts.join("\n");
}

// "(1, 2, 3)": a column's different values, without NULL, which IN never matches.
export function inList(result, column) {
  const values = [...new Set(result.rows.map((r) => r[column]).filter((v) => v !== null))];
  return `(${values.map((v) => literal(v, result.columns[column])).join(", ")})`;
}

// The row a foreign key points to.
export function followScript(fk, values, columns) {
  return `SELECT *\nFROM ${objectName(fk.to)}\nWHERE ${fk.refColumns.map((c, i) => `${quoteName(c)} = ${literal(values[i], columns[i])}`).join(" AND ")};`;
}

// An object's structure as Markdown, without any data: for an agent.
export function structureText(o) {
  const lines = [`${o.kind} ${o.schema}.${o.name}`];
  if (o.columns.length) {
    lines.push("", "| column | type | null | notes |", "| --- | --- | --- | --- |");
    for (const c of o.columns) {
      const fk = o.fks.find((k) => k.columns.includes(c.name));
      const notes = [c.pk ? "PK" : "", c.identity ? "identity" : "", c.computed ? "computed" : "", fk ? `FK → ${fk.to.schema}.${fk.to.name}.${fk.refColumns[fk.columns.indexOf(c.name)]}` : ""].filter(Boolean).join(", ");
      lines.push(`| ${c.name} | ${c.type} | ${c.nullable ? "yes" : "no"} | ${notes} |`);
    }
  }
  if (o.params.length) lines.push("", "Parameters:", ...o.params.map((p) => `- ${p.name} ${p.type}${p.output ? " OUTPUT" : ""}`));
  if (o.referencedBy.length) lines.push("", `Referenced by: ${[...new Set(o.referencedBy.map((k) => `${k.from.schema}.${k.from.name}`))].join(", ")}`);
  return lines.join("\n");
}
