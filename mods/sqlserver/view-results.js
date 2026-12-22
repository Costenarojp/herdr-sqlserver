// What a run answered: result tabs, the grid, one row's values, messages, and copying.
import { div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list } from "gpui-base";
import * as fs from "fs/promises";
import { appHome, theme, exec, hc, notify, window } from "herdr";
import { toMarkdown, toTsv, toCsv, toJson, countLabel, errorText, isNumeric, oneLine, grouped, plural } from "./format.js";
import { visibleRows, nextSort, takenRows } from "./grid.js";
import { compareResults, summary } from "./diff.js";
import { rowsAsInsert, inList, followScript } from "./script.js";
import { resultLinks, primaryKeyOf } from "./complete.js";
import { button, toggle, field, note, mono, zoom, slash, duration } from "./ui.js";

const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ROW = 25;
const HEADER = 28;
const GUTTER = 48;
const MIN_COLUMN = 36;
const MAX_PINS = 5;
const SHOWN_CELL = 300; // characters drawn in a cell; the row panel shows the rest

export default {
  shownResult(q) {
    const tab = q?.tab;
    if (typeof tab === "number") return q.outcome?.results[tab] ?? null;
    if (typeof tab === "string" && tab.startsWith("pin:")) return this.current()?.pins[Number(tab.slice(4))]?.result ?? null;
    return null;
  },

  showTab(q, tab) {
    if (q.tab !== tab) q.row = null;
    q.tab = tab;
    this.menu = null;
    this.filter.set_value(this.shownResult(q)?.filter ?? "");
  },

  copy(cx, text, what) {
    cx.write_to_clipboard(text);
    this.menu = null;
    notify({ title: "SQL Server", body: `Copied ${what}`, level: "success", timeout: 1800 });
  },

  // A CSV with the separator this Windows uses, so that Excel opens it in columns.
  exportCsv(cx, result, name) {
    this.menu = null;
    cx.spawn(async () => {
      try {
        let separator = ",";
        if (window()?.platform === "windows") {
          const r = await exec("powershell", ["-NoProfile", "-Command", "(Get-Culture).TextInfo.ListSeparator"]).catch(() => null);
          if (r?.code === 0 && r.stdout.trim().length === 1) separator = r.stdout.trim();
        }
        const dir = `${slash(appHome())}/data/sqlserver/exports`;
        await fs.mkdir(dir, { recursive: true });
        const now = new Date(), two = (n) => String(n).padStart(2, "0");
        const stamp = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
        const path = `${dir}/${name.replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 60)}-${stamp}.csv`;
        await fs.writeFile(path, `\uFEFF${toCsv(result, separator)}`);
        notify({ title: "SQL Server", body: `${plural(result.rows.length, "row")} in ${path}`, level: "success", timeout: 6000 });
        if (window()?.platform === "windows") hc(["exec", "explorer.exe", `/select,${path.replace(/\//g, "\\")}`]);
      } catch (e) { notify({ title: "SQL Server", body: `Could not export: ${e.message ?? e}`, level: "error" }); }
    });
  },

  pin(p, q, result) {
    const title = `${result.title ?? "Result"} · ${q.name}`;
    p.pins = [...p.pins, { title, result: { ...result, title, picked: new Set(), sort: null, filter: "", view: null, sql: result.sql ?? q.outcome.sql } }].slice(-MAX_PINS);
    notify({ title: "SQL Server", body: "Pinned. Run it again and press Compare to see what changed.", level: "success", timeout: 4000 });
  },

  comparePinned(p, q, result) {
    const pinned = p.pins.at(-1);
    const keys = primaryKeyOf(result.sql ?? q.outcome.sql, this.catalogOf(p)?.catalog);
    const d = compareResults(pinned.result, result, keys);
    if (d.error) return notify({ title: "SQL Server", body: `Can't compare with "${pinned.title}": ${d.error}`, level: "warning" });
    q.outcome.results.push(Object.assign(this.prepare(d), { title: `Since the pin: ${summary(d)}`, side: true }));
    this.showTab(q, q.outcome.results.length - 1);
  },

  results(p, q) {
    const t = theme();
    if (q.run) {
      return h_flex().size_full().items_center().justify_center().gap(8)
        .child(div().text_color(t.working).frames(SPIN, 90).child(SPIN[0]))
        .child(div().text_color(t.muted).child(`${q.run.cancelling ? "Cancelling" : "Running"} · ${Math.round((Date.now() - q.run.startedAt) / 1000)} s`));
    }
    const o = q.outcome;
    if (!o && !p.pins.length) return this.message("Ctrl+Enter runs the selection or everything, Ctrl+Shift+Enter the statement at the cursor.", "Reads run right away. Anything that writes asks first. Ctrl+Space suggests.");
    const errors = o ? o.messages.filter((m) => m.kind === "error").length + (o.fatal ? 1 : 0) : 0;
    const result = this.shownResult(q);
    const isPin = typeof q.tab === "string" && q.tab.startsWith("pin:");
    const agentList = this.agentsFor(p);
    const status = !o ? "" : o.cancelled ? "Cancelled" : errors ? "Failed" : result ? countLabel(result) : "Done";
    const titles = (r, i) => r.title ?? (o.results.filter((x) => !x.title).length === 1 ? "Result" : `Result ${i + 1} (${grouped(r.count)})`);
    return v_flex().size_full().min_h(0).bg(t.surface)
      .child(h_flex().id("result-bar").px(10).py(6).gap(6).items_center().flex_none().border_b(1).border_color(t.border)
        .child(h_flex().id("result-tabs").flex_1().min_w(0).gap(4).overflow_x_scroll()
          .children(p.pins.map((pin, i) => toggle(`pin-${i}`, `⚑ ${pin.title}`, q.tab === `pin:${i}`, () => this.showTab(q, `pin:${i}`))))
          .children((o?.results ?? []).map((r, i) => toggle(`result-${i}`, titles(r, i), q.tab === i, () => this.showTab(q, i))))
          .when(Boolean(o), (el) => el.child(toggle("messages", errors ? `Messages · ${plural(errors, "error")}` : "Messages", q.tab === "messages", () => this.showTab(q, "messages"), errors ? t.blocked : null))))
        .when(Boolean(o), (el) => el.child(div().flex_none().text_size(12).text_color(errors ? t.blocked : t.dim).child(`${status} · ${duration(o.ms)}`)))
        .when(Boolean(o?.writes || o?.mode === "plan"), (el) => el.child(div().flex_none().text_size(12).font_semibold().text_color(o.escaped || o.ended === "committed" ? t.working : t.dim).child(o.escaped ? "transaction ended early" : o.ended)))
        .when(Boolean(o), (el) => el.child(button("send", agentList.length === 1 ? `Send to ${agentList[0].app ?? agentList[0].title}` : "Send to agent", () => {
          if (agentList.length === 1) this.send(p, agentList[0]);
          else this.menu = this.menu === "agents" ? null : "agents";
        }, { small: true, disabled: !agentList.length }))))
      .when(Boolean(result), (el) => el.child(this.resultTools(p, q, result, isPin)))
      .when(this.menu === "agents", (el) => el.child(this.agentPicker(p, agentList)))
      .when(Boolean(o?.escaped), (el) => el.child(note("The batch, or a procedure it called, ended the transaction itself: what it changed may have been saved. Nothing after it ran.", t.working)))
      .child(result ? this.gridView(p, q, result) : o ? this.messages(q, o) : this.message("Pick a pinned result above."));
  },

  resultTools(p, q, result, isPin) {
    const t = theme();
    const taken = takenRows(result), shown = visibleRows(result);
    const rows = plural(taken.rows.length, "row");
    const column = this.menu?.column !== undefined ? result.columns[this.menu.column] : null;
    const name = result.title ?? q.name;
    const base = h_flex().px(10).py(5).gap(5).items_center().flex_none().flex_wrap().border_b(1).border_color(t.border);
    if (column) {
      const i = this.menu.column;
      return base
        .child(div().text_size(12).font_semibold().child(column.name || "(no name)")).child(div().text_size(11.5).text_color(t.dim).child(column.type))
        .child(button("sort-up", "Sort ↑", () => { result.sort = { column: i, descending: false }; this.menu = null; }, { small: true }))
        .child(button("sort-down", "Sort ↓", () => { result.sort = { column: i, descending: true }; this.menu = null; }, { small: true }))
        .child(button("copy-column", "Copy values", (cx) => this.copy(cx, taken.rows.map((r) => r[i] ?? "").join("\r\n"), `${column.name} of ${rows}`), { small: true }))
        .child(button("copy-in", "Copy as IN (...)", (cx) => this.copy(cx, inList(taken, i), `${column.name} as an IN list`), { small: true }))
        .child(button("insert-in", "Insert IN (...)", () => { this.insert(`IN ${inList(taken, i)}`); this.menu = null; }, { small: true }))
        .child(button("close-column", "✕", () => { this.menu = null; }, { small: true }));
    }
    if (this.menu === "copy") {
      return base
        .child(div().text_size(12).text_color(t.muted).child(`Copy ${rows}:`))
        .child(button("copy-tsv", "For a spreadsheet", (cx) => this.copy(cx, toTsv(taken), `${rows} for a spreadsheet`), { small: true, primary: true }))
        .child(button("copy-md", "Markdown", (cx) => this.copy(cx, toMarkdown(taken, taken.rows.length), `${rows} as Markdown`), { small: true }))
        .child(button("copy-json", "JSON", (cx) => this.copy(cx, toJson(taken), `${rows} as JSON`), { small: true }))
        .child(button("copy-insert", "INSERT", (cx) => this.copy(cx, rowsAsInsert(taken), `${rows} as INSERT`), { small: true }))
        .child(button("export-csv", "Save as CSV", (cx) => this.exportCsv(cx, taken, name), { small: true }))
        .child(button("close-copy", "✕", () => { this.menu = null; }, { small: true }));
    }
    const picked = result.picked.size;
    return base
      .child(div().w(270).flex_none().child(field(this.filter, { height: 24 })))
      .when(shown.length !== result.rows.length, (el) => el.child(div().text_size(11.5).text_color(t.dim).child(`${grouped(shown.length)} of ${grouped(result.rows.length)}`)))
      .when(picked > 0, (el) => el
        .child(div().text_size(11.5).text_color(t.accent).child(`${picked} picked`))
        .child(button("clear-picked", "Clear", () => result.picked.clear(), { small: true })))
      .when((result.sort || result.filter) && result.count > result.rows.length, (el) => el.child(div().text_size(11.5).text_color(t.working).child("only among the rows read")))
      .child(div().flex_1())
      .child(button("copy", "Copy ▾", () => { this.menu = "copy"; }, { small: true }))
      .when(isPin, (el) => el.child(button("unpin", "Unpin", () => {
        const i = Number(q.tab.slice(4));
        p.pins = p.pins.filter((_x, k) => k !== i);
        this.showTab(q, q.outcome?.results.length ? 0 : "messages");
      }, { small: true })))
      .when(!isPin && !result.marks, (el) => el
        .child(button("pin", "Pin", () => this.pin(p, q, result), { small: true }))
        .when(p.pins.length > 0, (x) => x.child(button("compare", "Compare", () => this.comparePinned(p, q, result), { small: true }))));
  },

  agentPicker(p, agentList) {
    const t = theme();
    return v_flex().gap(4).p(8).flex_none().bg(t.background).border_b(1).border_color(t.border)
      .child(div().text_size(11.5).text_color(t.dim).child("Send to which agent?"))
      .children(agentList.map((a) => h_flex().id(`agent-${a.address}`).gap(8).px(8).h(28).items_center().rounded(6).cursor_pointer()
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.send(p, a); cx.notify(); })
        .child(div().text_size(12.5).font_semibold().child(a.app ?? a.title))
        .child(div().text_size(11.5).text_color(t.dim).truncate().child(`${a.space_name} · ${a.tab_name || "tab " + a.tab_index}`))));
  },

  messages(q, o) {
    const t = theme();
    const rows = o.messages.map((m, i) => {
      if (m.kind === "error") {
        return div().id(`message-${i}`).text_color(t.blocked).whitespace_normal().child(errorText(m))
          .when(!m.procedure && m.line > 0, (el) => el.cursor_pointer().hover((s) => s.opacity(0.8)).on_click(() => this.goToLine(q, m.line)));
      }
      const text = m.kind === "count" ? `(${plural(Number(m.text), "row")} affected)` : m.text;
      return div().id(`message-${i}`).text_color(m.kind === "count" ? t.dim : t.foreground).whitespace_normal().child(text || " ");
    });
    return v_flex().id("message-list").flex_1().min_h(0).overflow_y_scrollbar().p(12).gap(5).font_family(mono()).text_size(12.5)
      .when(Boolean(o.fatal), (el) => el.child(div().text_color(t.blocked).whitespace_normal().child(o.fatal)))
      .when(Boolean(o.cancelled), (el) => el.child(div().text_color(t.working).child("Cancelled.")))
      .children(rows)
      .when(!rows.length && !o.fatal && !o.cancelled, (el) => el.child(div().text_color(t.dim).child("Done, with no messages.")));
  },

  gridView(p, q, result) {
    const t = theme();
    if (!result.columns.length) return this.message("No columns.");
    const { widths, columns, sort, marks, picked } = result;
    const shown = visibleRows(result);
    const total = widths.reduce((a, b) => a + b, GUTTER);
    const list = `rows-${q.id}-${q.outcome?.at ?? 0}-${q.tab}`;
    const tint = { added: t.ansi2, removed: t.ansi1, changed: null };
    const header = h_flex().h(HEADER).flex_none().w(total).bg(t.chrome).border_b(1).border_color(t.border)
      .child(div().w(GUTTER).flex_none())
      .children(columns.map((c, i) => h_flex().id(`head-${i}`).w(widths[i]).h_full().flex_none().items_center().relative().border_r(1).border_color(t.border)
        .cursor_pointer().hover((s) => s.bg(t.hover)).when(this.menu?.column === i, (el) => el.bg(t.selected))
        .on_click((_e, cx) => { result.sort = nextSort(result.sort, i); cx.notify(); })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.menu = { column: i }; cx.notify(); })
        .child(div().flex_1().min_w(0).px(8).truncate().font_semibold().text_size(12).when(!c.name, (el) => el.text_color(t.dim))
          .child(`${c.name || "(no name)"}${sort?.column === i ? (sort.descending ? " ↓" : " ↑") : ""}`))
        .child(div().id(`resize-${i}`).absolute().right(0).top(0).w(7).h_full().cursor_col_resize().hover((s) => s.bg(t.accent))
          .on_click((_e, cx) => cx.stop_propagation())
          .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); const width = widths[i]; this.drag(e, (dx) => { widths[i] = Math.max(MIN_COLUMN, Math.round(width + dx)); }); }))));
    const draw = (range) => shown.slice(range.start, range.end).map((index) => {
      const row = result.rows[index], mark = marks?.[index], color = tint[mark?.kind];
      const chosen = picked.has(index);
      return h_flex().h(ROW).w(total).flex_none().border_b(1).border_color(t.border)
        .bg(q.row === index ? t.selected : chosen ? t.selection ?? t.hover : t.surface)
        .child(div().w(GUTTER).flex_none().px(8).text_right().text_size(11).text_color(chosen ? t.accent : color ?? t.dim)
          .child(chosen ? "✓" : mark?.kind === "added" ? "+" : mark?.kind === "removed" ? "−" : String(index + 1)))
        .children(row.map((v, i) => div().w(widths[i]).h_full().flex_none().px(8).pt(3).overflow_hidden().border_r(1).border_color(t.border).child(div().truncate()
          .when(isNumeric(columns[i]), (el) => el.text_right())
          .when(v === null, (el) => el.text_color(t.dim))
          .when(Boolean(color), (el) => el.text_color(color))
          .when(Boolean(mark?.cells.includes(i)), (el) => el.text_color(t.working).font_semibold())
          .child(v === null ? "NULL" : (marks ? (x) => x : oneLine)(v.length > SHOWN_CELL ? v.slice(0, SHOWN_CELL) : v) || " "))));
    });
    const pick = (index) => { if (picked.has(index)) picked.delete(index); else picked.add(index); };
    const table = div().relative().flex_1().min_w(0).h_full()
      .child(div().id(`${list}-x`).size_full().overflow_x_scrollbar()
        .child(v_flex().w(total).h_full().font_family(mono()).text_size(12)
          .child(header)
          .child(div().h(Math.max(ROW, this.grid.height - HEADER)).flex_none().child(v_virtual_list(list, shown.length, ROW, (i) => String(shown[i]), draw)
            .on_item_click((key, cx) => {
              const index = Number(key);
              if (this.modifiers?.control) pick(index);
              else q.row = q.row === index ? null : index;
              cx.notify();
            })
            .on_item_secondary_click((key, _e, cx) => { pick(Number(key)); cx.notify(); }).size_full()))))
      .child(Scrollbar.vertical(list).viewport_from_layout().absolute().inset_0());
    return h_flex().id("grid").flex_1().min_h(0).items_start()
      .on_size_change((size, cx) => { this.grid = { width: size.width / zoom(), height: Math.floor(size.height / zoom()) }; cx.notify(); })
      .child(table)
      .when(q.row !== null && Boolean(result.rows[q.row]), (el) => el.child(this.rowPanel(p, q, result, result.rows[q.row])));
  },

  linksOf(p, q, result) {
    const catalog = this.catalogOf(p)?.catalog;
    if (!catalog || result.marks) return [];
    result.links ??= resultLinks(result.sql ?? q.outcome?.sql ?? "", result.columns, catalog);
    return result.links;
  },

  // One row, a field per line with its whole value; a click copies it. A foreign key opens its row.
  rowPanel(p, q, result, row) {
    const t = theme();
    const links = this.linksOf(p, q, result);
    const follow = (link) => (_e, cx) => {
      cx.stop_propagation();
      this.side(cx, p, q, followScript(link.fk, link.columns.map((i) => row[i]), link.columns.map((i) => result.columns[i])), `→ ${link.fk.to.name}`);
      cx.notify();
    };
    return v_flex().w(320).h_full().flex_none().border_l(1).border_color(t.border).bg(t.background)
      .child(h_flex().h(32).px(10).flex_none().items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().text_size(12).font_semibold().child(`Row ${q.row + 1}`))
        .child(div().id("close-row").px(6).cursor_pointer().text_color(t.muted).on_click((_e, cx) => { q.row = null; cx.notify(); }).child("✕")))
      .child(v_flex().id("row-fields").flex_1().min_h(0).overflow_y_scrollbar().p(6)
        .children(result.columns.map((c, i) => {
          const link = links[i] && links[i].columns.every((k) => row[k] !== null) ? links[i] : null;
          return v_flex().id(`field-${i}`).px(6).py(4).rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => { this.copy(cx, row[i] ?? "", c.name || "the value"); cx.notify(); })
            .child(h_flex().gap(6).text_size(11).text_color(t.dim).child(div().min_w(0).truncate().child(c.name || "(no name)")).child(div().flex_none().child(c.type)).child(div().flex_1())
              .when(Boolean(link), (el) => el.child(div().id(`follow-${i}`).flex_none().px(5).rounded(4).text_color(t.accent).hover((s) => s.bg(t.raised)).on_click(follow(link)).child(`→ ${link.fk.to.name}`))))
            .child(div().font_family(mono()).text_size(12).whitespace_normal().when(row[i] === null, (el) => el.text_color(t.dim)).child(row[i] === null ? "NULL" : row[i] || " "));
        })));
  },
};
