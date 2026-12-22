// SQL Server console for Herdr: queries the database of the shown space's project.
//
// Every run is one short process (runner.ps1, .NET's SqlClient through Windows PowerShell)
// inside a transaction that is rolled back unless the person chose to commit. sql.js decides
// what runs right away and what asks first. The password stays in the project's .env: the
// runner reads it there, and this view never does.
//
// This file: the project, its query tabs, running, and the frame of the view. The parts:
//   view-editor.js    the editor and its suggestions     view-explorer.js  tables and procedures
//   view-results.js   grid, messages, copying            view-panels.js    history, saved, questions
//
// Props (optional): { folder } pins a project instead of following the shown space;
// { sql } opens a tab with that text (it is never run by itself).
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState } from "gpui-base";
import * as fs from "fs/promises";
import { appHome, theme, spaces, panes, agents, hc, exec, run, notify, readTextFile, checking, nextCommand, props, window } from "herdr";
import { splitBatches, classify, runnableStatement, variablesOf, substitute, mentionsShowplan } from "./sql.js";
import { loadConnections } from "./config.js";
import { CATALOG_SQL, buildCatalog } from "./catalog.js";
import { agentPrompt, columnWidth, AGENT_ROWS } from "./format.js";
import { changeResults } from "./diff.js";
import { planResults } from "./plan.js";
import { takenRows } from "./grid.js";
import { remember } from "./history.js";
import { slash, zoom, hash, store, load, button, toggle, note } from "./ui.js";
import editorView from "./view-editor.js";
import explorerView from "./view-explorer.js";
import resultsView from "./view-results.js";
import panelsView from "./view-panels.js";

const MAX_EXEC_MS = 600000;
const MIN_PANE = 90;
const DIVIDER = 5;
const REQUEST_MAX_AGE = 3600000;
const PICKED_FOR_AGENT = 200;
const KEYS = { "ctrl-enter": "run", f5: "run", "ctrl-shift-enter": "statement", "ctrl-l": "plan", "ctrl-s": "save", "ctrl-space": "suggest" };
const LIST_KEYS = { up: "up", down: "down", tab: "tab", enter: "enter", escape: "close", left: "left", right: "right", pageup: "pageup", pagedown: "pagedown" };
let bound = false; // key bindings belong to the app: once per load of this module

export const BLOCKING_SQL = `SELECT r.session_id, r.blocking_session_id AS blocked_by, r.wait_type, r.wait_time / 1000 AS waiting_s, DB_NAME(r.database_id) AS [database],
       s.login_name, s.host_name, s.program_name, r.command, LEFT(t.text, 500) AS running, LEFT(bt.text, 500) AS blocker_last_ran,
       bs.login_name AS blocker_login, bs.host_name AS blocker_host, bs.program_name AS blocker_program, bs.open_transaction_count AS blocker_transactions
FROM sys.dm_exec_requests r
JOIN sys.dm_exec_sessions s ON s.session_id = r.session_id
OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) t
LEFT JOIN sys.dm_exec_sessions bs ON bs.session_id = r.blocking_session_id
LEFT JOIN sys.dm_exec_connections bc ON bc.session_id = r.blocking_session_id
OUTER APPLY sys.dm_exec_sql_text(bc.most_recent_sql_handle) bt
WHERE r.blocking_session_id <> 0
ORDER BY r.wait_time DESC`;

