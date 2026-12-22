// Small pieces every part of the view draws with.
import { div } from "gpui-kit";
import { h_flex, Input } from "gpui-base";
import { theme, settings } from "herdr";

export const slash = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
export const mono = () => settings().font_family ?? "JetBrains Mono";
export const zoom = () => settings().zoom ?? 1;
export const duration = (ms) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`);

export function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
}

export function store(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}
export function load(key) {
  try { return JSON.parse(localStorage.getItem(key) ?? "null"); } catch { return null; }
}

// `action` gets (cx, event); the view is drawn again after it.
export function button(id, text, action, { primary = false, danger = false, disabled = false, small = false } = {}) {
  const t = theme();
  return h_flex().id(id).h(small ? 24 : 28).px(small ? 8 : 11).items_center().rounded(small ? 6 : 7).flex_none().border_1()
    .border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
    .text_color(primary ? t.solid_foreground : danger ? t.blocked : t.foreground).text_size(small ? 11.5 : 12.5)
    .when(disabled, (el) => el.opacity(0.45))
    .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85))
      .on_click((e, cx) => { cx.stop_propagation(); action(cx, e); cx.notify(); }))
    .child(text);
}

export function toggle(id, text, on, action, color = null) {
  const t = theme();
  return h_flex().id(id).flex_none().px(9).h(26).items_center().rounded(6).text_size(12).cursor_pointer()
    .bg(on ? t.selected : t.surface).text_color(color ?? (on ? t.foreground : t.muted)).border_1().border_color(on ? t.input : t.border)
    .hover((s) => s.opacity(0.85))
    .on_click((e, cx) => { action(cx, e); cx.notify(); }).child(text);
}

export function field(state, { height = 28 } = {}) {
  const t = theme();
  return Input.new(state).h(height).px(8).rounded(7).border_1().border_color(t.input).bg(t.background).text_size(12.5);
}

export function note(text, color) {
  const t = theme();
  return div().px(12).py(7).flex_none().text_size(12.5).text_color(color).bg(t.background).border_b(1).border_color(t.border).whitespace_normal().child(text);
}
