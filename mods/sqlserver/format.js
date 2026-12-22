// Results as text: Markdown for agents, TSV for spreadsheets, and grid widths.
// A result is { columns: [{name, type}], rows: [[string | null]], count, more }.

export const AGENT_ROWS = 20;
const CELL = 200;
const NUMERIC = /^(tinyint|smallint|int|bigint|decimal|numeric|money|smallmoney|float|real)$/i;

export const isNumeric = (column) => NUMERIC.test(column.type);
// By hand: Herdr's toLocaleString doesn't group digits.
export const grouped = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, ",");
export const plural = (n, word) => `${grouped(n)} ${word}${n === 1 ? "" : "s"}`;

// "1,000 of 52,310 rows", with a + when the count stopped early.
export function countLabel(result) {
  const { rows, count, more } = result;
  if (rows.length === count && !more) return plural(count, "row");
  return `first ${grouped(rows.length)} of ${grouped(count)}${more ? "+" : ""} rows`;
}

export const oneLine = (value) => String(value).replace(/\s*[\r\n]+\s*/g, " ↵ ").replace(/\t/g, " ");

export function toMarkdown(result, limit = AGENT_ROWS) {
  const cell = (v) => {
    if (v === null) return "NULL";
    const text = oneLine(v);
    return (text.length > CELL ? `${text.slice(0, CELL)}…` : text).replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
  };
  const row = (cells) => `| ${cells.join(" | ")} |`;
  const lines = [
    row(result.columns.map((c) => cell(c.name || "(no name)"))),
    row(result.columns.map((c) => (isNumeric(c) ? "---:" : "---"))),
    ...result.rows.slice(0, limit).map((r) => row(r.map(cell))),
  ];
  if (result.count > limit || result.more) lines.push("", `(${Math.min(limit, result.rows.length)} of ${grouped(result.count)}${result.more ? "+" : ""} rows)`);
  return lines.join("\n");
}

export function toTsv(result) {
  const cell = (v) => (v === null ? "" : /[\t\r\n"]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [result.columns.map((c) => cell(c.name)), ...result.rows.map((r) => r.map(cell))].map((r) => r.join("\t")).join("\r\n");
}

// A separator of ";" is what Excel expects where the comma is the decimal sign.
export function toCsv(result, separator = ",") {
  const cell = (v) => (v === null ? "" : /["\r\n]/.test(v) || v.includes(separator) ? `"${v.replace(/"/g, '""')}"` : v);
  return [result.columns.map((c) => cell(c.name)), ...result.rows.map((r) => r.map(cell))].map((r) => r.join(separator)).join("\r\n");
}

// A list of objects. Numbers stay numbers unless a double would change them.
export function toJson(result) {
  const names = [];
  for (const [i, c] of result.columns.entries()) {
    const name = c.name || `column${i + 1}`;
    let n = 2, free = name;
    while (names.includes(free)) free = `${name}_${n++}`;
    names.push(free);
  }
  const value = (v, c) => (v !== null && isNumeric(c) && Number.isFinite(Number(v)) && v.replace(/[-.]/g, "").length <= 15 ? Number(v) : v);
  return JSON.stringify(result.rows.map((r) => Object.fromEntries(r.map((v, i) => [names[i], value(v, result.columns[i])]))), null, 2);
}

// "Msg 208, level 16, line 3 (dbo.Proc): Invalid object name 'x'."
export function errorText(m) {
  const where = m.procedure ? `line ${m.line} of ${m.procedure}` : `line ${m.line}`;
  return `Msg ${m.number}, level ${m.class}, ${where}: ${m.text}`;
}

// What the agent gets: the query, where it ran, and its result or error.
// `result`: one, or a list of them.
export function agentPrompt({ sql, connection, outcome, result, limit = AGENT_ROWS }) {
  const results = [result ?? []].flat();
  const fence = sql.includes("```") ? "````" : "```";
  const parts = [`SQL Server query on ${connection.database} (${connection.host}):`, `${fence}sql\n${sql.trim()}\n${fence}`];
  if (outcome) {
    const errors = outcome.messages.filter((m) => m.kind === "error");
    const prints = outcome.messages.filter((m) => m.kind === "info");
    if (errors.length) parts.push(`It failed:\n${errors.map((m) => `- ${errorText(m)}`).join("\n")}`);
    if (prints.length) parts.push(`Messages:\n${prints.slice(0, 20).map((m) => `- ${oneLine(m.text)}`).join("\n")}`);
    results.forEach((r, i) => parts.push(`${r.title ?? (results.length > 1 ? `Result ${i + 1}` : "Result")} (${countLabel(r)}):\n\n${toMarkdown(r, limit)}`));
    if (!results.length && !errors.length) parts.push("It returned no rows.");
    if (outcome.writes) parts.push(`Transaction: ${outcome.ended}.`);
  }
  return parts.join("\n\n");
}

// A column's first width in px: its header and first rows, within limits.
export function columnWidth(result, index, charWidth) {
  let longest = result.columns[index].name.length + 1;
  for (const row of result.rows.slice(0, 100)) longest = Math.max(longest, row[index] === null ? 4 : Math.min(60, row[index].length));
  return Math.round(Math.min(360, Math.max(56, longest * charWidth + 20)));
}

// A text as a PowerShell literal. PowerShell takes curly single quotes for plain ones too, so a
// folder's name with one could end the text and go on as a command.
export const psQuote = (text) => `'${text.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
