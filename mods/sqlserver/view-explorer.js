// The side panel with the database's tables, views, procedures and functions.
import { div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { theme, notify } from "herdr";
import { splitBatches } from "./sql.js";
import { searchObjects, isRowSource } from "./catalog.js";
import { objectName, quoteName, selectTop, selectColumnsScript, insertScript, updateScript, execScript, parameterDefaults, structureText } from "./script.js";
import { plural } from "./format.js";
import { button, toggle, field, mono } from "./ui.js";

const ROW = 24;
const KINDS = [["Tables", ["table"]], ["Views", ["view"]], ["Procedures", ["procedure"]], ["Functions", ["function", "table function"]]];
const GLYPHS = { table: "▦", view: "▤", procedure: "▸", function: "ƒ", "table function": "ƒ" };

const indexesSql = (o) => `SELECT i.name AS [index], i.type_desc AS type, i.is_unique, i.is_primary_key,
       STUFF((SELECT ', ' + c.name + CASE WHEN k.is_descending_key = 1 THEN ' DESC' ELSE '' END FROM sys.index_columns k JOIN sys.columns c ON c.object_id = k.object_id AND c.column_id = k.column_id
              WHERE k.object_id = i.object_id AND k.index_id = i.index_id AND k.is_included_column = 0 ORDER BY k.key_ordinal FOR XML PATH('')), 1, 2, '') AS columns,
       STUFF((SELECT ', ' + c.name FROM sys.index_columns k JOIN sys.columns c ON c.object_id = k.object_id AND c.column_id = k.column_id
              WHERE k.object_id = i.object_id AND k.index_id = i.index_id AND k.is_included_column = 1 ORDER BY k.index_column_id FOR XML PATH('')), 1, 2, '') AS included,
       i.filter_definition
FROM sys.indexes i WHERE i.object_id = ${Number(o.id)} AND i.type > 0 ORDER BY i.index_id;`;

export default {
  toggleExplorer() {
    this.explorerOpen = !this.explorerOpen;
    localStorage.setItem("sqlserver.explorer", this.explorerOpen ? "1" : "0");
    if (this.explorerOpen) this.explorerSearch.focus();
  },

  explorer(p, connection) {
    const t = theme();
    const entry = this.catalogOf(p);
    const catalog = entry?.catalog;
    const panel = v_flex().size_full().min_h(0).bg(t.surface);
    if (!catalog) {
      return panel.child(v_flex().p(14).gap(8)
        .child(div().text_size(12.5).text_color(entry?.error ? t.blocked : t.dim).whitespace_normal().child(entry?.error ?? `Reading the tables of ${connection.database}…`))
        .when(Boolean(entry?.error), (el) => el.child(h_flex().child(button("catalog-again", "Try again", (cx) => this.loadCatalog(cx, p, { again: true }), { small: true })))));
    }
    const kinds = this.explorerKind ?? null;
    const key = `${this.explorerSearch.value()}|${kinds}`;
    if (this.found?.key !== key || this.found.catalog !== catalog) this.found = { key, catalog, list: searchObjects(catalog, this.explorerSearch.value(), { kinds }) };
    const list = this.found.list;
    const chosen = catalog.objects.includes(this.object) ? this.object : null;
    const draw = (range) => list.slice(range.start, range.end).map(({ object: o, column }) => h_flex().w_full().h(ROW).px(10).gap(7).items_center()
      .bg(o === chosen ? t.selected : t.surface)
      .child(div().w(12).flex_none().text_size(11.5).text_color(t.accent).child(GLYPHS[o.kind] ?? " "))
      .child(div().min_w(0).truncate().text_size(12.5).child(o.name))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(column ? `has ${column}` : o.schema)));
    return panel
      .child(v_flex().p(8).gap(6).flex_none().border_b(1).border_color(t.border)
        .child(field(this.explorerSearch))
        .child(h_flex().gap(4).flex_wrap()
          .children(KINDS.map(([label, k]) => toggle(`kind-${label}`, label, kinds === k, () => { this.explorerKind = kinds === k ? null : k; })))))
      .child(div().relative().flex_1().min_h(80).child(div().absolute().inset_0()
        .child(v_virtual_list("objects", list.length, ROW, (i) => String(i), draw).size_full()
          .on_item_click((i, cx) => { const o = list[Number(i)]?.object; this.object = this.object === o ? null : o; cx.notify(); })))
        .child(Scrollbar.vertical("objects").absolute().inset_0()))
      .when(Boolean(chosen), (el) => el.child(this.objectPanel(p, chosen)))
      .child(h_flex().h(28).px(10).gap(8).items_center().flex_none().border_t(1).border_color(t.border)
        .child(div().flex_1().text_size(11.5).text_color(t.dim).child(plural(list.length, "object")))
        .child(button("catalog-reload", entry.loading ? "Reading…" : "Reload", (cx) => this.loadCatalog(cx, p, { again: true }), { small: true, disabled: entry.loading })));
  },

  objectPanel(p, o) {
    const t = theme();
    const q = this.query(p);
    const agentList = this.agentsFor(p);
    const rows = isRowSource(o);
    const open = (cx, text, name, start = false) => { this.addQuery(cx, p, { text, name }); if (start) this.request(cx); };
    const fkOf = (c) => o.fks.find((k) => k.columns.includes(c.name));
    const line = (id, name, detail, extra, action) => h_flex().id(id).h(22).px(10).gap(6).items_center().flex_none().cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { action(); cx.notify(); })
      .child(div().flex_none().max_w(170).truncate().font_family(mono()).text_size(12).child(name))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(detail))
      .when(Boolean(extra), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.accent).child(extra)));
    return v_flex().h(Math.max(220, Math.round(this.body.height * 0.48))).flex_none().border_t(1).border_color(t.border).bg(t.background)
      .child(h_flex().px(10).pt(8).gap(6).items_center().flex_none()
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(12.5).child(`${o.schema}.${o.name}`))
        .child(div().id("close-object").px(4).cursor_pointer().text_color(t.dim).on_click((_e, cx) => { this.object = null; cx.notify(); }).child("✕")))
      .child(h_flex().px(10).py(7).gap(5).flex_wrap().flex_none()
        .when(rows, (el) => el
          .child(button("object-top", "SELECT TOP 100", (cx) => open(cx, selectTop(o), o.name, o.kind !== "table function"), { small: true, primary: true }))
          .child(button("object-columns", "SELECT columns", (cx) => open(cx, selectColumnsScript(o), o.name), { small: true })))
        .when(o.kind === "table", (el) => el
          .child(button("object-insert", "INSERT", (cx) => open(cx, insertScript(o), o.name), { small: true }))
          .child(button("object-update", "UPDATE", (cx) => open(cx, updateScript(o), o.name), { small: true }))
          .child(button("object-indexes", "Indexes", (cx) => this.side(cx, p, q, indexesSql(o), `${o.name}: indexes`), { small: true })))
        .when(!rows, (el) => el.child(button("object-exec", o.kind === "procedure" ? "Write the EXEC" : "Write the call", (cx) => this.writeExec(cx, p, o), { small: true, primary: true })))
        .when(o.kind !== "table", (el) => el.child(button("object-code", o.encrypted ? "Encrypted" : "Code", (cx) => this.showCode(cx, p, o), { small: true, disabled: o.encrypted })))
        .child(button("object-name", "Insert name", () => this.insert(objectName(o)), { small: true }))
        .child(button("object-copy", "Copy structure", (cx) => this.copy(cx, structureText(o), `the structure of ${o.name}`), { small: true }))
        .when(agentList.length === 1, (el) => el.child(button("object-send", "Structure to agent", () => this.send(p, agentList[0], structureText(o)), { small: true }))))
      .child(v_flex().id("object-lines").flex_1().min_h(0).overflow_y_scrollbar().pb(6)
        .children(o.params.map((x, i) => line(`param-${i}`, x.name, x.type, x.output ? "output" : "", () => this.insert(x.name))))
        .children(o.columns.map((c, i) => {
          const fk = fkOf(c);
          return line(`column-${i}`, c.name, `${c.type}${c.nullable ? "" : " · not null"}${c.identity ? " · identity" : ""}${c.computed ? " · computed" : ""}`, c.pk ? "PK" : fk ? `→ ${fk.to.name}` : "", () => this.insert(quoteName(c.name)));
        }))
        .when(o.referencedBy.length > 0, (el) => el
          .child(div().px(10).pt(8).pb(3).text_size(11).font_semibold().text_color(t.dim).child("REFERENCED BY"))
          .children([...new Set(o.referencedBy.map((k) => k.from))].map((x, i) => line(`ref-${i}`, x.name, x.schema, "", () => { this.object = x; })))));
  },

  // The code of a procedure, view or function: null when encrypted or out of reach.
  async definition(p, o) {
    const answer = await this.askServer(p, this.connection(p), { batches: splitBatches(`SELECT OBJECT_DEFINITION(${Number(o.id)}) AS code`), maxCell: 2000000 });
    if (answer.fatal) throw new Error(answer.fatal);
    return answer.results[0]?.rows[0]?.[0] ?? null;
  },

  showCode(cx, p, o) {
    cx.spawn(async (cx) => {
      try {
        const code = await this.definition(p, o);
        if (code === null) notify({ title: "SQL Server", body: `This login can't see the code of ${o.name}.`, level: "warning" });
        else this.addQuery(cx, p, { text: code.replace(/\r\n/g, "\n"), name: o.name });
      } catch (e) { notify({ title: "SQL Server", body: e.message ?? String(e), level: "error" }); }
      cx.notify();
    });
  },

  // The catalog doesn't know the parameters' defaults; the code does, when it can be read.
  writeExec(cx, p, o) {
    cx.spawn(async (cx) => {
      const code = o.encrypted || !o.params.length ? null : await this.definition(p, o).catch(() => null);
      this.addQuery(cx, p, { text: execScript(o, parameterDefaults(code)), name: o.name });
      cx.notify();
    });
  },
};
