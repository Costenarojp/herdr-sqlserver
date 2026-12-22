// Questions before a run, what agents ask for, the history and the saved queries.
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState } from "gpui-base";
import { theme, notify, readTextFile, writeTextFile, exec, window } from "herdr";
import { classify } from "./sql.js";
import { CONFIG_FILE } from "./config.js";
import { oneLine } from "./format.js";
import { search } from "./history.js";
import { button, field, mono, ago, store } from "./ui.js";

const SAVED = ".herdr/sql";
const psQuote = (text) => `'${text.replace(/'/g, "''")}'`;

// fs/promises only reaches the app's own folders, so the project's go through a process.
async function savedNames(dir) {
  const r = window()?.platform === "windows"
    ? await exec("powershell", ["-NoProfile", "-Command", `[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-ChildItem -LiteralPath ${psQuote(dir)} -Filter *.sql -File -Name -ErrorAction SilentlyContinue`], { timeout: 15000 })
    : await exec("sh", ["-c", 'cd "$1" 2>/dev/null && ls -1', "list", dir], { timeout: 15000 });
  return r.stdout.split(/\r?\n/).filter((n) => /\.sql$/i.test(n)).map((n) => n.slice(0, -4)).sort((a, b) => a.localeCompare(b));
}

async function makeFolder(dir) {
  const r = window()?.platform === "windows"
    ? await exec("powershell", ["-NoProfile", "-Command", `$ErrorActionPreference = 'Stop'; [void][IO.Directory]::CreateDirectory(${psQuote(dir)})`], { timeout: 15000 })
    : await exec("mkdir", ["-p", dir], { timeout: 15000 });
  if (r.code !== 0) throw new Error(r.stderr.trim() || `Could not make ${dir}`);
}

