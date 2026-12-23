# SQL Server

A SQL Server console for the project in the shown space: an editor that suggests tables, columns and ready-made joins while you type, results in a grid, an explorer of the database, and a preview of what an `UPDATE` or a procedure would change, row by row, before anything is saved. Reads run right away; anything that writes asks first. One click hands a result or an error to the space's coding agent, and an agent can ask the person to run a query.

![SQL Server](preview.png)
![What a run would change](preview-changes.png)

## What you see

- **Header bar** (44 px, `chrome`, `border` line below): "SQL Server" in 14 px semibold (panel wider than 900 px); the **connection** (28 px, `input` border: database in semibold, server in `dim`, `▾`), which opens the list of connections; a tag when it isn't a development one: `PRODUCTION` in `blocked` or "not marked as development" in `working`; "reading tables…" while the catalog loads; on the right, 26 px toggles **Explorer**, **Saved**, **History**, **Blocking**, **Plan**, then **Run** (primary, `solid`), which is **Cancel** in `blocked` during a run.
- **Query tabs** (32 px, `chrome`): one per query, the shown one on `selected`, `▶` before the name while it runs, `•` after it when a saved query has unsaved changes, `✕` to close (when there is more than one), `+` for a new one.
- **Banners**, under the tabs, pushing the rest down (`raised`, a colored line below):
  - **An agent's request** (`accent` line): "<agent> asks to run this on <database> (<server>)", why, the first 8 lines of the query on `background`, "Writes: …" in `working` when it does, and **Run and answer** (**Review and run** for a write), **Open in a tab**, **Refuse**. Two at a time.
  - **Naming** a query: one input, **Save** or **Rename**, **Cancel**.
  - **Values for this query**: an input per `{{variable}}`, with the last value used; **Run**, **Cancel**.
  - **Confirmation** (`working` line, `blocked` for production): "This can change <database> on <server>", each write in the terminal font in `working` (`UPDATE dbo.sales_order`, at most 6), what will happen, then **See what changes** (primary), **Run and roll back**, **Run and commit** (`blocked`), **Don't run**. In production, an input for the database's name unlocks the commit. For what no transaction can hold back: **Run as it is** and **Don't run**.
- **Explorer** (left, 290 px, draggable from 200; hidden in panels of 620 px or less): a search input; **Tables / Views / Procs / Functions** toggles; a 24 px row per object (glyph `▦ ▤ ▸ ƒ` in `accent`, name, schema in `dim`, or "has <column>" when only a column matched); the count and **Reload**. The chosen object opens a panel below (48% of the height, at least 220 px): its name, buttons, then a 22 px line per parameter or column (name in the terminal font, type, `PK` or `→ table` in `accent`), then REFERENCED BY.
- **Editor** (220 px, a 5 px draggable edge below): SQL highlighting in the terminal's colors, line numbers.
- **Suggestions** (up to 480 px wide, 9 rows of 23 px, `popover`, `input` border, radius 8, shadow), under the word being typed: a glyph, the text in the terminal font, its type or origin in `dim`; below, "1 of 6 · Tab accepts · Esc closes". When the text is longer than the editor shows, the list sits under the editor instead, in the cursor's column.
- **Results**: a tab per pinned result (`⚑`), per result and **Messages** (in `blocked` with the number of errors); "3 rows · 305 ms"; how the transaction ended ("rolled back", or "committed" in `working`); **Send to <agent>**. Below, a filter, **Copy ▾**, **Pin** and, once something is pinned, **Compare**. The grid: 28 px header, 25 px rows, 48 px of row numbers, resizable columns, numbers to the right, `NULL` in `dim`, all in the terminal font at 12 px. In a comparison, changed cells read `paid → shipped` in `working`, added rows have `+` in the terminal's green, removed ones `−` in its red.
- **One row** (right, 320 px): every column with its type and whole value, and `→ customer` in `accent` on foreign keys.
- **Saved** and **History** take the place of the results: a 28 px row per query.

## How it behaves

