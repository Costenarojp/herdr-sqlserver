// Reading T-SQL just enough to run it safely: splitting on GO, and telling a batch
// that only reads from one that writes. Pure functions, no Herdr imports.
//
// This is a guard against accidents, not a security boundary: whatever it says, the
// runner wraps the run in a transaction and rolls it back unless told to commit.

const WORD = /[\p{L}_@#$][\p{L}\p{N}_@#$]*/uy;

// Words, names and symbols with their offsets ([start, end)); strings are one token.
// Comments are dropped unless `comments` is set.
export function tokenize(text, { comments = false } = {}) {
  const tokens = [];
  const add = (token) => { tokens.push(token); token.end = i; };
  let i = 0;
  const until = (close, from) => { // the end of 'x', "x" or [x], where a doubled close is an escape
    let j = from;
    for (;;) {
      j = text.indexOf(close, j);
      if (j < 0) return text.length;
      if (text[j + 1] !== close) return j + 1;
      j += 2;
    }
  };
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) { i++; continue; }
    if (text.startsWith("--", i)) {
      const from = i;
      const end = text.indexOf("\n", i);
      i = end < 0 ? text.length : end;
      if (comments) add({ type: "comment", text: text.slice(from, i), start: from });
      continue;
    }
    if (text.startsWith("/*", i)) { // block comments nest in T-SQL
      const from = i;
      let depth = 1;
      i += 2;
      while (i < text.length && depth) {
        if (text.startsWith("/*", i)) { depth++; i += 2; }
        else if (text.startsWith("*/", i)) { depth--; i += 2; }
        else i++;
      }
      if (comments) add({ type: "comment", text: text.slice(from, i), start: from, open: depth > 0 });
      continue;
    }
    const start = i;
    if (c === "'" || (/[nN]/.test(c) && text[i + 1] === "'")) {
      i = until("'", i + (c === "'" ? 1 : 2));
      add({ type: "string", text: text.slice(start, i), start });
      continue;
    }
    if (c === "[" || c === '"') {
      i = until(c === "[" ? "]" : '"', i + 1);
      add({ type: "name", text: text.slice(start + 1, i - 1), start });
      continue;
    }
    WORD.lastIndex = i;
    const word = WORD.exec(text)?.[0];
    if (word) {
      i += word.length;
      add({ type: "word", text: word, upper: word.toUpperCase(), start });
      continue;
    }
    const number = /[0-9][\p{L}\p{N}_.]*/uy;
    number.lastIndex = i;
    const n = number.exec(text)?.[0];
    i += n?.length ?? 1;
    add({ type: n ? "number" : "symbol", text: text.slice(start, i), start });
  }
  return tokens;
}

const lineOf = (text, offset) => {
  let n = 1;
  for (let i = text.indexOf("\n"); i >= 0 && i < offset; i = text.indexOf("\n", i + 1)) n++;
  return n;
};

// The batches between GO lines: [{sql, line, count}], line being the 1-based line of
// `text` the batch starts on, so that server errors can point back into the editor.
export function splitBatches(text) {
  const batches = [];
  const push = (from, to, count) => {
    const sql = text.slice(from, to);
    if (tokenize(sql).length) batches.push({ sql, line: lineOf(text, from), count });
  };
  let from = 0;
  for (const t of tokenize(text)) {
    if (t.upper !== "GO" || t.start < from) continue;
    const start = text.lastIndexOf("\n", t.start - 1) + 1;
    const next = text.indexOf("\n", t.start);
    const end = next < 0 ? text.length : next;
    const m = /^\s*GO(?:\s+(\d+))?\s*;?\s*(?:--.*)?$/i.exec(text.slice(start, end));
    if (!m) continue;
    push(from, start, Math.min(1000, Number(m[1] ?? 1)));
    from = Math.min(text.length, end + 1);
  }
  push(from, text.length, 1);
  return batches.filter((b) => b.count > 0);
}