// Where a space is now: its first terminal's live folder, else where it was made.
function placeOf(space) {
  const tabs = new Set((space.tabs ?? []).map((t) => t.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || space.folder || "";
}

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

class SqlServerView extends View {
  init(_props, cx) {
    this.projects = new Map(); // key → project
    this.given = typeof props()?.sql === "string" ? props().sql : null;
    this.pending = null;       // a run waiting for the person's yes
    this.asking = null;        // {{variables}} waiting for values
    this.naming = null;        // {q, input, rename} while a query gets its name
    this.view = "results";     // results | history | saved
    this.menu = null;          // agents | copy | connections | {column}
    this.suggest = null;       // the open list of suggestions (view-editor.js)
    this.requests = [];        // what agents ask to run here
    this.resizing = null;      // {move(dx, dy), x, y} while an edge is dragged
    this.editorHeight = Number(localStorage.getItem("sqlserver.editor-height")) || 220;
    this.explorerWidth = Number(localStorage.getItem("sqlserver.explorer-width")) || 290;
    this.explorerOpen = localStorage.getItem("sqlserver.explorer") === "1";
    this.size = { width: 1000, height: 700 };
    this.body = { width: 1000, height: 600 };  // editor and results together, measured
    this.grid = { width: 800, height: 300 };   // the grid's box: a lazy list needs a definite height
    this.handle = cx.focus_handle();
    const input = (placeholder, onChange = null) => {
      const state = InputState.new({ placeholder });
      state.on("change", (_e, cx) => { onChange?.(state.value()); cx.notify(); });
      return state;
    };
    this.search = input("Search the history");
    this.confirmName = input("database name");
    this.filter = input("Filter rows: words, or column:value", (text) => { const r = this.shownResult(this.query()); if (r) r.filter = text; });
    this.explorerSearch = input("Find a table, procedure or column");
    if (checking()) return;

    if (!bound) {
      bound = true;
      cx.bind_keys([
        ...Object.entries(KEYS).flatMap(([keystroke, name]) => ["SqlConsole", "SqlConsole > Input"].map((context) => ({ keystroke, action: `sqlserver_${name}`, context }))),
        ...Object.entries(LIST_KEYS).map(([keystroke, name]) => ({ keystroke, action: `sqlserver_list_${name}`, context: "SqlSuggest > Input" })),
      ]);
    }
    cx.timer.every(1000, (cx) => { if (window()?.visible !== false) this.follow(cx); });
    this.follow(cx);
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        const q = this.query();
        if (command === "focus") { q?.editor.focus(); this.wantsFocus = !this.current()?.connections; } // no editor on screen yet: connect() gives it the keyboard
        else if (command === "cancel") this.cancel(q);
        else if (command === "history" || command === "saved") this.showPanel(cx, command);
        else if (command === "explorer") this.toggleExplorer();
        else if (command === "blocking") this.blocking(cx);
        else if (command === "new") this.addQuery(cx, this.current());
        else this.act(command, cx);
        cx.notify();
      }
    });
  }

  act(name, cx) {
    if (name === "run") this.request(cx);
    else if (name === "statement") this.request(cx, { statement: true });
    else if (name === "plan") this.request(cx, { plan: true });
    else if (name === "save") this.save(cx);
    else if (name === "suggest") this.updateSuggest(this.query(), { manual: true });
  }

  async close() {
    for (const p of this.projects.values()) for (const q of p.queries) if (q.run) await fs.writeFile(`${q.run.path}.cancel`, "").catch(() => {});
  }

  // ---------- the project ----------

  current() {
    const pinned = props()?.folder;
    const space = spaces().find((s) => s.active);
    const folder = slash(pinned ?? (space ? placeOf(space) : ""));
    if (!folder) return null;
    const machine = pinned ? null : space?.machine ?? null;
    const key = `${machine ?? ""}|${folder.toLowerCase()}`;
    let p = this.projects.get(key);
    if (!p) {
      const id = hash(key);
      p = {
        key, id, folder, machine, connections: null, chosen: localStorage.getItem(`sqlserver.connection.${id}`), error: null,
        queries: [], active: null, pins: [], catalogs: new Map(), saved: null, history: load(`sqlserver.history.${id}`) ?? [],
      };
      this.projects.set(key, p);
    }
    p.name = pinned ? folder.split("/").pop() : space.name;
    p.space = space?.id;
    return p;
  }

  // The query tab shown. Null until follow() has read the project's tabs.
  query(p = this.current()) {
    return p?.queries.find((q) => q.id === p.active) ?? p?.queries[0] ?? null;
  }

  follow(cx) {
    const p = this.current();
    if (!p || p.machine) return;
    if (this.followed !== p.key) {
      this.followed = p.key;
      this.closeQuestions();
      cx.notify();
    }
    this.syncQueries(cx, p);
    if (!p.connections && !p.loading) this.connect(cx, p);
    if (p.queries.some((q) => q.run)) cx.notify();
    this.readRequests(cx, p);
  }

  closeQuestions() {
    if (this.pending) this.dontRun();
    this.asking = this.naming = this.menu = this.suggest = null;
  }

  // Reads the project's connections again (also from the connection list's Reload).
  connect(cx, p) {
    p.loading = true;
    cx.spawn(async (cx) => {
      try {
        const config = await loadConnections((path) => readTextFile(`${p.folder}/${path}`));
        Object.assign(p, { connections: config.connections, timeout: config.timeout, maxRows: config.maxRows, error: null });
      } catch (e) {
        p.connections = p.connections ?? [];
        p.error = e.message ?? String(e);
      }
      p.loading = false;
      this.loadCatalog(cx, p);
      cx.notify();
      if (this.wantsFocus) { this.wantsFocus = false; cx.timer.after(60, () => this.query()?.editor.focus()); }
    });
  }

  connection(p) {
    return p?.connections?.find((c) => c.name === p.chosen) ?? p?.connections?.[0] ?? null;
  }

  choose(cx, p, connection) {
    p.chosen = connection.name;
    localStorage.setItem(`sqlserver.connection.${p.id}`, connection.name);
    this.closeQuestions(); // they were asked for another server
    this.loadCatalog(cx, p);
  }

  // ---------- the catalog ----------

  catalogOf(p) {
    const c = this.connection(p);
    return c ? p.catalogs.get(`${c.host}|${c.port}|${c.database}`) ?? null : null;
  }

  loadCatalog(cx, p, { again = false } = {}) {
    const connection = this.connection(p);
    if (!connection) return;
    const key = `${connection.host}|${connection.port}|${connection.database}`;
    const had = p.catalogs.get(key);
    if (had?.loading || (had?.catalog && !again)) return;
    const entry = { loading: true, catalog: had?.catalog ?? null, error: null };
    p.catalogs.set(key, entry);
    cx.spawn(async (cx) => {
      try {
        const o = await this.askServer(p, connection, { batches: splitBatches(CATALOG_SQL), maxRows: 200000, timeout: 60 });
        const error = o.fatal ?? o.messages.find((m) => m.kind === "error")?.text;
        if (error) throw new Error(error);
        entry.catalog = buildCatalog(o.results);
      } catch (e) {
        entry.error = e.message ?? String(e);
      }
      entry.loading = false;
      for (const q of p.queries) for (const r of q.outcome?.results ?? []) r.links = null;
      cx.notify();
    });
  }

  // ---------- query tabs ----------
  // Each tab's text is its own localStorage entry, so two consoles on the same project share the
  // tabs without writing over each other: an entry another copy changed is taken over here.

  syncQueries(cx, p) {
    const listKey = `sqlserver.tabs.${p.id}`;
    let ids = load(listKey);
    if (!ids?.length) {
      const id = newId();
      store(`sqlserver.query.${id}`, { name: "Query 1", text: localStorage.getItem(`sqlserver.text.${p.id}`) ?? "", file: null, saved: null }); // the text of versions with one editor
      ids = [id];
      store(listKey, ids);
    }
    const known = new Map(p.queries.map((q) => [q.id, q]));
    p.queries = ids.map((id) => {
      const raw = localStorage.getItem(`sqlserver.query.${id}`);
      let q = known.get(id);
      if (q && raw === q.raw) return q;
      const data = load(`sqlserver.query.${id}`) ?? { name: "Query", text: "" };
      if (!q) {
        q = { id, tab: "messages", row: null, run: null, outcome: null };
        q.editor = this.newEditor(q, data.text);
      } else if (data.text !== q.text) {
        q.quiet = true;
        q.editor.set_value(data.text);
        q.quiet = false;
      }
      Object.assign(q, data, { raw });
      cx.notify();
      return q;
    });
    for (const [id, q] of known) if (!ids.includes(id) && !q.run) q.editor.release();
    if (!p.queries.some((q) => q.id === p.active)) p.active = load(`sqlserver.active.${p.id}`) ?? ids[0];
    if (this.given !== null) {
      const sql = this.given;
      this.given = null;
      this.addQuery(cx, p, { text: sql });
    }
  }

  keep(q) {
    const { name, text, file, saved } = q;
    store(`sqlserver.query.${q.id}`, { name, text, file, saved });
    q.raw = localStorage.getItem(`sqlserver.query.${q.id}`);
  }

  addQuery(cx, p, { text = "", name = null, file = null } = {}) {
    if (!p) return null;
    const empty = this.query(p);
    let n = 1;
    while (p.queries.some((q) => q.name === `Query ${n}`)) n++;
    const q = { id: newId(), name: name ?? `Query ${n}`, text, file, saved: file ? text : null, tab: "messages", row: null, run: null, outcome: null };
    q.editor = this.newEditor(q, text);
    this.keep(q);
    // An untouched tab gives its place to the new one.
    const replace = text && empty && !empty.text.trim() && !empty.outcome && !empty.run && !empty.file;
    p.queries = replace ? p.queries.map((x) => (x === empty ? q : x)) : [...p.queries, q];
    if (replace) store(`sqlserver.query.${empty.id}`, null);
    store(`sqlserver.tabs.${p.id}`, p.queries.map((x) => x.id));
    this.showQuery(p, q);
    return q;
  }

  showQuery(p, q) {
    p.active = q.id;
    store(`sqlserver.active.${p.id}`, q.id);
    this.suggest = null;
    this.menu = null;
    this.showTab(q, q.tab);
    q.editor.focus();
  }

  closeQuery(p, q) {
    if (q.run) this.cancel(q);
    // A text that was never saved stays in the history.
    if (q.text.trim() && q.text !== q.saved) this.addHistory(p, { sql: q.text, connection: this.connection(p)?.name ?? "", at: Date.now(), mode: "draft" });
    if (this.pending?.q === q) this.dontRun();
    if (q.request) this.answerRequest(q, "refused", "The person closed it without running it.");
    if (this.asking?.q === q) this.asking = null;
    const at = p.queries.indexOf(q);
    p.queries = p.queries.filter((x) => x !== q);
    store(`sqlserver.query.${q.id}`, null);
    store(`sqlserver.tabs.${p.id}`, p.queries.map((x) => x.id));
    if (p.active === q.id && p.queries.length) this.showQuery(p, p.queries[Math.min(at, p.queries.length - 1)]);
    this.suggest = null;
  }

  addHistory(p, entry) {
    p.history = remember(load(`sqlserver.history.${p.id}`) ?? p.history, entry);
    store(`sqlserver.history.${p.id}`, p.history);
  }

  // ---------- running ----------

  // What to run: {sql, line, what}. The selection; or the statement at the cursor; or everything.
  chosenSql(q, statement) {
    const text = q.editor.value();
    const range = q.editor.selected_range();
    const start = Math.min(range.start, range.end), end = Math.max(range.start, range.end);
    if (text.slice(start, end).trim()) return { sql: text.slice(start, end), line: text.slice(0, start).split("\n").length, what: "The selection" };
    if (statement) {
      const one = runnableStatement(text, start);
      if (one) return { sql: one.sql, line: 1, what: "This statement" };
    }
    return { sql: text, line: 1, what: "This" };
  }

  request(cx, { statement = false, plan = false } = {}) {
    const p = this.current(), q = this.query(p);
    if (!q || q.run || !this.connection(p)) return;
    this.closeQuestions();
    const { sql, line, what } = this.chosenSql(q, statement);
    if (!splitBatches(sql).length) return;
    const names = variablesOf(sql);
    const job = { p, q, sql, line, what, plan };
    if (!names.length) return this.consider(cx, job);
    const values = load(`sqlserver.variables.${p.id}`) ?? {};
    const fields = names.map((name) => {
      const input = InputState.new({ placeholder: "a number, a text or NULL", value: values[name] ?? "" });
      input.on("submit", (_e, cx) => { this.answerVariables(cx); cx.notify(); });
      return { name, input };
    });
    this.asking = { ...job, fields };
    fields[0].input.focus();
  }

  answerVariables(cx) {
    const { fields, ...job } = this.asking;
    const values = Object.fromEntries(fields.map((f) => [f.name, f.input.value()]));
    store(`sqlserver.variables.${job.p.id}`, { ...load(`sqlserver.variables.${job.p.id}`), ...values });
    this.asking = null;
    this.consider(cx, { ...job, template: job.sql, sql: substitute(job.sql, values) });
  }

  // Runs a read right away; anything else waits for an answer in the banner.
  consider(cx, job) {
    const connection = this.connection(job.p);
    const batches = splitBatches(job.sql).map((b) => ({ ...b, line: b.line + job.line - 1 }));
    const { level, reasons } = classify(job.sql);
    Object.assign(job, { connection, batches, level, reasons });
    if (job.plan) {
      if (mentionsShowplan(job.sql)) return notify({ title: "SQL Server", body: "This text sets SHOWPLAN or NOEXEC itself: run it instead of asking for its plan.", level: "warning" });
      return this.start(cx, job, "plan");
    }
    if (level === "read") return this.start(cx, job, "rollback");
    this.confirmName.set_value("");
    this.pending = job;
  }

  dontRun() {
    const q = this.pending?.q;
    this.pending = null;
    if (q?.request) this.answerRequest(q, "refused", "The person chose not to run it.");
  }

  // One process of runner.ps1. Resolves with its outcome; throws only when there is none.
  async askServer(p, connection, { batches, mode = "rollback", maxRows = p.maxRows, timeout = p.timeout, maxCell = null, compare = false, current = {} }) {
    const dir = `${slash(appHome())}/data/sqlserver/run`;
    const path = current.path ?? `${dir}/${newId()}.json`;
    const { host, port, database, username, passwordKey, encrypt, trustCertificate, envFile } = connection;
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path, JSON.stringify({ host, port, database, username, passwordKey, encrypt, trustCertificate, envPath: `${p.folder}/${envFile}`, mode, timeout, maxRows, maxCell, compare, batches }));
    try {
      const runs = batches.reduce((n, b) => n + b.count, 0);
      const r = await exec(window()?.platform === "windows" ? "powershell" : "pwsh",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", `${slash(appHome())}/mods/sqlserver/runner.ps1`, path],
        { timeout: Math.min(MAX_EXEC_MS, (timeout * runs + (compare ? 180 : 60)) * 1000) });
      try { return JSON.parse(r.stdout); } catch { throw new Error((r.stderr || r.stdout).trim().slice(0, 1000) || `The runner ended with code ${r.code} and no answer`); }
    } catch (e) {
      await fs.unlink(path).catch(() => {});
      await fs.writeFile(`${path}.cancel`, "").catch(() => {}); // it may still be running
      throw e;
    }
  }

  start(cx, job, mode, { compare = false } = {}) {
    const { p, q, connection, sql } = job;
    this.pending = null;
    if (q.run) return;
    const current = q.run = { path: `${slash(appHome())}/data/sqlserver/run/${newId()}.json`, startedAt: Date.now(), cancelling: false };
    this.view = "results";
    this.menu = this.suggest = null;
    if (mode !== "plan" && !job.hidden) this.addHistory(p, { sql: (job.template ?? sql).trim(), connection: connection.name, at: Date.now(), mode });
    cx.spawn(async (cx) => {
      let outcome;
      try {
        outcome = await this.askServer(p, connection, { batches: job.batches, mode, compare, current, ...(mode === "plan" ? { maxCell: 2000000 } : {}) });
      } catch (e) {
        const unsure = ["commit", "direct"].includes(mode) ? " It is not known whether the changes were saved: check before running it again." : "";
        outcome = { fatal: `${e.message ?? e}${unsure}`, messages: [], results: [], ms: Date.now() - current.startedAt, ended: "unknown" };
      }
      q.run = null;
      this.finish(cx, job, mode, outcome);
      cx.notify();
    });
  }

  finish(cx, job, mode, outcome) {
    const { p, q, connection, sql } = job;
    const say = (text) => outcome.messages.push({ kind: "info", number: 0, class: 0, line: 0, procedure: "", text });
    if (mode === "plan") {
      const plans = outcome.results.flatMap((r) => r.rows.flatMap((row) => { try { return planResults(row[0] ?? ""); } catch { return []; } }));
      outcome.results = plans.map((r, i) => ({ ...r, title: `Plan ${i + 1}` }));
      outcome.messages = outcome.messages.filter((m) => m.kind !== "count");
      plans.forEach((r, i) => { for (const n of r.notes) say(`Plan ${i + 1}: ${n}`); });
      if (!plans.length && !outcome.fatal && !outcome.messages.length) say("Nothing in it has a plan.");
    }
    if (job.title && outcome.results[0]) {
      if (outcome.results[0].rows.length) outcome.results[0].title = job.title;
      else { outcome.results = []; say(job.none); }
    }
    let first = 0;
    if (outcome.changes) {
      const { results, notes } = changeResults(outcome.changes);
      first = results.length ? outcome.results.length : 0;
      outcome.results.push(...results);
      notes.forEach(say);
      if (!results.length && !outcome.changes.error && !outcome.fatal && !outcome.messages.some((m) => m.kind === "error")) say("No row ends up different.");
    }
    Object.assign(outcome, { sql, connection, mode, writes: mode !== "plan" && (job.level !== "read" || outcome.escaped), at: Date.now() });
    for (const result of outcome.results) this.prepare(result);
    q.outcome = outcome;
    const failed = outcome.fatal || outcome.escaped || outcome.messages.some((m) => m.kind === "error");
    const quiet = outcome.changes && !outcome.results.some((r) => r.marks);
    q.row = null;
    q.tab = null;
    this.showTab(q, outcome.results.length && !failed && !quiet ? first : "messages");
    if (q.request) this.answerRequest(q, failed ? "failed" : "done", this.promptFor(q, outcome.results.slice(0, 10), Math.min(PICKED_FOR_AGENT, Number(q.request.rows) || AGENT_ROWS)));
    const changedShape = ["commit", "direct"].includes(mode) && job.reasons?.some((r) => /^(CREATE|ALTER|DROP|SELECT INTO)/.test(r));
    if (changedShape) this.loadCatalog(cx, p, { again: true });
  }

  prepare(result) {
    result.widths = result.columns.map((_c, i) => columnWidth(result, i, 7.3));
    result.filter = "";
    result.sort = null;
    result.picked = new Set();
    return result;
  }

  // A query of the console's own, whose result joins the ones already shown.
  side(cx, p, q, sql, title) {
    const connection = q.outcome?.connection ?? this.connection(p);
    if (!connection || q.siding) return;
    q.siding = true;
    cx.spawn(async (cx) => {
      let error = null, results = [];
      try {
        const o = await this.askServer(p, connection, { batches: splitBatches(sql) });
        error = o.fatal ?? o.messages.find((m) => m.kind === "error")?.text ?? null;
        results = o.results;
        if (!q.outcome) q.outcome = { ...o, results: [], messages: [], sql, connection, mode: "rollback", writes: false, at: Date.now() };
      } catch (e) { error = e.message ?? String(e); }
      q.siding = false;
      if (error) notify({ title: "SQL Server", body: error, level: "error" });
      else for (const r of results) q.outcome.results.push(Object.assign(this.prepare(r), { title, sql, side: true }));
      if (!error && results.length) { this.view = "results"; this.showTab(q, q.outcome.results.length - 1); }
      cx.notify();
    });
  }

  blocking(cx) {
    const p = this.current(), q = this.query(p);
    if (q && !q.run && this.connection(p)) this.consider(cx, { p, q, sql: BLOCKING_SQL, line: 1, what: "This", hidden: true, title: "Blocked now", none: "Nobody is waiting for anybody right now." });
  }

  cancel(q) {
    if (!q?.run || q.run.cancelling) return;
    q.run.cancelling = true;
    fs.writeFile(`${q.run.path}.cancel`, "").catch((e) => notify({ title: "SQL Server", body: `Could not cancel: ${e.message ?? e}`, level: "error" }));
  }

  // ---------- agents ----------

  agentsFor(p) {
    const all = agents();
    const mine = all.filter((a) => a.space === p.space);
    return mine.length ? mine : all;
  }

  promptFor(q, result, limit) {
    const o = q.outcome;
    const outcome = o.fatal ? { ...o, messages: [...o.messages, { kind: "error", number: 0, class: 0, line: 0, procedure: "", text: o.fatal }] } : o;
    return agentPrompt({ sql: result?.sql ?? o.sql, connection: o.connection, outcome, result, limit });
  }

  // Sends `text`, or the shown result (the picked rows, when there are any).
  send(p, agent, text = null) {
    this.menu = null;
    if (text === null) {
      const q = this.query(p);
      const shown = this.shownResult(q) ?? q.outcome.results[0] ?? null;
      const taken = shown ? takenRows(shown) : null;
      text = this.promptFor(q, taken, shown?.picked.size ? PICKED_FOR_AGENT : AGENT_ROWS);
    }
    hc(["send", agent.address, text]).then((r) => {
      if (r.code !== 0) return notify({ title: "SQL Server", body: (r.stderr || r.stdout).trim() || "Could not send it.", level: "error" });
      notify({ title: "SQL Server", body: `Sent to ${agent.app ?? agent.title}`, level: "success", timeout: 2500 });
      run("agent.focus", { terminal: agent.address });
    });
  }

  // What the `sqlserver ask` command left for this project (bin/sqlserver.js): a file per request in
  // data/sqlserver/inbox. Nothing in it runs by itself: the person opens it, and it goes
  // through the same questions as anything typed here.
  readRequests(cx, p) {
    if (this.readingRequests) return;
    this.readingRequests = true;
    const box = `${slash(appHome())}/data/sqlserver`;
    cx.spawn(async (cx) => {
      try {
        const names = (await fs.readdir(`${box}/inbox`).catch(() => [])).filter((n) => n.endsWith(".json"));
        const known = new Map(this.requests.map((r) => [r.id, r]));
        const found = [];
        for (const name of names) {
          const id = name.slice(0, -5);
          let r = known.get(id);
          if (!r) {
            try { r = { ...JSON.parse(await fs.readFile(`${box}/inbox/${name}`, "utf8")), id }; } catch { continue; } // still being written
            if (typeof r.sql !== "string" || Date.now() - r.at > REQUEST_MAX_AGE) { await fs.unlink(`${box}/inbox/${name}`).catch(() => {}); continue; }
          }
          const folder = `${slash(r.folder).toLowerCase()}/`;
          if (!folder.startsWith(`${p.folder.toLowerCase()}/`)) continue;
          if (!r.shown) {
            r.shown = true;
            await fs.writeFile(`${box}/inbox/${id}.seen`, "").catch(() => {});
            notify({ title: "SQL Server", body: `${r.from || "An agent"} asks to run a query`, level: "info", timeout: 6000 });
          }
          found.push(r);
        }
        if (found.map((r) => r.id).join() !== this.requests.map((r) => r.id).join()) cx.notify();
        this.requests = found;
      } finally {
        this.readingRequests = false;
      }
    });
  }

  // Takes a request out of the inbox; false when another copy of the console already did.
  async takeRequest(request) {
    this.requests = this.requests.filter((r) => r !== request);
    const box = `${slash(appHome())}/data/sqlserver/inbox/${request.id}`;
    try { await fs.unlink(`${box}.json`); } catch { return false; }
    await fs.unlink(`${box}.seen`).catch(() => {});
    return true;
  }

  openRequest(cx, p, request, { start }) {
    cx.spawn(async (cx) => {
      if (!(await this.takeRequest(request))) return cx.notify();
      const q = this.addQuery(cx, p, { text: request.sql, name: "From an agent" });
      q.request = request;
      if (start) this.request(cx);
      cx.notify();
    });
  }

  refuseRequest(cx, request) {
    cx.spawn(async (cx) => {
      if (await this.takeRequest(request)) this.answerRequest({ request }, "refused", "The person refused to run it.");
      cx.notify();
    });
  }

  answerRequest(q, state, text) {
    const { id } = q.request;
    q.request = null;
    const dir = `${slash(appHome())}/data/sqlserver/outbox`;
    fs.mkdir(dir, { recursive: true }).then(() => fs.writeFile(`${dir}/${id}.json`, JSON.stringify({ id, state, text })))
      .catch((e) => notify({ title: "SQL Server", body: `Could not answer the agent: ${e.message ?? e}`, level: "error" }));
  }

  // ---------- drawing ----------

  drag(e, move) {
    this.resizing = { x: e.position.x, y: e.position.y, move };
  }

  paneHeight() {
    return Math.max(MIN_PANE, Math.min(this.editorHeight, this.body.height - MIN_PANE));
  }

  render() {
    const t = theme();
    const p = this.current();
    let root = v_flex().id("sqlserver").size_full().min_h(0).bg(t.surface).text_color(t.foreground).text_size(13)
      .key_context("SqlConsole").track_focus(this.handle)
      .on_size_change((size, cx) => { this.size = { width: size.width / zoom(), height: size.height / zoom() }; cx.notify(); })
      .on_key_down((e, cx) => {
        if (e.key !== "escape" || !(this.pending || this.asking || this.naming || this.menu)) return;
        this.closeQuestions();
        this.query(p)?.editor.focus();
        cx.stop_propagation();
        cx.notify();
      })
      .on_window_mouse_move((e, cx) => {
        this.modifiers = e.modifiers;
        const r = this.resizing;
        if (!r) return;
        if (e.pressed_button !== "left") this.resizing = null;
        else r.move((e.position.x - r.x) / zoom(), (e.position.y - r.y) / zoom()); // positions are window px
        cx.notify();
      })
      .on_window_mouse_up("left", (_e, cx) => { if (this.resizing) { this.resizing = null; cx.notify(); } });
    for (const name of new Set(Object.values(KEYS))) root = root.on_action(`sqlserver_${name}`, (_e, cx) => { this.act(name, cx); cx.notify(); });
    if (!p) return root.child(this.message("Open a space with a project folder to query its database."));
    if (p.machine) return root.child(this.message("This space is on another machine.", "The console reads the .env of projects on this computer only."));
    if (!p.connections) return root.child(this.message("Looking for the connection…"));
    const connection = this.connection(p), q = this.query(p);
    if (!connection) return root.child(this.setup(p));
    if (!q) return root.child(this.message("Opening…"));
    const explorer = this.explorerOpen && this.size.width > 620;
    const height = this.paneHeight();
    const columns = h_flex().flex_1().min_h(0).items_start()
      .when(explorer, (el) => el
        .child(div().w(this.explorerWidth).h_full().flex_none().child(this.explorer(p, connection)))
        .child(div().id("explorer-edge").w(DIVIDER).h_full().flex_none().cursor_col_resize().border_l(1).border_color(t.border).hover((s) => s.bg(t.accent))
          .on_mouse_down("left", (e, cx) => {
            cx.stop_propagation();
            const width = this.explorerWidth;
            this.drag(e, (dx) => {
              this.explorerWidth = Math.round(Math.max(200, Math.min(width + dx, this.size.width - 400)));
              localStorage.setItem("sqlserver.explorer-width", String(this.explorerWidth));
            });
          })))
      .child(v_flex().id("body").relative().flex_1().min_w(0).h_full()
        .on_size_change((size, cx) => { this.body = { width: size.width / zoom(), height: Math.floor(size.height / zoom()) }; cx.notify(); })
        .child(this.editorPane(q, height))
        .child(div().id("split").h(DIVIDER).flex_none().cursor_row_resize().border_t(1).border_color(t.border).hover((s) => s.bg(t.accent))
          .on_mouse_down("left", (e, cx) => {
            cx.stop_propagation();
            this.drag(e, (_dx, dy) => {
              this.editorHeight = Math.round(Math.max(MIN_PANE, Math.min(height + dy, this.body.height - MIN_PANE)));
              localStorage.setItem("sqlserver.editor-height", String(this.editorHeight));
            });
          }))
        .child(div().flex_1().min_h(0).child(this.view === "history" ? this.historyView(p) : this.view === "saved" ? this.savedView(p) : this.results(p, q)))
        .when(this.suggest?.q === q, (el) => el.child(this.suggestions(height))));
    return root
      .child(this.header(p, q, connection))
      .when(this.menu === "connections", (el) => el.child(this.connectionList(p, connection)))
      .child(this.queryTabs(p, q))
      .when(Boolean(p.error), (el) => el.child(note(p.error, t.blocked)))
      .children(this.requests.slice(0, 2).map((r) => this.requestBanner(p, r, connection)))
      .when(Boolean(this.naming), (el) => el.child(this.namingBar(p)))
      .when(this.asking?.q === q, (el) => el.child(this.variablesForm(this.asking)))
      .when(this.pending?.q === q, (el) => el.child(this.confirmation(this.pending)))
      .child(columns);
  }

  header(p, q, connection) {
    const t = theme();
    const tag = this.riskTag(connection);
    const wide = this.size.width > 900;
    const catalog = this.catalogOf(p);
    return h_flex().h(44).px(12).gap(6).items_center().flex_none().bg(t.chrome).border_b(1).border_color(t.border)
      .when(wide, (el) => el.child(div().flex_none().text_size(14).font_semibold().child("SQL Server")))
      .child(h_flex().id("connection").min_w(0).h(28).px(9).gap(6).items_center().rounded(7).border_1().border_color(t.input).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.menu = this.menu === "connections" ? null : "connections"; cx.notify(); })
        .child(div().flex_none().text_size(12.5).font_semibold().child(connection.database || "(default database)"))
        .child(div().min_w(0).truncate().text_size(12).text_color(t.dim).child(connection.host))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("▾")))
      .when(Boolean(tag), (el) => el.child(tag))
      .when(wide && Boolean(catalog?.loading), (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child("reading tables…")))
      .child(div().flex_1())
      .child(toggle("explorer-button", "Explorer", this.explorerOpen, () => this.toggleExplorer()))
      .child(toggle("saved", "Saved", this.view === "saved", (cx) => this.showPanel(cx, "saved")))
      .child(toggle("history", "History", this.view === "history", (cx) => this.showPanel(cx, "history")))
      .when(wide, (el) => el.child(toggle("blocking", "Blocking", false, (cx) => this.blocking(cx))))
      .child(toggle("plan", "Plan", false, (cx) => this.request(cx, { plan: true })))
      .child(q.run
        ? button("cancel", q.run.cancelling ? "Cancelling…" : "Cancel", () => this.cancel(q), { danger: true, disabled: q.run.cancelling })
        : button("run", "Run", (cx) => this.request(cx), { primary: true }));
  }

  queryTabs(p, shown) {
    const t = theme();
    return h_flex().id("query-tabs").h(32).px(8).gap(2).items_center().flex_none().bg(t.chrome).border_b(1).border_color(t.border).overflow_x_scroll()
      .children(p.queries.map((q) => {
        const on = q === shown, unsaved = q.file && q.text !== q.saved;
        return h_flex().id(`query-${q.id}`).h(24).px(9).gap(6).items_center().flex_none().rounded(6).cursor_pointer().text_size(12)
          .bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted).when(!on, (el) => el.hover((s) => s.bg(t.hover)))
          .on_click((e, cx) => { if (e.click_count === 2) this.nameQuery(q, { rename: true }); else this.showQuery(p, q); cx.notify(); })
          .child(`${q.run ? "▶ " : ""}${q.name}${unsaved ? " •" : ""}`)
          .when(p.queries.length > 1, (el) => el.child(div().id(`close-${q.id}`).px(3).rounded(4).text_color(t.dim).hover((s) => s.bg(t.raised))
            .on_click((_e, cx) => { cx.stop_propagation(); this.closeQuery(p, q); cx.notify(); }).child("✕")));
      }))
      .child(div().id("add-query").px(8).flex_none().rounded(6).cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.addQuery(cx, p); cx.notify(); }).child("+"));
  }

  message(text, hint) {
    const t = theme();
    return v_flex().size_full().flex_1().items_center().justify_center().gap(6).p(24)
      .child(div().text_size(13.5).text_color(t.muted).whitespace_normal().child(text))
      .when(Boolean(hint), (el) => el.child(div().text_size(12).text_color(t.dim).whitespace_normal().child(hint)));
  }
}

Object.assign(SqlServerView.prototype, editorView, explorerView, resultsView, panelsView);
export default SqlServerView;