**Which project:** the shown space's folder (where its first terminal is now, else the space's own), or `props.folder`. Spaces on another machine are not supported and say so. Connections come from the `.env` (`DB_CONNECTION=sqlsrv`, `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME`, `DB_PASSWORD`) and from `.herdr/sqlserver.json` (`{timeout, maxRows, connections: [{name, host, port, database, username, passwordKey, envFile, prefix, production, encrypt, trustCertificate}]}`; what an entry leaves out comes from its env file). Without a username it uses the Windows login. A `password` in the file, or an `envFile` outside the project, is an error.

**What runs:** the selection, or everything (`Ctrl+Enter`, `F5`, **Run**); the selection or the statement at the cursor (`Ctrl+Shift+Enter`), with the `DECLARE`s its variables need. `GO` and `GO n` split batches. A run stops at the first batch with an error.

| The text | What happens |
|---|---|
| only reads; `#temp` and `@table` writes count as reads | runs at once, in a transaction that is rolled back |
| writes (`INSERT`, `UPDATE`, DDL, `SELECT INTO`, any `EXEC` but the known read-only system ones) | asks: see what changes, roll back or commit |
| what a transaction can't hold (`BACKUP`, `KILL`, `DBCC`, its own `BEGIN TRAN` or `COMMIT`) | asks: run as it is |

A commit is all or nothing. When a batch, or a procedure it calls, ends the transaction itself, the console stops there and says that changes may have been saved.

**See what changes** runs the text in the transaction, finds the rows it wrote, reads them, rolls back and reads them again. A result tab per table says "dbo.sales_order: 3 changed" and shows only what differs. It needs `VIEW SERVER STATE`.

**Suggestions** open while typing (after `FROM` and the like, also with nothing typed) and on `Ctrl+Space`: tables and views; columns through the alias (`c.`), of CTEs and subqueries too; after `JOIN`, whole `customer c ON c.customer_id = o.customer_id` from the foreign keys, first in the list; after `ON`, the conditions; in `INSERT t (`, the free columns or all of them; after `EXEC`, procedures, alone or with every parameter; `@variables`. Keywords follow the case being typed. `↑ ↓ PageUp PageDown` move, `Tab` or `Enter` accept, `Esc`, a click or `← →` close. `Enter` stays a line break when nothing is typed, when the word is already whole, or when a new name is being given (`FROM customer c`), unless the person moved in the list. Nothing opens inside strings, comments or after `AS`.

