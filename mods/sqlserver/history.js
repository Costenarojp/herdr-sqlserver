// The queries run in a project, newest first, without their results.
export const MAX_ENTRIES = 200;
const MAX_SQL = 20000;

// Adds a run; running the same text again moves it to the top.
export function remember(list, entry) {
  if (entry.sql.length > MAX_SQL) return list;
  const same = (e) => e.sql.trim() === entry.sql.trim() && e.connection === entry.connection;
  return [entry, ...list.filter((e) => !same(e))].slice(0, MAX_ENTRIES);
}

// Entries with every word of the search, in any order.
export function search(list, text) {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  return list.filter((e) => words.every((w) => `${e.sql} ${e.connection}`.toLowerCase().includes(w)));
}