const fileName = (name) => name.replace(/[\\/:*?"<>|\x00-\x1f]+/g, "-").replace(/^[.\s]+|[.\s]+$/g, "").slice(0, 80);

export default {
  showPanel(cx, view) {
    this.view = this.view === view ? "results" : view;
    if (this.view === "saved") this.listSaved(cx, this.current());
    if (this.view === "history") this.search.focus();
  },

  setup(p) {
    const t = theme();
    return v_flex().flex_1().p(20).gap(10)
      .child(div().text_size(14).font_semibold().child("No SQL Server connection found"))
      .when(Boolean(p.error), (el) => el.child(div().text_color(t.blocked).whitespace_normal().child(p.error)))
      .child(div().text_color(t.muted).whitespace_normal().child(`Looked in ${p.folder} for a .env with DB_CONNECTION=sqlsrv, DB_HOST, DB_DATABASE, DB_USERNAME and DB_PASSWORD, and for ${CONFIG_FILE} (see the README).`))
      .child(h_flex().child(button("reload", p.loading ? "Looking…" : "Look again", (cx) => this.connect(cx, p), { primary: true, disabled: p.loading })));
  },

  riskTag(connection) {
    const t = theme();
    if (connection.risk === "development") return null;
    const color = connection.risk === "production" ? t.blocked : t.working;
    return div().flex_none().px(6).rounded(4).border_1().border_color(color).text_color(color).text_size(11).font_semibold()
      .child(connection.risk === "production" ? "PRODUCTION" : "not marked as development");
  },

  connectionList(p, chosen) {
    const t = theme();
    return v_flex().px(12).py(8).gap(2).flex_none().bg(t.raised).border_b(1).border_color(t.border)
      .children(p.connections.map((c, i) => {
        const tag = this.riskTag(c);
        return h_flex().id(`connection-${i}`).h(28).px(8).gap(8).items_center().rounded(6).cursor_pointer().when(c === chosen, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.choose(cx, p, c); cx.notify(); })
          .child(div().flex_none().font_semibold().text_size(12.5).child(c.name))
          .child(div().min_w(0).truncate().text_size(12).text_color(t.dim).child(`${c.database || "default database"} on ${c.host} as ${c.username || "this Windows user"}`))
          .when(Boolean(tag), (el) => el.child(tag));
      }))
      .child(h_flex().pt(4).gap(8).items_center()
        .child(button("reload-connections", "Reload", (cx) => this.connect(cx, p)))
        .child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(`More connections, the timeout (${p.timeout} s) and the row limit (${p.maxRows}): ${CONFIG_FILE}`)));
  },

  // ---------- questions ----------

  variablesForm(job) {
    const t = theme();
    return v_flex().px(12).py(10).gap(8).flex_none().bg(t.raised).border_b(1).border_color(t.border)
      .child(div().font_semibold().child("Values for this query"))
      .children(job.fields.map((f) => h_flex().gap(8).items_center()
        .child(div().w(160).flex_none().truncate().font_family(mono()).text_size(12.5).child(f.name))
        .child(div().w(320).child(field(f.input)))))
      .child(div().text_size(12).text_color(t.dim).whitespace_normal().child("Numbers and NULL go as they are, anything else as a text between quotes."))
      .child(h_flex().gap(8)
        .child(button("variables-run", job.plan ? "Plan" : "Run", (cx) => this.answerVariables(cx), { primary: true }))
        .child(button("variables-cancel", "Cancel", () => { this.asking = null; })));
  },

  confirmation(job) {
    const t = theme();
    const { connection, level, reasons, q } = job;
    const production = connection.risk === "production";
    const named = !production || this.confirmName.value().trim().toLowerCase() === connection.database.toLowerCase();
    const shown = reasons.slice(0, 6), busy = Boolean(q.run);
    return v_flex().px(12).py(10).gap(8).flex_none().bg(t.raised).border_b(1).border_color(level === "direct" || production ? t.blocked : t.working)
      .child(div().font_semibold().whitespace_normal().child(`${job.what} can change ${connection.database || "the database"} on ${connection.host}`))
      .child(v_flex().children(shown.map((r, i) => div().id(`reason-${i}`).font_family(mono()).text_size(12).text_color(t.working).truncate().child(r)))
        .when(reasons.length > shown.length, (el) => el.child(div().text_size(12).text_color(t.dim).child(`and ${reasons.length - shown.length} more`))))
      .child(div().text_size(12).text_color(t.muted).whitespace_normal().child(level === "direct"
        ? "It can't run inside a transaction of ours, so nothing here can undo it."
        : "See what changes runs it, lists the rows it touched before and after, and undoes it. Identity values stay used, and a procedure that ends the transaction itself can still save changes."))
      .when(production, (el) => el.child(h_flex().gap(8).items_center()
        .child(div().flex_none().text_size(12.5).text_color(t.blocked).child(`Production. To save changes, type ${connection.database}:`))
        .child(div().w(220).child(field(this.confirmName)))))
      .child(h_flex().gap(8).flex_wrap()
        .when(level === "write", (el) => el
          .child(button("run-compare", "See what changes", (cx) => this.start(cx, job, "rollback", { compare: true }), { primary: true, disabled: busy }))
          .child(button("run-rollback", "Run and roll back", (cx) => this.start(cx, job, "rollback"), { disabled: busy }))
          .child(button("run-commit", "Run and commit", (cx) => this.start(cx, job, "commit"), { danger: true, disabled: busy || !named })))
        .when(level === "direct", (el) => el.child(button("run-direct", "Run as it is", (cx) => this.start(cx, job, "direct"), { danger: true, disabled: busy || !named })))
        .child(button("dismiss", "Don't run", () => this.dontRun())));
  },

  requestBanner(p, request, connection) {
    const t = theme();
    const { level, reasons } = classify(request.sql);
    const lines = request.sql.trim().split(/\r?\n/);
    return v_flex().id(`request-${request.id}`).px(12).py(10).gap(6).flex_none().bg(t.raised).border_b(1).border_color(t.accent)
      .child(div().font_semibold().whitespace_normal().child(`${request.from || "An agent"} asks to run this on ${connection.database} (${connection.host})`))
      .when(Boolean(request.why), (el) => el.child(div().text_size(12.5).text_color(t.muted).whitespace_normal().child(String(request.why).slice(0, 400))))
      .child(v_flex().p(8).rounded(6).bg(t.background).font_family(mono()).text_size(12)
        .children(lines.slice(0, 8).map((l) => div().truncate().child(l || " ")))
        .when(lines.length > 8, (el) => el.child(div().text_color(t.dim).child(`… ${lines.length - 8} more lines`))))
      .when(level !== "read", (el) => el.child(div().text_size(12).text_color(t.working).truncate().child(`Writes: ${reasons.join(", ")}`)))
      .child(h_flex().gap(8).items_center()
        .child(button(`request-run-${request.id}`, level === "read" ? "Run and answer" : "Review and run", (cx) => this.openRequest(cx, p, request, { start: true }), { primary: true }))
        .child(button(`request-open-${request.id}`, "Open in a tab", (cx) => this.openRequest(cx, p, request, { start: false })))
        .child(button(`request-refuse-${request.id}`, "Refuse", (cx) => this.refuseRequest(cx, request), { danger: true }))
        .child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child("The agent gets the answer: the rows or the error.")));
  },

  // ---------- saved queries: .herdr/sql/*.sql in the project, to share through git ----------

  listSaved(cx, p) {
    if (!p) return;
    cx.spawn(async (cx) => { p.saved = await savedNames(`${p.folder}/${SAVED}`).catch(() => p.saved ?? []); cx.notify(); });
  },

  nameQuery(q, { rename = false } = {}) {
    const input = InputState.new({ placeholder: "a name", value: /^(Query \d+|From an agent)$/.test(q.name) ? "" : q.name });
    input.on("submit", (_e, cx) => { this.named(cx); cx.notify(); });
    this.naming = { q, input, rename: rename && !q.file };
    input.focus();
  },

  save(cx) {
    const q = this.query();
    if (!q) return;
    if (!q.file) return this.nameQuery(q);
    this.writeSaved(cx, this.current(), q, q.file);
  },

  named(cx) {
    const { q, input, rename } = this.naming;
    const name = fileName(input.value());
    if (!name) return;
    this.naming = null;
    if (rename) { q.name = name; this.keep(q); q.editor.focus(); return; }
    this.writeSaved(cx, this.current(), q, name);
  },

  writeSaved(cx, p, q, name) {
    const path = `${p.folder}/${SAVED}/${name}.sql`;
    const text = q.editor.value();
    cx.spawn(async (cx) => {
      try {
        const there = await readTextFile(path);
        if (there !== null && there.replace(/\r\n/g, "\n") !== q.saved?.replace(/\r\n/g, "\n") && there !== text) {
          const why = q.file === name ? "the file changed since it was opened (open it again from Saved to see it)" : "there is already a query with that name";
          throw new Error(why);
        }
        if (there === null) await makeFolder(`${p.folder}/${SAVED}`);
        await writeTextFile(path, text, there);
        Object.assign(q, { file: name, name, saved: text });
        this.keep(q);
        this.listSaved(cx, p);
        notify({ title: "SQL Server", body: `Saved in ${SAVED}/${name}.sql`, level: "success", timeout: 2500 });
      } catch (e) { notify({ title: "SQL Server", body: `Not saved: ${e.message ?? e}`, level: "error" }); }
      q.editor.focus();
      cx.notify();
    });
  },

  openSaved(cx, p, name) {
    const open = p.queries.find((q) => q.file === name);
    cx.spawn(async (cx) => {
      const text = await readTextFile(`${p.folder}/${SAVED}/${name}.sql`).catch(() => null);
      if (text === null) notify({ title: "SQL Server", body: `Could not read ${name}.sql`, level: "error" });
      else if (open && (open.text !== open.saved || open.saved === text)) this.showQuery(p, open);
      else if (open) { open.quiet = true; open.editor.set_value(text); open.quiet = false; Object.assign(open, { text, saved: text }); this.keep(open); this.showQuery(p, open); }
      else this.addQuery(cx, p, { text, name, file: name });
      this.view = "results";
      cx.notify();
    });
  },

  namingBar(p) {
    const t = theme();
    const { q, input, rename } = this.naming;
    return h_flex().px(12).py(8).gap(8).items_center().flex_none().bg(t.raised).border_b(1).border_color(t.border)
      .child(div().flex_none().text_size(12.5).child(rename ? "Rename the tab:" : "Save as:"))
      .child(div().w(280).child(field(input)))
      .child(button("naming-ok", rename ? "Rename" : "Save", (cx) => this.named(cx), { primary: true }))
      .child(button("naming-cancel", "Cancel", () => { this.naming = null; q.editor.focus(); }))
      .when(!rename, (el) => el.child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(`${SAVED}/ in ${p.name}. Write {{name}} in a query to be asked for a value.`)));
  },

  savedView(p) {
    const t = theme();
    const names = p.saved;
    return v_flex().size_full().min_h(0).bg(t.surface)
      .child(h_flex().px(12).py(7).gap(8).items_center().flex_none().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(`${SAVED}/*.sql: commit them to share them with the team`))
        .child(button("save-this", "Save this query", (cx) => this.save(cx), { small: true })))
      .child(v_flex().id("saved-list").flex_1().min_h(0).overflow_y_scrollbar().py(4)
        .children((names ?? []).map((n, i) => h_flex().id(`saved-${i}`).h(28).px(12).gap(10).items_center().flex_none().cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.openSaved(cx, p, n); cx.notify(); })
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).child(n))
          .when(p.queries.some((q) => q.file === n), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("open")))))
        .when(!names?.length, (el) => el.child(div().p(12).text_color(t.dim).whitespace_normal().child(names ? "Nothing saved yet. Ctrl+S saves the query you are in." : "Looking…"))));
  },

  // ---------- history ----------

  historyView(p) {
    const t = theme();
    const entries = search(p.history, this.search.value());
    const marks = { commit: "commit", direct: "as is", draft: "not run" };
    return v_flex().size_full().min_h(0).bg(t.surface)
      .child(h_flex().px(10).py(7).gap(8).items_center().flex_none().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).child(field(this.search)))
        .child(button("clear-history", "Clear", () => { p.history = []; store(`sqlserver.history.${p.id}`, []); }, { disabled: !p.history.length })))
      .child(v_flex().id("history-list").flex_1().min_h(0).overflow_y_scrollbar().py(4)
        .children(entries.map((e, i) => h_flex().id(`entry-${i}`).h(28).px(12).gap(10).items_center().flex_none().cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.addQuery(cx, p, { text: e.sql }); this.view = "results"; cx.notify(); })
          .child(div().w(86).flex_none().text_size(11.5).text_color(t.dim).child(ago(e.at)))
          .child(div().flex_1().min_w(0).truncate().font_family(mono()).text_size(12).child(oneLine(e.sql.trim()).slice(0, 300)))
          .when(Boolean(marks[e.mode]), (el) => el.child(div().flex_none().text_size(11).text_color(t.working).child(marks[e.mode] ?? "")))
          .child(div().flex_none().text_size(11.5).text_color(t.dim).child(e.connection))))
        .when(!entries.length, (el) => el.child(div().p(12).text_color(t.dim).child(p.history.length ? "Nothing matches." : "No queries yet."))));
  },
};