**Clicks:** a column header sorts (up, down, back to the server's order); right-click on it: sort, copy its values, copy or insert them as `IN (…)`. A row opens its values; right-click or `Ctrl`-click picks it, and copies and the agent then get only the picked rows. A value copies itself. `→ customer` opens the referenced row as another result. An error in Messages goes to its line. Copies: spreadsheet (TSV), Markdown, JSON, `INSERT`; CSV goes to `data/sqlserver/exports/` with the Windows list separator. The filter takes words, or `column:value`.

**Explorer:** **SELECT TOP 100** opens a tab and runs; **SELECT columns**, **INSERT**, **UPDATE** and **Write the EXEC** (every parameter, with defaults read from the code when it isn't encrypted) open a tab without running; **Code**, **Indexes**, **Insert name**, **Copy structure**, **Structure to agent** (no data). A column inserts its name.

**Pin** keeps up to 5 results; **Compare** shows what differs from the last pinned one, matching rows by primary key, else by the first columns that tell them apart, else by position.

**Plan** (`Ctrl+L`) runs nothing: a row per operator, indented, with its share of the cost (`working` from 20%), the estimated rows, table and index; missing indexes and conversions go to Messages.

**Saved:** `Ctrl+S` writes `.herdr/sql/<name>.sql`; it refuses when the file changed since it was opened. Double-click a tab to rename it. **History:** the last 200 queries of the project, without results; closing a tab keeps its text there.

**Agents:** with one agent in the space, **Send** goes straight to it; otherwise a list. It gets the query and the first 20 rows (up to 200 picked ones), or the error. The other way, `sqlserver ask --why "…" < query.sql` puts a request in the console of that folder's project and waits; it prints the rows (exit 0), the refusal (1) or the error (2), or stops waiting (3). After the person runs `sqlserver allow reads`, reads on development databases run right there, always rolled back, without the console; the rest still asks.

## Built from

- **One view mod**, `sqlserver` (`place: "none"`, `focusable`, an overlay of 90% × 85%), opened with `tab.new {mod: "sqlserver"}` or `mod.open`. Props: `folder`; `sql`, a text to open, never run by itself. Commands: `run`, `statement`, `plan`, `cancel`, `new`, `explorer`, `saved`, `history`, `blocking`. No shipped mods, no art.
- **View:** `main.js` (project, tabs, running, layout) and `view-editor.js`, `view-explorer.js`, `view-results.js`, `view-panels.js`, `ui.js`, whose methods are mixed into the one class.
- **Pure modules:** `sql.js` (tokens, batches, statements, what writes), `complete.js`, `catalog.js` (five queries on `sys.*`, read once per connection), `script.js`, `grid.js`, `diff.js`, `plan.js`, `config.js`, `format.js`, `history.js`.
- **`runner.ps1`**, one process per run: `exec("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", runner, request])`. It reads a JSON request from `data/sqlserver/run/`, deletes it, takes the password from the `.env` by the variable's name, connects with .NET's `SqlClient` and prints one JSON: `{fatal, cancelled, escaped, ended, ms, changes, messages, results}`. A `<request>.cancel` file cancels.
- **What changed:** before the rollback, `sys.dm_tran_locks` for `@@SPID` gives the exclusive `KEY` and `RID` locks; `sys.partitions` turns them into tables; `WHERE %%lockres%% IN (…)` reads those rows, and again after the rollback. Encrypted procedures and triggers are covered, because it never looks at the text.
- **`herdr`:** `spaces`, `panes`, `agents`, `exec`, `hc` (`send`), `run` (`agent.focus`), `notify`, `readTextFile`, `writeTextFile`, `nextCommand`, `props`, `window`, `settings`, `theme`, `appHome`; `fs/promises` in the app's own folder; `localStorage` for tabs, history, sizes, the chosen connection.
- **`gpui-base`:** `Editor`, `Input`, `v_virtual_list`, `Scrollbar`. Keys: `cx.bind_keys` with the contexts `SqlConsole > Input` and, only while the list is open, `SqlSuggest > Input`, which win over the editor's own.
- **Optional, outside the mod:** `bin/sqlserver.js` (Node) and `skills/sqlserver/`, for agents that ask. Requests are files in `data/sqlserver/inbox/`, answers in `outbox/`.

## Watch out

- The editor doesn't say where its cursor is on screen. The list's place is computed: text starts 49 px in, a character is 0.6 × the font size, a line 1.618 ×. A very different font needs other numbers.
- The password must not reach the view: it only knows the variable's name. The `.env` parser drops anything that looks like a secret.
- `fs/promises` can't write in the project: use `writeTextFile`, and `exec` to list or make a folder.
- A lazy list needs a definite height: measure its box with `on_size_change` and divide by the zoom.
- `[Environment]::Exit` takes 2 s in Windows PowerShell; let the script end by itself. Keep it ASCII.
- A run reads one value per cell through .NET: the catalog joins its columns with `CHAR(31)` into one, or thousands of rows take seconds.
- `%%lockres%%` can't use an index: finding the rows is limited to 15 s before the rollback and 15 s after, 30 tables, 200 rows each. When the server locks a whole table, its rows can't be told.
- Limits: 1000 rows kept per result (5000 at most), 4000 characters per cell, 6 million per run, 30 s per batch.
- A rollback doesn't give back identity values, nor undo work on another server. This guards against accidents; it is not a security boundary.
- Windows only, SQL Server 2016 or later. The agent has to be told about the console: requests wait until it is open on that project, and expire after an hour.

## Done when

- `SELECT * FROM sal` offers `sales_order`; after `JOIN `, the first offer carries the `ON` of a foreign key; `Enter` after `FROM customer c` breaks the line.
- A `SELECT` runs at once; an `UPDATE` shows the confirmation and nothing has run yet.
- **See what changes** on that `UPDATE` shows `old → new` per row, and selecting the rows again shows the old values. The same through an encrypted procedure.
- With two statements and no selection, `Ctrl+Shift+Enter` runs only the one at the cursor.
- **Plan** on an `UPDATE` lists operators and changes nothing.
- `sqlserver ask` prints the rows after **Run and answer**, and exits with 1 after **Refuse**.
- The password appears in no request file, `localStorage` entry or result.
