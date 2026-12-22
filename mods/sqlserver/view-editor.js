// The editor of each query tab, and the list of suggestions under the cursor.
import { div } from "gpui-kit";
import { v_flex, h_flex, EditorState, Editor } from "gpui-base";
import { theme, settings } from "herdr";
import { complete } from "./complete.js";
import { mono } from "./ui.js";

// How Herdr's editor lays its text out: the editor doesn't say where the cursor is on screen.
const TEXT_LEFT = 49;       // line numbers and their margin
const CHAR = 0.6;           // a character's width, in font sizes (JetBrains Mono and most others)
const LINE = 1.618;         // a line's height, in font sizes
const ROWS = 9, ROW = 23, WIDTH = 480;
const GLYPHS = { table: "▦", view: "▤", "table function": "ƒ", function: "ƒ", procedure: "▸", column: "≡", keyword: " ", join: "⋈", alias: "→", variable: "@", parameter: "@", snippet: "✎", type: "#" };

const fontSize = () => settings().font_size ?? 13;

export default {
  newEditor(q, text) {
    const t = theme();
    const editor = EditorState.new({
      language: "sql", value: text, tab_size: 4, font_family: mono(), font_size: fontSize(),
      syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6, boolean: t.ansi6, operator: t.ansi6 },
    });
    editor.on("change", (_e, cx) => {
      if (q.quiet) return;
      const before = q.text;
      q.text = editor.value();
      if (q.text === before) return;
      this.keep(q);
      // Typing opens the list; deleting only narrows or widens one that is open.
      const typed = q.text.length > before.length;
      if (typed || this.suggest) this.updateSuggest(q, { typed });
      cx.notify();
    });
    editor.on("blur", (_e, cx) => { if (this.suggest) { this.suggest = null; cx.notify(); } });
    return editor;
  },

  updateSuggest(q, { manual = false } = {}) {
    this.suggest = null;
    if (!q) return;
    const { start, end } = q.editor.selected_range();
    if (start !== end) return;
    const text = q.editor.value();
    let found = null;
    try { found = complete(text, end, this.catalogOf(this.current())?.catalog ?? null, { manual }); } catch (e) { console.log(`sqlserver: no suggestions: ${e.message}`); }
    if (found) this.suggest = { ...found, q, at: end, index: 0, moved: manual };
  },

  // Is the cursor still where the list was made for? Clicks and some keys move it silently.
  suggestStands() {
    const s = this.suggest;
    if (!s) return false;
    const { start, end } = s.q.editor.selected_range();
    return start === end && end === s.at;
  },

  accept(index = this.suggest?.index) {
    const s = this.suggest;
    this.suggest = null;
    const item = s?.items[index];
    if (!item) return;
    s.q.editor.set_selected_range({ start: s.from, end: s.to });
    s.q.editor.replace(item.insert);
    s.q.editor.focus();
  },

  listKey(name) {
    const s = this.suggest, q = this.query();
    if (!s) return;
    const move = (n) => { s.index = Math.max(0, Math.min(s.items.length - 1, s.index + n)); s.moved = true; };
    if (name === "up") { if (s.index === 0) s.index = s.items.length - 1; else move(-1); s.moved = true; }
    else if (name === "down") { if (s.index === s.items.length - 1) s.index = 0; else move(1); s.moved = true; }
    else if (name === "pageup") move(-ROWS);
    else if (name === "pagedown") move(ROWS);
    else if (name === "close") this.suggest = null;
    else if (name === "left" || name === "right") {
      this.suggest = null;
      const { start, end } = q.editor.selected_range();
      const at = Math.max(0, Math.min(q.editor.value().length, name === "left" ? start - 1 : end + 1));
      q.editor.set_selected_range({ start: at, end: at });
    } else if (!this.suggestStands()) { this.suggest = null; q.editor.replace(name === "tab" ? "    " : "\n"); }
    else if (name === "enter" && !s.moved && (!s.typed || s.soft || s.items[s.index].label.toLowerCase() === s.typed.toLowerCase())) { this.suggest = null; q.editor.replace(`\n${/^[ \t]*/.exec(q.editor.value().slice(0, s.at).split("\n").pop())[0]}`); } // a plain Enter
    else this.accept();
  },

  editorPane(q, height) {
    const t = theme();
    const open = this.suggest?.q === q;
    let pane = div().id("sql-editor").h(height).flex_none().bg(t.background)
      .on_mouse_down("left", (_e, cx) => { if (this.suggest) { this.suggest = null; cx.notify(); } });
    if (open) {
      pane = pane.key_context("SqlSuggest");
      for (const name of ["up", "down", "tab", "enter", "close", "left", "right", "pageup", "pagedown"]) pane = pane.on_action(`sqlserver_list_${name}`, (_e, cx) => { this.listKey(name); cx.notify(); });
    }
    return pane.child(Editor.new(q.editor).size_full());
  },

  // Under the cursor when the whole text is in sight. A longer one may be scrolled, and the editor
  // doesn't say how far: then right under the editor, in the cursor's column.
  suggestions(height) {
    const t = theme(), s = this.suggest;
    const text = s.q.editor.value(), size = fontSize();
    const line = Math.round(size * LINE);
    const before = text.slice(0, s.from);
    const row = before.split("\n").length - 1;
    const column = before.length - (before.lastIndexOf("\n") + 1);
    const rows = Math.min(ROWS, s.items.length);
    const tall = rows * ROW + 10 + 20;
    const width = Math.min(WIDTH, this.body.width - 16);
    const left = Math.max(4, Math.min(TEXT_LEFT + column * size * CHAR - 26, this.body.width - width - 8));
    let top = text.split("\n").length * line <= height ? (row + 1) * line + 3 : height + 3;
    if (top + tall > this.body.height) top = Math.max(2, top - tall - line - 6);
    const first = Math.max(0, Math.min(s.index - Math.floor(ROWS / 2), s.items.length - ROWS));
    return v_flex().id("suggestions").absolute().left(left).top(top).w(width).py(4).rounded(8).bg(t.popover ?? t.raised).border_1().border_color(t.input).shadow_lg()
      .children(s.items.slice(first, first + ROWS).map((item, i) => {
        const at = first + i, on = at === s.index;
        return h_flex().id(`suggestion-${at}`).h(ROW).mx(4).px(6).gap(7).items_center().rounded(5).cursor_pointer().bg(on ? t.selected : t.popover ?? t.raised).when(!on, (el) => el.hover((x) => x.bg(t.hover)))
          .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.accept(at); cx.notify(); })
          .child(div().w(14).flex_none().text_size(11.5).text_color(t.accent).child(GLYPHS[item.kind] ?? " "))
          .child(div().flex_1().min_w(0).truncate().font_family(mono()).text_size(12.5).child(item.label))
          .child(div().flex_none().max_w(200).truncate().text_size(11).text_color(t.dim).child(item.detail ?? ""));
      }))
      .child(div().h(18).px(10).pt(2).text_size(10.5).text_color(t.dim).child(`${s.index + 1} of ${s.items.length} · Tab accepts · Esc closes`));
  },

  // Writes at the cursor of the shown query, over its selection.
  insert(text) {
    const q = this.query();
    if (!q) return;
    q.editor.replace(text);
    this.suggest = null;
    q.editor.focus();
  },

  goToLine(q, line) {
    const text = q.editor.value();
    let from = 0;
    for (let n = 1; n < line; n++) {
      const next = text.indexOf("\n", from);
      if (next < 0) break;
      from = next + 1;
    }
    const end = text.indexOf("\n", from);
    q.editor.set_selected_range({ start: from, end: end < 0 ? text.length : end });
    q.editor.focus();
  },
};
