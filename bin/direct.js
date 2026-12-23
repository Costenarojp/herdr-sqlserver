// Runs an agent's read right away, without the console, when the person turned that on
// (`sqlserver allow reads`). Only on a development connection, only what sql.js calls a read,
// and in a transaction that runner.ps1 always rolls back. Anything else goes to the person.
import { execFile, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_FILE, loadConnections } from "../mods/sqlserver/config.js";
import { agentPrompt } from "../mods/sqlserver/format.js";
import { classify, splitBatches, variablesOf } from "../mods/sqlserver/sql.js";

const runner = fileURLToPath(new URL("../mods/sqlserver/runner.ps1", import.meta.url));
const shell = process.platform === "win32" ? "powershell" : "pwsh";
const LOG_MAX = 1000000;

// The setting is the person's, in Herdr's folder: a project can't turn it on for itself.
const settingsFile = (box) => join(box, "agents.json");
export function readsAllowed(box) {
  try { return JSON.parse(readFileSync(settingsFile(box), "utf8")).reads === "run"; } catch { return false; }
}
export function allowReads(box, on) {
  mkdirSync(box, { recursive: true });
  writeFileSync(settingsFile(box), JSON.stringify({ reads: on ? "run" : "ask" }, null, 2));
}

// The nearest folder up that says where to connect.
export function projectOf(folder) {
  for (let at = folder; ; at = dirname(at)) {
    if (existsSync(join(at, ".env")) || existsSync(join(at, CONFIG_FILE))) return at;
    if (dirname(at) === at) return null;
  }
}

// { run: {...} } or { ask: "why the person has to decide" }.
export async function plan({ sql, folder }) {
  const { level, reasons } = classify(sql);
  if (level !== "read") return { ask: `it can write (${reasons.slice(0, 3).join(", ")})` };
  if (variablesOf(sql).length) return { ask: "it has {{variables}} to fill in" };
  const batches = splitBatches(sql);
  if (!batches.length) return { ask: "there is nothing to run in it" };
  const project = projectOf(folder);
  if (!project) return { ask: "no .env was found from this folder up" };
  let config;
  try { config = await loadConnections(async (file) => { try { return readFileSync(join(project, file), "utf8"); } catch { return null; } }); } catch (e) { return { ask: e.message }; }
  const connection = config.connections[0];
  if (!connection) return { ask: `${project} has no SQL Server connection` };
  if (connection.risk !== "development") return { ask: connection.risk === "production" ? "this is a production database" : 'nothing says this database is for development (APP_ENV, or "production": false in .herdr/sqlserver.json)' };
  return { run: { project, connection, batches, timeout: config.timeout, maxRows: config.maxRows } };
}

export async function runRead(box, id, request, { project, connection, batches, timeout, maxRows }) {
  const dir = join(box, "run"), path = join(dir, `${id}.json`);
  const { host, port, database, username, passwordKey, encrypt, trustCertificate, envFile } = connection;
  mkdirSync(dir, { recursive: true });
  log(box, { at: new Date().toISOString(), from: request.from, why: request.why, folder: request.folder, database, host, sql: request.sql });
  writeFileSync(path, JSON.stringify({ host, port, database, username, passwordKey, encrypt, trustCertificate, envPath: join(project, envFile), mode: "rollback", timeout, maxRows: Math.min(maxRows, request.rows), maxCell: null, compare: false, batches }));
  // Stopped from outside (Ctrl+C, an agent's time limit): the server is told to stop too.
  const cancel = () => { try { writeFileSync(`${path}.cancel`, ""); } catch {} process.exit(2); };
  process.once("SIGINT", cancel).once("SIGTERM", cancel);
  const runs = batches.reduce((n, b) => n + b.count, 0);
  const { stdout, problem } = await new Promise((done) => execFile(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", runner, path],
    { timeout: (timeout * runs + 60) * 1000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (e, stdout, stderr) => done({ stdout, problem: String(stderr || e?.message || "").trim().slice(0, 1000) })));
  process.removeListener("SIGINT", cancel).removeListener("SIGTERM", cancel);
  try { unlinkSync(path); } catch {}
  let outcome;
  try { outcome = JSON.parse(stdout); } catch { outcome = { fatal: problem || "The runner gave no answer", messages: [], results: [], ended: "unknown" }; }
  if (outcome.fatal) outcome.messages.push({ kind: "error", number: 0, class: 0, line: 0, procedure: "", text: outcome.fatal });
  outcome.writes = outcome.escaped;
  const failed = Boolean(outcome.fatal || outcome.escaped || outcome.messages.some((m) => m.kind === "error"));
  return { failed, text: agentPrompt({ sql: request.sql, connection, outcome, result: outcome.results.slice(0, 10), limit: request.rows }) };
}

// What ran without asking, one JSON per line, for the person to look at.
function log(box, entry) {
  const file = join(box, "agents.log");
  try { if (statSync(file).size > LOG_MAX) writeFileSync(file, readFileSync(file, "utf8").slice(-LOG_MAX / 2).replace(/^[^\n]*\n/, "")); } catch {}
  appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

// A Windows notification: the console can only tell the person about a request while it is open.
export function notifyPerson(title, body) {
  if (process.platform !== "win32" || process.env.SQLSERVER_NOTIFY === "off") return;
  const script = `
    [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
    $x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
    $t = $x.GetElementsByTagName('text')
    [void]$t.Item(0).AppendChild($x.CreateTextNode($env:SQLSERVER_TITLE)); [void]$t.Item(1).AppendChild($x.CreateTextNode($env:SQLSERVER_BODY))
    $app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($x))`;
  try {
    const child = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore", windowsHide: true, env: { ...process.env, SQLSERVER_TITLE: title, SQLSERVER_BODY: body } });
    child.on("error", () => {});
    child.unref();
  } catch {}
}
