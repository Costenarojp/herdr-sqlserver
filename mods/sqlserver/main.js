// SQL Server console for Herdr: queries the database of the shown space's project.
//
// Every run is one short process (runner.ps1, .NET's SqlClient through Windows PowerShell)
// inside a transaction that is rolled back unless the person chose to commit. sql.js decides
// what runs right away and what asks first. The password stays in the project's .env: the
// runner reads it there, and this view never does.
//
// Props (optional): { folder } pins a project instead of following the shown space;
// { sql } opens with that text in the editor (it is never run by itself).
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, EditorState, Editor, Scrollbar, v_virtual_list } from "gpui-base";
import * as fs from "fs/promises";
import {
  appHome, theme, settings, spaces, panes, agents, hc, exec, run, notify, readTextFile, checking, nextCommand, props, window,
} from "herdr";
import { splitBatches, classify } from "./sql.js";
import { loadConnections, CONFIG_FILE } from "./config.js";
import { toMarkdown, toTsv, countLabel, errorText, agentPrompt, columnWidth, isNumeric, oneLine, grouped, plural } from "./format.js";
import { remember, search } from "./history.js";

const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ROW = 25;
const HEADER = 28;
const GUTTER = 48;
const MIN_COLUMN = 36;
const MIN_PANE = 90;
const MAX_EXEC_MS = 600000;
const SHOWN_CELL = 300; // characters drawn in a cell; the row panel shows the rest