// Statements a transaction can hold back.
const WRITES = new Set(["INSERT", "UPDATE", "DELETE", "MERGE", "TRUNCATE", "CREATE", "ALTER", "DROP", "GRANT", "REVOKE", "DENY", "BULK", "WRITETEXT", "UPDATETEXT"]);
// Statements it can't: they fail inside one, or take effect anyway.
const DIRECT = new Set(["BACKUP", "RESTORE", "KILL", "SHUTDOWN", "RECONFIGURE", "DBCC", "CHECKPOINT"]);
const REMOTE = new Set(["OPENQUERY", "OPENROWSET", "OPENDATASOURCE"]);
const MODULES = new Set(["PROC", "PROCEDURE", "FUNCTION", "TRIGGER", "VIEW"]);
const TRAN = new Set(["TRAN", "TRANSACTION"]);
// What a batch may start with; any other first word is a procedure called without EXEC.
const STARTERS = new Set([
  "SELECT", "WITH", "DECLARE", "SET", "PRINT", "IF", "WHILE", "BEGIN", "RETURN", "RAISERROR", "THROW", "USE", "WAITFOR", "OPEN", "CLOSE",
  "FETCH", "DEALLOCATE", "EXEC", "EXECUTE", "COMMIT", "ROLLBACK", "SAVE", "ENABLE", "DISABLE", "GOTO", "BREAK", "CONTINUE", "REVERT", "READTEXT",
  ...WRITES, ...DIRECT,
]);
// System procedures that only read.
const READ_PROCEDURES = new Set([
  "SP_HELP", "SP_HELPTEXT", "SP_HELPINDEX", "SP_HELPCONSTRAINT", "SP_HELPTRIGGER", "SP_HELPDB", "SP_COLUMNS", "SP_TABLES", "SP_PKEYS", "SP_FKEYS",
  "SP_STORED_PROCEDURES", "SP_SPROC_COLUMNS", "SP_STATISTICS", "SP_DEPENDS", "SP_WHO", "SP_WHO2", "SP_LOCK", "SP_SPACEUSED", "SP_DATABASES",
  "SP_DESCRIBE_FIRST_RESULT_SET",
]);
const temporary = (name) => /^[@#]/.test(name);

// { level: "read" | "write" | "direct", reasons: ["UPDATE dbo.Orders", ...] }
//   read:   runs right away (and is rolled back anyway)
//   write:  asks first; can be rolled back or committed
//   direct: asks first; no transaction can hold it back, so it can only run as it is
//   refused: asks for showplans itself, which would confuse the plan mode; run it elsewhere
export const mentionsShowplan = (sql) => tokenize(sql).some((t) => /^SHOWPLAN_/.test(t.upper ?? "") || (t.upper === "NOEXEC"));

export function classify(sql) {
  const reasons = [];
  let level = "read";
  const add = (reason, to = "write") => {
    if (!reasons.includes(reason)) reasons.push(reason);
    if (to === "direct" || level === "read") level = to;
  };
  for (const batch of splitBatches(sql)) classifyBatch(batch.sql, add);
  return { level, reasons };
}

function classifyBatch(sql, add) {
  const tokens = tokenize(sql);
  const upper = (i) => tokens[i]?.upper ?? "";
  // A possibly qualified name at i: "dbo.Orders".
  const nameAt = (i) => {
    let name = "";
    for (; tokens[i]; i++) {
      const { type, text } = tokens[i];
      if (type === "name" || type === "word") {
        if (name && !name.endsWith(".")) break;
        name += text;
      } else if (text === "." && name) name += ".";
      else break;
    }
    return name;
  };
  const skip = (i, ...words) => { while (words.includes(upper(i))) i++; return i; };
  const skipTop = (i) => { // TOP (n) [PERCENT]
    if (upper(i) !== "TOP") return i;
    i++;
    if (tokens[i]?.text === "(") {
      for (let depth = 0; tokens[i]; i++) {
        if (tokens[i].text === "(") depth++;
        else if (tokens[i].text === ")" && --depth === 0) { i++; break; }
      }
    } else i++;
    return skip(i, "PERCENT");
  };

  const first = tokens.find((t) => t.text !== ";" && t.text !== "(");
  if (first && (first.type === "name" || (first.type === "word" && !STARTERS.has(first.upper)))) {
    const i = tokens.indexOf(first);
    if (tokens[i + 1]?.text !== ":") {
      const name = nameAt(i);
      if (!READ_PROCEDURES.has(name.split(".").pop().toUpperCase())) add(`EXEC ${name}`);
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const w = upper(i);
    if (!w || tokens[i - 1]?.text === ".") continue;

    if (w === "CREATE" || w === "ALTER" || w === "DROP") {
      let at = i + 1;
      if (upper(at) === "OR") at += 2; // CREATE OR ALTER
      const kind = upper(at);
      let target = skip(at + 1, "IF", "EXISTS", "NOT");
      if (w !== "DROP" && MODULES.has(kind)) {
        add(`${w} ${kind} ${nameAt(target)}`);
        return; // the rest of the batch is its body, which isn't run
      }
      if (kind === "DATABASE") { add(`${w} DATABASE ${nameAt(target)}`, "direct"); continue; }
      if (kind === "TABLE" && temporary(nameAt(target))) continue;
      if (kind === "INDEX" || kind === "UNIQUE" || kind === "CLUSTERED" || kind === "NONCLUSTERED") {
        const on = tokens.findIndex((t, j) => j > at && t.upper === "ON");
        if (on > 0 && temporary(nameAt(on + 1))) continue;
        add(`${w} INDEX${on > 0 ? ` ON ${nameAt(on + 1)}` : ""}`);
        continue;
      }
      if (w === "ALTER" && kind === "COLUMN") continue; // part of ALTER TABLE
      if (w === "DROP" && (kind === "COLUMN" || kind === "CONSTRAINT")) continue;
      add(`${w} ${kind} ${nameAt(target)}`.trim());
    } else if (DIRECT.has(w)) {
      add(w === "DBCC" ? `DBCC ${upper(i + 1)}`.trim() : w, "direct");
    } else if ((w === "BEGIN" || w === "SAVE" || w === "COMMIT" || w === "ROLLBACK") && (w === "COMMIT" || w === "ROLLBACK" || TRAN.has(upper(i + 1)))) {
      add("its own transaction (BEGIN TRAN / COMMIT / ROLLBACK)", "direct");
    } else if (w === "SET" && upper(i + 1) === "IMPLICIT_TRANSACTIONS") {
      add("SET IMPLICIT_TRANSACTIONS", "direct");
    } else if (w === "EXEC" || w === "EXECUTE") {
      let at = i + 1;
      if (tokens[at]?.text.startsWith("@") && tokens[at + 1]?.text === "=") at += 2; // EXEC @r = proc
      const name = tokens[at]?.text === "(" ? "(dynamic SQL)" : nameAt(at);
      if (!READ_PROCEDURES.has(name.split(".").pop().toUpperCase())) add(`EXEC ${name}`.trim());
    } else if (REMOTE.has(w)) {
      add(`${w} (another server: a rollback may not undo it)`);
    } else if (w === "NEXT" && upper(i + 1) === "VALUE" && upper(i + 2) === "FOR") {
      add(`NEXT VALUE FOR ${nameAt(i + 3)} (a rollback doesn't undo it)`);
    } else if ((w === "ENABLE" || w === "DISABLE") && upper(i + 1) === "TRIGGER") {
      add(`${w} TRIGGER ${nameAt(i + 2)}`);
    } else if (w === "INTO" && !["INSERT", "MERGE"].includes(upper(i - 1))) {
      const name = nameAt(i + 1);
      if (!temporary(name)) add(`SELECT INTO ${name}`);
    } else if (WRITES.has(w)) {
      if (w === "MERGE" && ["JOIN", "UNION"].includes(upper(i + 1))) continue; // a join hint
      const name = nameAt(skip(skipTop(i + 1), "INTO", "FROM", "TABLE", "STATISTICS"));
      if (temporary(name)) continue;
      add(`${w} ${name}`.trim());
    }
  }
}

// ---------- the statement at the cursor ----------

const BLOCK_END = new Set(["TRAN", "TRANSACTION", "DISTRIBUTED", "DIALOG", "CONVERSATION"]);
// Words that begin a statement when they come first on a line (outside parentheses).
const BEGINS = new Set([
  "SELECT", "WITH", "INSERT", "UPDATE", "DELETE", "MERGE", "EXEC", "EXECUTE", "DECLARE", "SET", "PRINT", "CREATE", "ALTER", "DROP", "TRUNCATE",
  "IF", "WHILE", "BEGIN", "RETURN", "RAISERROR", "THROW", "USE", "WAITFOR", "OPEN", "CLOSE", "FETCH", "DEALLOCATE", "COMMIT", "ROLLBACK", "SAVE",
  "GRANT", "REVOKE", "DENY", "BACKUP", "RESTORE", "KILL", "DBCC",
]);

// The statements of a text: [{start, end, tokens}]. Split at GO, at semicolons, and at a line
// that starts with a statement's first word and can't continue the one before. A block
// (IF, WHILE, BEGIN...END, a procedure's body) stays whole.
export function statements(text) {
  const all = tokenize(text);
  const found = [];
  let current = [];
  let depth = 0, block = 0, absorb = 0, module = false;
  const close = () => {
    if (current.length) found.push({ start: current[0].start, end: current.at(-1).end, tokens: current });
    current = [];
    depth = block = absorb = 0;
  };
  for (let i = 0; i < all.length; i++) {
    const t = all[i];
    const w = t.upper ?? "";
    const lineStart = text.lastIndexOf("\n", t.start - 1) + 1;
    const firstOnLine = !text.slice(lineStart, t.start).trim();
    if (w === "GO" && firstOnLine && /^\s*GO(\s+\d+)?\s*;?\s*(--.*)?$/i.test(text.slice(lineStart, (text.indexOf("\n", t.start) + 1 || text.length + 1) - 1))) {
      close();
      module = false;
      while (all[i + 1] && !text.slice(t.start, all[i + 1].start).includes("\n")) i++; // its count
      continue;
    }
    const first = current[0]?.upper;
    if (t.text === ";" && !depth && !block && !module) {
      const next = all[i + 1]?.upper;
      if (current.length && !(absorb && next === "ELSE")) { current.push(t); close(); }
      continue;
    }
    if (current.length && !depth && !block && !module && BEGINS.has(w) && (firstOnLine || w === "BEGIN")) {
      const before = all[i - 1];
      const joins = {
        SELECT: ["UNION", "ALL", "EXCEPT", "INTERSECT", "AS", "FOR"].includes(before.upper ?? "")
          || (["INSERT", "WITH"].includes(first) && !current.some((x) => ["SELECT", "VALUES", "EXEC", "EXECUTE"].includes(x.upper) && !x.inner)),
        INSERT: first === "WITH" && before.text === ")", DELETE: first === "WITH" && before.text === ")", MERGE: first === "WITH" && before.text === ")",
        UPDATE: (first === "WITH" && before.text === ")") || before.upper === "FOR",
        SET: ["UPDATE", "WITH", "MERGE", "ALTER"].includes(first) && !current.some((x) => x.upper === "SET" && !x.inner),
        EXEC: first === "INSERT" && !current.some((x) => ["SELECT", "VALUES", "EXEC", "EXECUTE"].includes(x.upper) && !x.inner),
        WITH: first !== "SELECT" && !["UPDATE", "DELETE", "DECLARE", "SET", "PRINT", "EXEC"].includes(first),
        DROP: first === "ALTER", ALTER: first === "ALTER",
      };
      if (absorb) absorb = w === "IF" || w === "WHILE" ? 1 : 0; // the statement an IF or ELSE runs
      else if (!joins[w === "EXECUTE" ? "EXEC" : w] && !(w === "BEGIN" && ["TRY", "CATCH"].includes(all[i + 1]?.upper) && before.upper === "TRY")) {
        // "END TRY / BEGIN CATCH" is one statement, and so is IF ... ELSE
        close();
      }
    }
    if (depth) t.inner = true;
    current.push(t);
    if (t.text === "(") depth++;
    else if (t.text === ")") depth = Math.max(0, depth - 1);
    if (!depth) {
      if (w === "IF" || w === "WHILE" || w === "ELSE") absorb = 1;
      if ((w === "BEGIN" && !BLOCK_END.has(all[i + 1]?.upper)) || w === "CASE") { block++; absorb = 0; }
      if (w === "END" && block) block--;
      if (MODULES.has(w) && ["CREATE", "ALTER"].includes(current[0].upper) && current.length <= 4) module = true;
    }
  }
  close();
  return found;
}

// The statement at an offset, or null. On a blank stretch: the one before it, on the same line or the next.
export function statementAt(text, offset) {
  const list = statements(text);
  const inside = list.find((s) => offset >= s.start && offset <= s.end);
  if (inside) return inside;
  const before = list.filter((s) => s.end < offset).at(-1);
  if (before && !text.slice(before.end, offset).includes("\n")) return before;
  const after = list.find((s) => s.start > offset);
  if (after && !text.slice(text.lastIndexOf("\n", offset - 1) + 1, after.start).trim() && !text.slice(offset, after.start).includes("\n")) return after;
  return before ?? after ?? null;
}

// The text to run for just that statement: everything else is blanked, so lines and offsets
// stay as they are. The DECLAREs and SETs its @variables come from are kept.
export function runnableStatement(text, offset) {
  const list = statements(text);
  const target = statementAt(text, offset);
  if (!target) return null;
  const at = list.findIndex((s) => s.start === target.start);
  const batches = splitBatches(text);
  const batchOf = (s) => { const line = lineOf(text, s.start); return batches.filter((b) => b.line <= line).length; };
  const variables = (s) => s.tokens.filter((t) => t.type === "word" && /^@[^@]/.test(t.text)).map((t) => t.upper);
  const needed = new Set(variables(target));
  const kept = [target];
  for (let i = at - 1; i >= 0 && needed.size; i--) {
    const s = list[i];
    if (batchOf(s) !== batchOf(target)) break;
    const first = s.tokens[0].upper;
    const assigns = first === "SET" || (first === "SELECT" && s.tokens[1]?.text.startsWith("@") && !s.tokens.some((t) => t.upper === "INTO"));
    if ((first === "DECLARE" || assigns) && variables(s).some((v) => needed.has(v))) {
      kept.push(s);
      for (const v of variables(s)) needed.add(v);
    }
  }
  const blank = (part) => part.replace(/[^\r\n]/g, " ");
  let sql = "", from = 0;
  for (const s of kept.sort((a, b) => a.start - b.start)) {
    // A semicolon after each one: what is blanked may have been what separated them.
    sql += blank(text.slice(from, s.start)) + text.slice(s.start, s.end);
    from = s.end;
    if (!sql.endsWith(";")) sql += ";";
  }
  return { sql, start: target.start, end: target.end };
}

// ---------- {{variables}} ----------

const VARIABLE = /\{\{\s*([\p{L}_][\p{L}\p{N}_]*)\s*\}\}/gu;

// Where the {{names}} are: [{name, start, end, quoted}], leaving out the ones in comments.
function placeholders(text) {
  const tokens = tokenize(text, { comments: true });
  const found = [];
  for (const m of text.matchAll(VARIABLE)) {
    const holder = tokens.find((t) => m.index >= t.start && m.index < t.end && ["comment", "string", "name"].includes(t.type));
    if (holder?.type === "comment") continue;
    found.push({ name: m[1], start: m.index, end: m.index + m[0].length, holder });
  }
  return found;
}

export const variablesOf = (text) => [...new Set(placeholders(text).map((v) => v.name))];

// Puts the values in. Numbers, NULL and 0x go as they are, anything else as a quoted string;
// inside a string or a [name] the quotes are already there, and the value is escaped.
export function substitute(text, values) {
  let out = "", from = 0;
  for (const v of placeholders(text)) {
    const value = String(values[v.name] ?? "");
    let put;
    if (v.holder?.type === "string") put = value.replace(/'/g, "''");
    else if (v.holder) put = value.replace(/]/g, "]]");
    else if (/^\s*(-?\d+(\.\d+)?|0x[0-9a-f]*|null)\s*$/i.test(value)) put = value.trim();
    else put = `N'${value.replace(/'/g, "''")}'`;
    out += text.slice(from, v.start) + put.replace(/\r?\n/g, " ");
    from = v.end;
  }
  return out + text.slice(from);
}
