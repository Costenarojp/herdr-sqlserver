# herdr-sqlserver

A SQL Server console for [Herdr](https://herdr.dev): query the database of the project you are in, without leaving the window, and hand the result or the error to your coding agent.

![Suggestions while typing](preview.png)

- **Suggestions while you type**, like SSMS: tables, views and procedures, columns through their alias with their types, `JOIN … ON` ready from the foreign keys, a procedure's parameters, variables. `Tab` accepts, `Esc` closes, `Ctrl+Space` asks for them.
- **A tab per query**, kept between sessions. `Ctrl+Enter` or `F5` runs the selection or everything, `Ctrl+Shift+Enter` only the statement at the cursor. `GO` works, with a count too.
- **See what changes**: runs a write, lists the rows it touched before and after, and undoes it. It works for procedures (encrypted ones too) and triggers.
- **Results** in a grid: sort by clicking a header, filter by words or `column:value`, right-click a header for its values as an `IN (…)` list, click a row for its whole values, right-click rows to pick them. A foreign key opens the row it points to.
- **Copy** the picked or shown rows for a spreadsheet, as Markdown, JSON or `INSERT`, or save them as CSV.
- **Pin and compare**: pin a result, run again, and see only what differs.
- **Explorer**: search tables, views, procedures, functions and columns; see types, keys and who references a table; `SELECT TOP 100`, `INSERT` and `UPDATE` ready to edit; the `EXEC` with every parameter and its default; the code, when it isn't encrypted; the indexes.
- **Saved queries** (`Ctrl+S`) in the project's `.herdr/sql/*.sql`, to share through git. Write `{{customer}}` in one and the console asks for the value.
- **Plan** (`Ctrl+L`): the estimated plan as a table with each step's share of the cost, and the indexes the server misses. Nothing runs.
- **Blocking**: who is waiting for whom, and what each last ran.
- **Agents**: send the result, the error or a table's structure (no data) to your coding agent; or let it ask you to run a query (below).
- **Safe by default**: every run is rolled back unless you choose to commit.

![What a run would change](preview-changes.png)

## Install

Needs Windows (it runs on Windows PowerShell and .NET's SqlClient; nothing else to install) and a project whose `.env` has Laravel's variables:

```
DB_CONNECTION=sqlsrv
DB_HOST=...
DB_PORT=1433
DB_DATABASE=...
DB_USERNAME=...
DB_PASSWORD=...
```

**From the gallery:** at herdr.dev/mods, open **sqlserver** and ask Herdr's agent to add it, e.g. *"add the mod https://github.com/Costenarojp/herdr-sqlserver"*.

**From a clone** (run it again after every change: Herdr reloads only files that really live in `mods/`):

```sh
npm run install-mod
```

Then copy the entries of `keys.json` into `~/.config/herdr-app/keys.json`: `ctrl-alt-d` opens it in a tab, `ctrl-alt-shift-d` as an overlay. It is also in the command palette ("SQL Server: …").

## What it does before running

| The text | What happens |
|---|---|
| Only reads (also `#temp` tables and `@table` variables) | Runs right away, in a transaction that is rolled back |
| Writes: `INSERT`, `UPDATE`, `EXEC`, `CREATE`, `SELECT INTO`, … | Asks first: **See what changes**, **Run and roll back** or **Run and commit** |
| Can't be held in a transaction: `BACKUP`, `KILL`, `DBCC`, its own `COMMIT`, … | Asks first: **Run as it is** |

A commit is all or nothing: any error rolls everything back. A run stops at the first batch with an error.

This guards against accidents. It is not a security boundary, and a rollback has limits:

- identity and sequence values stay used, and work done on other servers may stay;
- a procedure that runs its own `COMMIT` or `ROLLBACK` ends the transaction, and what it writes then is saved. The console notices, stops and says so.

"See what changes" finds the rows through the locks the run holds, so the login needs `VIEW SERVER STATE`; without it the console says so. It shows the first 200 rows of each table, and can't tell the rows of a change so big that the server locked the whole table. Memory-optimized tables don't appear.

For real protection, connect with a login that can only read.

A connection is **production** when its host, database or `APP_ENV` says so (`prod`, `production`, …), or when the config file does. Saving changes there asks for the database's name. When `APP_ENV` isn't a development one either, it is tagged "not marked as development".

## More connections

Optional, in `.herdr/sqlserver.json` at the project's root:

```json
{
  "timeout": 30,
  "maxRows": 1000,
  "connections": [
    { "name": "events", "database": "Events" },
    { "name": "reports", "envFile": ".env.reports", "production": true },
    { "name": "other", "host": "10.0.0.9", "database": "Shop", "username": "reader", "passwordKey": "OTHER_DB_PASSWORD" }
  ]
}
```

What an entry leaves out comes from its `envFile` (default `.env`), from the variables starting with `prefix` (default `DB_`). Without a username it uses the Windows login. `timeout` is in seconds per batch (at most 540), `maxRows` is the rows kept per result (at most 5000).

**Passwords** stay in the `.env`: the file above only names the variable, and a `password` in it is refused. The panel never reads the password; the process that connects does. An `envFile` outside the project is refused. Opening the console connects to the chosen connection right away, to read its tables: look at the `.env` and this file first in a project you don't trust.

## Agents that ask

```sh
npm run install-cli
```

puts a `sqlserver` command in `~/.local/bin` and a skill for Claude Code in `~/.claude/skills`. The agent runs:

```sh
sqlserver ask --why "Find orders without lines, to confirm the bug" < query.sql
```

The console of that project shows the query, who asks and why. You run it, open it in a tab to change it first, or refuse it; the agent gets the rows, the error or the refusal. A write goes through the same questions as yours. The console has to be open on the project (a Windows notification says so when it isn't), and a request expires after an hour.

**Reads without asking.** Approving every `SELECT` gets old. Run this once, yourself:

```sh
sqlserver allow reads      # sqlserver allow nothing goes back
```

From then on the command runs an agent's reads by itself, with no window involved, in a transaction that is always rolled back. It still asks for anything that can write or run a procedure, and on any database not known to be for development (`APP_ENV` of `local`, `dev` or `test`, or `"production": false`). It uses the project's first connection. What it ran is in `~/.config/herdr-app/data/sqlserver/agents.log`.

Know what you are turning on: the agent reads whatever that login can, and the rows go to the agent's model. A login with only read access to a development database is the safest. The setting is yours, in Herdr's folder: a project can't turn it on. The password still isn't shown to the agent; only `runner.ps1` reads it.

## For other mods

`tab.new {mod: "sqlserver", props: {sql, folder}}` opens the console with a text in the editor. It never runs it by itself.

## Develop

`mods/sqlserver/`:

- the view: `main.js` (project, tabs, running), `view-editor.js`, `view-explorer.js`, `view-results.js`, `view-panels.js`, `ui.js`;
- pure modules, with tests: `sql.js` (batches, statements, what writes), `complete.js` (suggestions), `catalog.js` (what the database has), `script.js` (SQL from tables, procedures and rows), `grid.js` (sort, filter), `diff.js`, `plan.js`, `config.js`, `format.js`, `history.js`;
- `runner.ps1`: connects, runs, answers JSON.

`bin/sqlserver.js` is the agents' command; `bin/direct.js` runs the reads you allowed.

```sh
npm test                                              # the pure modules
SQLSERVER_TEST_ENV=/path/to/.env npm test             # also runner.ps1, in tempdb only
npm run install-mod && herdr-app check ~/.config/herdr-app/mods/sqlserver
```

MIT