const slash = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
const mono = () => settings().font_family ?? "JetBrains Mono";
const duration = (ms) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`);

function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16).padStart(8, "0");
}

function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
}

function store(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}
function load(key) {
  try { return JSON.parse(localStorage.getItem(key) ?? "null"); } catch { return null; }
}

// Where a space is now: its first terminal's live folder, else where it was made.
function placeOf(space) {
  const tabs = new Set((space.tabs ?? []).map((t) => t.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || space.folder || "";
}

function button(id, text, action, { primary = false, danger = false, disabled = false } = {}) {
  const t = theme();
  return h_flex().id(id).h(28).px(11).items_center().rounded(7).flex_none().border_1()
    .border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
    .text_color(primary ? t.solid_foreground : danger ? t.blocked : t.foreground).text_size(12.5)
    .when(disabled, (el) => el.opacity(0.45))
    .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85))
      .on_click((e, cx) => { cx.stop_propagation(); action(cx, e); cx.notify(); }))
    .child(text);
}

export default class SqlServerView extends View {
  init(_props, cx) {
    const t = theme();
    this.projects = new Map(); // key → project
    this.given = typeof props()?.sql === "string" ? props().sql : null;
    this.shown = null;         // key of the project whose text is in the editor
    this.pending = null;       // a run waiting for the person's yes
    this.view = "results";     // results | history
    this.picking = false;      // the agent list is open
    this.choosing = false;     // the connection list is open
    this.gridHeight = 300;     // the grid's box, measured: a lazy list needs a definite height
    this.resizing = null;      // {move(dx, dy), x, y} while a column or the split is dragged
    this.editorHeight = Number(localStorage.getItem("sqlserver.editor-height")) || 220;
    this.bodyHeight = 600;     // the editor and the results together, measured
    this.before = null;        // the editor when ctrl went down (see runKey)
    this.handle = cx.focus_handle();
    this.editor = EditorState.new({
      language: "sql", tab_size: 4, font_family: mono(), font_size: settings().font_size ?? 13,
      syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6, boolean: t.ansi6, operator: t.ansi6 },
    });
    this.editor.on("change", (_e, cx) => { this.saveText(); cx.notify(); });
    this.editor.on("submit", (e, cx) => { if (e?.secondary) { this.runKey(cx); cx.notify(); } });
    this.search = InputState.new({ placeholder: "Search the history" });
    this.search.on("change", (_e, cx) => cx.notify());
    this.confirmName = InputState.new({ placeholder: "database name" });
    this.confirmName.on("change", (_e, cx) => cx.notify());
    if (checking()) return;

    // Follows the shown space, and shows the seconds of a running query.
    cx.timer.every(1000, (cx) => { if (window()?.visible !== false) this.follow(cx); });
    this.follow(cx);
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "focus") this.editor.focus();
        else if (command === "run") this.request(cx);
        else if (command === "cancel") this.cancel(this.current());
        else if (command === "history") this.view = this.view === "history" ? "results" : "history";
        cx.notify();
      }
    });
  }

  async close() {
    for (const p of this.projects.values()) if (p.run) await fs.writeFile(`${p.run.path}.cancel`, "").catch(() => {});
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
      p = { key, id, folder, machine, connections: null, chosen: localStorage.getItem(`sqlserver.connection.${id}`), error: null, run: null, outcome: null, history: load(`sqlserver.history.${id}`) ?? [] };
      this.projects.set(key, p);
    }
    p.name = pinned ? folder.split("/").pop() : space.name;
    p.space = space?.id;
    return p;
  }

  follow(cx) {
    const p = this.current();
    if (!p) return;
    if (this.shown !== p.key) {
      this.shown = null; // saveText must not write the old text to the new project
      this.editor.set_value(this.given ?? localStorage.getItem(`sqlserver.text.${p.id}`) ?? "");
      this.given = null;
      this.shown = p.key;
      this.pending = null;
      this.picking = this.choosing = false;
      cx.notify();
    }
    if (!p.connections && !p.loading && !p.machine) this.connect(cx, p);
    if (p.run) cx.notify();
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
      cx.notify();
    });
  }

  connection(p) {
    return p?.connections?.find((c) => c.name === p.chosen) ?? p?.connections?.[0] ?? null;
  }

  choose(p, connection) {
    p.chosen = connection.name;
    localStorage.setItem(`sqlserver.connection.${p.id}`, connection.name);
    this.choosing = false;
    this.pending = null; // it was asked for another server
  }

  saveText() {
    const p = this.projects.get(this.shown);
    if (p) try { localStorage.setItem(`sqlserver.text.${p.id}`, this.editor.value()); } catch {}
  }

  // ---------- running ----------

  // ctrl-enter reaches us after the editor handled it, maybe by typing a line break over the
  // selection. The text and selection from when ctrl went down are put back first.
  runKey(cx) {
    const b = this.before;
    if (b && b.shown === this.shown && this.editor.value() !== b.text) {
      this.editor.set_value(b.text);
      this.editor.set_selected_range(b.range);
    }
    this.request(cx);
  }

  // The selection, or everything: {sql, line}, line being where it starts in the editor.
  chosenSql() {
    const text = this.editor.value();
    const { start, end } = this.editor.selected_range();
    const selection = text.slice(Math.min(start, end), Math.max(start, end));
    if (!selection.trim()) return { sql: text, line: 1, selected: false };
    return { sql: selection, line: text.slice(0, Math.min(start, end)).split("\n").length, selected: true };
  }

  // Runs a read right away; anything else waits for an answer in the banner.
  request(cx) {
    const p = this.current();
    const connection = this.connection(p);
    if (!connection || p.run || this.shown !== p.key) return;
    const { sql, line, selected } = this.chosenSql();
    const batches = splitBatches(sql).map((b) => ({ ...b, line: b.line + line - 1 }));
    this.pending = null;
    if (!batches.length) return;
    const { level, reasons } = classify(sql);
    const job = { p, connection, sql, batches, level, reasons, selected };
    if (level === "read") return this.start(cx, job, "rollback");
    this.confirmName.set_value("");
    this.pending = job;
  }

  start(cx, job, mode) {
    const { p, connection, sql, batches } = job;
    this.pending = null;
    if (p.run) return;
    const dir = `${slash(appHome())}/data/sqlserver/run`;
    const path = `${dir}/${p.id}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.json`;
    const current = p.run = { path, startedAt: Date.now(), cancelling: false };
    this.view = "results";
    this.picking = false;
    p.history = remember(load(`sqlserver.history.${p.id}`) ?? p.history, { sql, connection: connection.name, at: Date.now(), mode });
    store(`sqlserver.history.${p.id}`, p.history);
    cx.spawn(async (cx) => {
      let outcome;
      try {
        await fs.mkdir(dir, { recursive: true });
        const { host, port, database, username, passwordKey, encrypt, trustCertificate, envFile } = connection;
        await fs.writeFile(path, JSON.stringify({
          host, port, database, username, passwordKey, encrypt, trustCertificate, envPath: `${p.folder}/${envFile}`,
          mode, timeout: p.timeout, maxRows: p.maxRows, batches,
        }));
        const runs = batches.reduce((n, b) => n + b.count, 0);
        const r = await exec(window()?.platform === "windows" ? "powershell" : "pwsh",
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", `${slash(appHome())}/mods/sqlserver/runner.ps1`, path],
          { timeout: Math.min(MAX_EXEC_MS, (p.timeout * runs + 60) * 1000) });
        try { outcome = JSON.parse(r.stdout); } catch { throw new Error((r.stderr || r.stdout).trim().slice(0, 1000) || `The runner ended with code ${r.code} and no answer`); }
      } catch (e) {
        const unsure = mode !== "rollback" ? " It is not known whether the changes were saved: check before running it again." : "";
        outcome = { fatal: `${e.message ?? e}${unsure}`, messages: [], results: [], ms: Date.now() - current.startedAt, ended: "unknown" };
        await fs.unlink(path).catch(() => {});
        await fs.writeFile(`${path}.cancel`, "").catch(() => {}); // it may still be running
      }
      Object.assign(outcome, { sql, connection, mode, writes: job.level !== "read" || outcome.escaped, at: Date.now() });
      for (const result of outcome.results) result.widths = result.columns.map((_c, i) => columnWidth(result, i, 7.3));
      p.outcome = outcome;
      const failed = outcome.fatal || outcome.escaped || outcome.messages.some((m) => m.kind === "error");
      p.tab = outcome.results.length && !failed ? 0 : "messages";
      p.row = null;
      p.run = null;
      cx.notify();
    });
  }

  cancel(p) {
    if (!p?.run || p.run.cancelling) return;
    p.run.cancelling = true;
    fs.writeFile(`${p.run.path}.cancel`, "").catch((e) => notify({ title: "SQL Server", body: `Could not cancel: ${e.message ?? e}`, level: "error" }));
  }

  // Puts the cursor on an error's line, when the editor still has the text that failed.
  goToLine(line) {
    const text = this.editor.value();
    let from = 0;
    for (let n = 1; n < line; n++) {
      const next = text.indexOf("\n", from);
      if (next < 0) break;
      from = next + 1;
    }
    const end = text.indexOf("\n", from);
    this.editor.set_selected_range({ start: from, end: end < 0 ? text.length : end });
    this.editor.focus();
  }

  // ---------- agents ----------

  agentsFor(p) {
    const all = agents();
    const mine = all.filter((a) => a.space === p.space);
    return mine.length ? mine : all;
  }

  shownResult(p) {
    return typeof p.tab === "number" ? p.outcome?.results[p.tab] ?? null : null;
  }

  send(p, agent) {
    this.picking = false;
    const o = p.outcome;
    const outcome = o.fatal ? { ...o, messages: [...o.messages, { kind: "error", number: 0, class: 0, line: 0, procedure: "", text: o.fatal }] } : o;
    const text = agentPrompt({ sql: o.sql, connection: o.connection, outcome, result: this.shownResult(p) ?? o.results[0] ?? null });
    hc(["send", agent.address, text]).then((r) => {
      if (r.code !== 0) return notify({ title: "SQL Server", body: (r.stderr || r.stdout).trim() || "Could not send it.", level: "error" });
      notify({ title: "SQL Server", body: `Sent to ${agent.app ?? agent.title}`, level: "success", timeout: 2500 });
      run("agent.focus", { terminal: agent.address });
    });
  }

  copy(cx, text, what) {
    cx.write_to_clipboard(text);
    notify({ title: "SQL Server", body: `Copied ${what}`, level: "success", timeout: 1800 });
  }

  // ---------- drawing ----------

  render() {
    const t = theme();
    const p = this.current();
    const root = v_flex().id("sqlserver").size_full().min_h(0).bg(t.surface).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_modifiers_changed((e) => {
        if (e.modifiers.control || e.modifiers.platform) this.before ??= { shown: this.shown, text: this.editor.value(), range: this.editor.selected_range() };
        else this.before = null;
      })
      .on_key_down((e, cx) => {
        if (e.key === "f5") this.request(cx);
        else if (e.key === "escape" && (this.pending || this.picking || this.choosing)) { this.pending = null; this.picking = this.choosing = false; }
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .on_window_mouse_move((e, cx) => {
        const r = this.resizing;
        if (!r) return;
        if (e.pressed_button !== "left") this.resizing = null;
        else {
          const zoom = settings().zoom ?? 1; // positions are window px
          r.move((e.position.x - r.x) / zoom, (e.position.y - r.y) / zoom);
        }
        cx.notify();
      })
      .on_window_mouse_up("left", (_e, cx) => { if (this.resizing) { this.resizing = null; cx.notify(); } });
    if (!p) return root.child(this.message("Open a space with a project folder to query its database."));
    if (p.machine) return root.child(this.message("This space is on another machine.", "The console reads the .env of projects on this computer only."));
    if (!p.connections) return root.child(this.message("Looking for the connection…"));
    const connection = this.connection(p);
    if (!connection) return root.child(this.setup(p));
    return root
      .child(this.header(p, connection))
      .when(this.choosing, (el) => el.child(this.connectionList(p, connection)))
      .when(Boolean(p.error), (el) => el.child(this.note(p.error, t.blocked)))
      .when(this.pending?.p === p, (el) => el.child(this.confirmation(this.pending)))
      .child(v_flex().id("body").flex_1().min_h(0)
        .on_size_change((size, cx) => { this.bodyHeight = Math.floor(size.height / (settings().zoom ?? 1)); cx.notify(); })
        .child(div().id("sql-editor").h(this.paneHeight()).flex_none().bg(t.background).child(Editor.new(this.editor).size_full()))
        .child(this.divider())
        .child(div().flex_1().min_h(0).child(this.view === "history" ? this.historyView(p) : this.results(p))));
  }

  paneHeight() {
    return Math.max(MIN_PANE, Math.min(this.editorHeight, this.bodyHeight - MIN_PANE));
  }

  divider() {
    const t = theme();
    return div().id("split").h(5).flex_none().cursor_row_resize().border_t(1).border_color(t.border).hover((s) => s.bg(t.accent))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        const height = this.paneHeight();
        this.resizing = { x: e.position.x, y: e.position.y, move: (_dx, dy) => {
          this.editorHeight = Math.round(Math.max(MIN_PANE, Math.min(height + dy, this.bodyHeight - MIN_PANE)));
          localStorage.setItem("sqlserver.editor-height", String(this.editorHeight));
        } };
      });
  }

  message(text, hint) {
    const t = theme();
    return v_flex().flex_1().items_center().justify_center().gap(6).p(24)
      .child(div().text_size(13.5).text_color(t.muted).whitespace_normal().child(text))
      .when(Boolean(hint), (el) => el.child(div().text_size(12).text_color(t.dim).whitespace_normal().child(hint)));
  }

  note(text, color) {
    const t = theme();
    return div().px(12).py(7).flex_none().text_size(12.5).text_color(color).bg(t.background).border_b(1).border_color(t.border).whitespace_normal().child(text);
  }

  setup(p) {
    const t = theme();
    return v_flex().flex_1().p(20).gap(10)
      .child(div().text_size(14).font_semibold().child("No SQL Server connection found"))
      .when(Boolean(p.error), (el) => el.child(div().text_color(t.blocked).whitespace_normal().child(p.error)))
      .child(div().text_color(t.muted).whitespace_normal().child(`Looked in ${p.folder} for a .env with DB_CONNECTION=sqlsrv, DB_HOST, DB_DATABASE, DB_USERNAME and DB_PASSWORD, and for ${CONFIG_FILE} (see the README).`))
      .child(h_flex().child(button("reload", p.loading ? "Looking…" : "Look again", (cx) => this.connect(cx, p), { primary: true, disabled: p.loading })));
  }

  riskTag(connection) {
    const t = theme();
    if (connection.risk === "development") return null;
    const color = connection.risk === "production" ? t.blocked : t.working;
    return div().flex_none().px(6).rounded(4).border_1().border_color(color).text_color(color).text_size(11).font_semibold()
      .child(connection.risk === "production" ? "PRODUCTION" : "not marked as development");
  }

  header(p, connection) {
    const t = theme();
    const tag = this.riskTag(connection);
    return h_flex().h(44).px(12).gap(8).items_center().flex_none().bg(t.chrome).border_b(1).border_color(t.border)
      .child(div().flex_none().text_size(14).font_semibold().child("SQL Server"))
      .child(h_flex().id("connection").min_w(0).h(28).px(9).gap(6).items_center().rounded(7).border_1().border_color(t.input).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.choosing = !this.choosing; cx.notify(); })
        .child(div().flex_none().text_size(12.5).font_semibold().child(connection.database || "(default database)"))
        .child(div().min_w(0).truncate().text_size(12).text_color(t.dim).child(connection.host))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("▾")))
      .when(Boolean(tag), (el) => el.child(tag))
      .child(div().flex_1())
      .child(button("history", this.view === "history" ? "Results" : "History", () => { this.view = this.view === "history" ? "results" : "history"; }))
      .child(p.run
        ? button("cancel", p.run.cancelling ? "Cancelling…" : "Cancel", () => this.cancel(p), { danger: true, disabled: p.run.cancelling })
        : button("run", "Run", (cx) => this.request(cx), { primary: true }));
  }

  connectionList(p, chosen) {
    const t = theme();
    return v_flex().px(12).py(8).gap(2).flex_none().bg(t.raised).border_b(1).border_color(t.border)
      .children(p.connections.map((c, i) => {
        const tag = this.riskTag(c);
        return h_flex().id(`connection-${i}`).h(28).px(8).gap(8).items_center().rounded(6).cursor_pointer().when(c === chosen, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.choose(p, c); cx.notify(); })
          .child(div().flex_none().font_semibold().text_size(12.5).child(c.name))
          .child(div().min_w(0).truncate().text_size(12).text_color(t.dim).child(`${c.database || "default database"} on ${c.host} as ${c.username || "this Windows user"}`))
          .when(Boolean(tag), (el) => el.child(tag));
      }))
      .child(h_flex().pt(4).gap(8).items_center()
        .child(button("reload-connections", "Reload", (cx) => this.connect(cx, p)))
        .child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(`More connections, the timeout (${p.timeout} s) and the row limit (${p.maxRows}): ${CONFIG_FILE}`)));
  }

  confirmation(job) {
    const t = theme();
    const { connection, level, reasons, p } = job;
    const production = connection.risk === "production";
    const named = !production || this.confirmName.value().trim().toLowerCase() === connection.database.toLowerCase();
    const shown = reasons.slice(0, 6);
    return v_flex().px(12).py(10).gap(8).flex_none().bg(t.raised).border_b(1).border_color(level === "direct" || production ? t.blocked : t.working)
      .child(div().font_semibold().whitespace_normal().child(`${job.selected ? "The selection" : "This"} can change ${connection.database || "the database"} on ${connection.host}`))
      .child(v_flex().children(shown.map((r, i) => div().id(`reason-${i}`).font_family(mono()).text_size(12).text_color(t.working).truncate().child(r)))
        .when(reasons.length > shown.length, (el) => el.child(div().text_size(12).text_color(t.dim).child(`and ${reasons.length - shown.length} more`))))
      .child(div().text_size(12).text_color(t.muted).whitespace_normal().child(level === "direct"
        ? "It can't run inside a transaction of ours, so nothing here can undo it."
        : "Run and roll back shows what it would do and undoes it. Identity values stay used, and a procedure that ends the transaction itself can still save changes."))
      .when(production, (el) => el.child(h_flex().gap(8).items_center()
        .child(div().flex_none().text_size(12.5).text_color(t.blocked).child(`Production. To save changes, type ${connection.database}:`))
        .child(div().w(220).child(Input.new(this.confirmName).h(28).px(8).rounded(7).border_1().border_color(t.input).bg(t.background).text_size(12.5)))))
      .child(h_flex().gap(8)
        .when(level === "write", (el) => el
          .child(button("run-rollback", "Run and roll back", (cx) => this.start(cx, job, "rollback"), { primary: true, disabled: Boolean(p.run) }))
          .child(button("run-commit", "Run and commit", (cx) => this.start(cx, job, "commit"), { danger: true, disabled: Boolean(p.run) || !named })))
        .when(level === "direct", (el) => el.child(button("run-direct", "Run as it is", (cx) => this.start(cx, job, "direct"), { danger: true, disabled: Boolean(p.run) || !named })))
        .child(button("dismiss", "Don't run", () => { this.pending = null; })));
  }

  tab(id, text, on, action, color) {
    const t = theme();
    return h_flex().id(id).flex_none().px(9).h(26).items_center().rounded(6).text_size(12).cursor_pointer()
      .bg(on ? t.selected : t.surface).text_color(color ?? (on ? t.foreground : t.muted)).border_1().border_color(on ? t.input : t.border)
      .on_click((_e, cx) => { action(); cx.notify(); }).child(text);
  }

  results(p) {
    const t = theme();
    if (p.run) {
      return h_flex().size_full().items_center().justify_center().gap(8)
        .child(div().text_color(t.working).frames(SPIN, 90).child(SPIN[0]))
        .child(div().text_color(t.muted).child(`${p.run.cancelling ? "Cancelling" : "Running"} · ${Math.round((Date.now() - p.run.startedAt) / 1000)} s`));
    }
    const o = p.outcome;
    if (!o) return v_flex().size_full().child(this.message("Ctrl+Enter or F5 runs the selection, or everything.", "Reads run right away. Anything that writes asks first."));
    const errors = o.messages.filter((m) => m.kind === "error").length + (o.fatal ? 1 : 0);
    const result = this.shownResult(p);
    const agentList = this.agentsFor(p);
    const label = agentList.length === 1 ? `Send to agent · ${agentList[0].app ?? agentList[0].title}` : "Send to agent";
    const committed = o.ended === "committed";
    const status = o.cancelled ? "Cancelled" : errors ? "Failed" : result ? countLabel(result) : "Done";
    return v_flex().size_full().min_h(0).bg(t.surface)
      .child(h_flex().id("result-bar").px(10).py(7).gap(6).items_center().flex_none().border_b(1).border_color(t.border)
        .child(h_flex().id("result-tabs").flex_1().min_w(0).gap(4).overflow_x_scroll()
          .children(o.results.map((r, i) => this.tab(`result-${i}`, o.results.length === 1 ? "Result" : `Result ${i + 1} (${grouped(r.count)})`, p.tab === i, () => { p.tab = i; p.row = null; })))
          .child(this.tab("messages", errors ? `Messages · ${plural(errors, "error")}` : "Messages", p.tab === "messages", () => { p.tab = "messages"; }, errors ? t.blocked : null)))
        .child(div().flex_none().text_size(12).text_color(errors ? t.blocked : t.dim).child(`${status} · ${duration(o.ms)}`))
        .when(o.writes, (el) => el.child(div().flex_none().text_size(12).font_semibold().text_color(o.escaped || committed ? t.working : t.dim).child(o.escaped ? "transaction ended early" : o.ended)))
        .when(Boolean(result), (el) => el
          .child(button("copy-tsv", "Copy", (cx) => this.copy(cx, toTsv(result), `${plural(result.rows.length, "row")}, ready for a spreadsheet`)))
          .child(button("copy-md", "Copy Markdown", (cx) => this.copy(cx, toMarkdown(result, result.rows.length), `${plural(result.rows.length, "row")} as Markdown`))))
        .child(button("send", label, () => { if (agentList.length === 1) this.send(p, agentList[0]); else this.picking = !this.picking; }, { disabled: !agentList.length })))
      .when(this.picking, (el) => el.child(this.agentPicker(p, agentList)))
      .when(Boolean(o.escaped), (el) => el.child(this.note("The batch, or a procedure it called, ended the transaction itself: what it changed may have been saved. Nothing after it ran.", t.working)))
      .child(result ? this.grid(p, result) : this.messages(p, o));
  }

  agentPicker(p, agentList) {
    const t = theme();
    return v_flex().gap(4).p(8).flex_none().bg(t.background).border_b(1).border_color(t.border)
      .child(div().text_size(11.5).text_color(t.dim).child("Send to which agent?"))
      .children(agentList.map((a) => h_flex().id(`agent-${a.address}`).gap(8).px(8).h(28).items_center().rounded(6).cursor_pointer()
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.send(p, a); cx.notify(); })
        .child(div().text_size(12.5).font_semibold().child(a.app ?? a.title))
        .child(div().text_size(11.5).text_color(t.dim).truncate().child(`${a.space_name} · ${a.tab_name || "tab " + a.tab_index}`))));
  }

  messages(p, o) {
    const t = theme();
    const inEditor = this.shown === p.key;
    const rows = o.messages.map((m, i) => {
      if (m.kind === "error") {
        const link = inEditor && !m.procedure && m.line > 0;
        return div().id(`message-${i}`).text_color(t.blocked).whitespace_normal().child(errorText(m))
          .when(link, (el) => el.cursor_pointer().hover((s) => s.opacity(0.8)).on_click(() => this.goToLine(m.line)));
      }
      const text = m.kind === "count" ? `(${plural(Number(m.text), "row")} affected)` : m.text;
      return div().id(`message-${i}`).text_color(m.kind === "count" ? t.dim : t.foreground).whitespace_normal().child(text || " ");
    });
    return v_flex().id("message-list").flex_1().min_h(0).overflow_y_scrollbar().p(12).gap(5).font_family(mono()).text_size(12.5)
      .when(Boolean(o.fatal), (el) => el.child(div().text_color(t.blocked).whitespace_normal().child(o.fatal)))
      .when(Boolean(o.cancelled), (el) => el.child(div().text_color(t.working).child("Cancelled.")))
      .children(rows)
      .when(!rows.length && !o.fatal && !o.cancelled, (el) => el.child(div().text_color(t.dim).child("Done, with no messages.")));
  }

  grid(p, result) {
    const t = theme();
    if (!result.columns.length) return this.message("No columns.");
    const { widths, columns, rows } = result;
    const total = widths.reduce((a, b) => a + b, GUTTER);
    const list = `rows-${p.id}-${p.outcome.at}-${p.tab}`;
    const cell = (i) => div().w(widths[i]).h_full().flex_none().px(8).pt(3).overflow_hidden().border_r(1).border_color(t.border);
    const header = h_flex().h(HEADER).flex_none().w(total).bg(t.chrome).border_b(1).border_color(t.border)
      .child(div().w(GUTTER).flex_none())
      .children(columns.map((c, i) => h_flex().id(`head-${i}`).w(widths[i]).h_full().flex_none().items_center().relative().border_r(1).border_color(t.border)
        .child(div().flex_1().min_w(0).px(8).truncate().font_semibold().text_size(12).when(!c.name, (el) => el.text_color(t.dim)).child(c.name || "(no name)"))
        .child(div().id(`resize-${i}`).absolute().right(0).top(0).w(7).h_full().cursor_col_resize().hover((s) => s.bg(t.accent))
          .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); const width = widths[i]; this.resizing = { x: e.position.x, y: e.position.y, move: (dx) => { widths[i] = Math.max(MIN_COLUMN, Math.round(width + dx)); } }; }))));
    const draw = (range) => rows.slice(range.start, range.end).map((row, k) => {
      const index = range.start + k;
      return h_flex().h(ROW).w(total).flex_none().border_b(1).border_color(t.border)
        .bg(p.row === index ? t.selected : t.surface)
        .child(div().w(GUTTER).flex_none().px(8).text_right().text_size(11).text_color(t.dim).child(String(index + 1)))
        .children(row.map((v, i) => cell(i).child(div().truncate()
          .when(isNumeric(columns[i]), (el) => el.text_right())
          .when(v === null, (el) => el.text_color(t.dim))
          .child(v === null ? "NULL" : oneLine(v.length > SHOWN_CELL ? v.slice(0, SHOWN_CELL) : v) || " "))));
    });
    const table = div().relative().flex_1().min_w(0).h_full()
      .child(div().id(`${list}-x`).size_full().overflow_x_scrollbar()
        .child(v_flex().w(total).h_full().font_family(mono()).text_size(12)
          .child(header)
          .child(div().h(Math.max(ROW, this.gridHeight - HEADER)).flex_none().child(v_virtual_list(list, rows.length, ROW, (i) => String(i), draw)
            .on_item_click((key, cx) => { p.row = p.row === Number(key) ? null : Number(key); cx.notify(); }).size_full()))))
      .child(Scrollbar.vertical(list).viewport_from_layout().absolute().inset_0());
    return h_flex().id("grid").flex_1().min_h(0).items_start()
      .on_size_change((size, cx) => { this.gridHeight = Math.floor(size.height / (settings().zoom ?? 1)); cx.notify(); })
      .child(table)
      .when(p.row !== null && Boolean(rows[p.row]), (el) => el.child(this.rowPanel(p, result, rows[p.row])));
  }

  // One row, a field per line with its whole value; a click copies it.
  rowPanel(p, result, row) {
    const t = theme();
    return v_flex().w(320).h_full().flex_none().border_l(1).border_color(t.border).bg(t.background)
      .child(h_flex().h(32).px(10).flex_none().items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().text_size(12).font_semibold().child(`Row ${p.row + 1}`))
        .child(div().id("close-row").px(6).cursor_pointer().text_color(t.muted).on_click((_e, cx) => { p.row = null; cx.notify(); }).child("✕")))
      .child(v_flex().id("row-fields").flex_1().min_h(0).overflow_y_scrollbar().p(6)
        .children(result.columns.map((c, i) => v_flex().id(`field-${i}`).px(6).py(4).rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.copy(cx, row[i] ?? "", c.name || "the value"))
          .child(h_flex().gap(6).text_size(11).text_color(t.dim).child(div().min_w(0).truncate().child(c.name || "(no name)")).child(div().flex_none().child(c.type)))
          .child(div().font_family(mono()).text_size(12).whitespace_normal().when(row[i] === null, (el) => el.text_color(t.dim)).child(row[i] === null ? "NULL" : row[i] || " ")))));
  }

  historyView(p) {
    const t = theme();
    const entries = search(p.history, this.search.value());
    return v_flex().size_full().min_h(0).bg(t.surface)
      .child(h_flex().px(10).py(7).gap(8).items_center().flex_none().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).child(Input.new(this.search).h(28).px(8).rounded(7).border_1().border_color(t.input).bg(t.background).text_size(12.5)))
        .child(button("clear-history", "Clear", () => { p.history = []; store(`sqlserver.history.${p.id}`, []); }, { disabled: !p.history.length })))
      .child(v_flex().id("history-list").flex_1().min_h(0).overflow_y_scrollbar().py(4)
        .children(entries.map((e, i) => h_flex().id(`entry-${i}`).h(28).px(12).gap(10).items_center().flex_none().cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.restore(e.sql); cx.notify(); })
          .child(div().w(86).flex_none().text_size(11.5).text_color(t.dim).child(ago(e.at)))
          .child(div().flex_1().min_w(0).truncate().font_family(mono()).text_size(12).child(oneLine(e.sql.trim()).slice(0, 300)))
          .when(e.mode !== "rollback", (el) => el.child(div().flex_none().text_size(11).text_color(t.working).child(e.mode === "commit" ? "commit" : "as is")))
          .child(div().flex_none().text_size(11.5).text_color(t.dim).child(e.connection))))
        .when(!entries.length, (el) => el.child(div().p(12).text_color(t.dim).child(p.history.length ? "Nothing matches." : "No queries yet."))));
  }

  // Puts a query from the history in the editor, after what is there already.
  restore(sql) {
    const text = this.editor.value();
    if (text.trim() === sql.trim()) return this.editor.focus();
    const before = text.trim() ? `${text.replace(/\s+$/, "")}\n\n` : "";
    this.editor.set_value(before + sql);
    this.editor.set_selected_range({ start: before.length, end: before.length + sql.length });
    this.saveText();
    this.view = "results";
    this.editor.focus();
  }
}
