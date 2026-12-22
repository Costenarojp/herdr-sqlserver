// Reading T-SQL just enough to run it safely: splitting on GO, and telling a batch
// that only reads from one that writes. Pure functions, no Herdr imports.
//
// This is a guard against accidents, not a security boundary: whatever it says, the
// runner wraps the run in a transaction and rolls it back unless told to commit.

const WORD = /[\p{L}_@#$][\p{L}\p{N}_@#$]*/uy;

// Words, names and symbols with their offsets; comments are dropped, strings kept as one token.
export function tokenize(text) {
  const tokens = [];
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
      const end = text.indexOf("\n", i);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (text.startsWith("/*", i)) { // block comments nest in T-SQL
      let depth = 1;
      i += 2;
      while (i < text.length && depth) {
        if (text.startsWith("/*", i)) { depth++; i += 2; }
        else if (text.startsWith("*/", i)) { depth--; i += 2; }
        else i++;
      }
      continue;
    }
    const start = i;
    if (c === "'" || (/[nN]/.test(c) && text[i + 1] === "'")) {
      i = until("'", i + (c === "'" ? 1 : 2));
      tokens.push({ type: "string", text: text.slice(start, i), start });
      continue;
    }
    if (c === "[" || c === '"') {
      i = until(c === "[" ? "]" : '"', i + 1);
      tokens.push({ type: "name", text: text.slice(start + 1, i - 1), start });
      continue;
    }
    WORD.lastIndex = i;
    const word = WORD.exec(text)?.[0];
    if (word) {
      i += word.length;
      tokens.push({ type: "word", text: word, upper: word.toUpperCase(), start });
      continue;
    }
    const number = /[0-9][\p{L}\p{N}_.]*/uy;
    number.lastIndex = i;
    const n = number.exec(text)?.[0];
    i += n?.length ?? 1;
    tokens.push({ type: n ? "number" : "symbol", text: text.slice(start, i), start });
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
