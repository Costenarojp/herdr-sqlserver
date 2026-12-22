# herdr-sqlserver

A SQL Server console for [Herdr](https://herdr.dev): query the database of the project you are in, without leaving the window, and hand the result or the error to your coding agent.

- **Editor** with SQL highlighting. `Ctrl+Enter` or `F5` runs the selection, or everything. `GO` works, with a count too.
- **Results** in a grid: several result sets in tabs, resizable columns, `NULL` told apart, row counts and time. Click a row to see its whole values; copy as TSV or Markdown.
- **Messages**: `PRINT`, `RAISERROR` and errors with their number, level and line. Click an error to go to its line.
- **Safe by default**: every run is rolled back unless you choose to commit.
- **History** per project, searchable, without results.
- **Send to agent**: the query and the first 20 rows, or the error.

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

```sh
npm run install-mod
```

Then copy the entries of `keys.json` into `~/.config/herdr-app/keys.json`: `ctrl-alt-d` opens it in a tab, `ctrl-alt-shift-d` as an overlay. It is also in the command palette ("SQL Server: …").

## What it does before running

| The text | What happens |
|---|---|
| Only reads (also `#temp` tables and `@table` variables) | Runs right away, in a transaction that is rolled back |
| Writes: `INSERT`, `UPDATE`, `EXEC`, `CREATE`, `SELECT INTO`, … | Asks first: **Run and roll back** or **Run and commit** |
| Can't be held in a transaction: `BACKUP`, `KILL`, `DBCC`, its own `COMMIT`, … | Asks first: **Run as it is** |

A commit is all or nothing: any error rolls everything back. A run stops at the first batch with an error.

This guards against accidents. It is not a security boundary, and a rollback has limits:

- identity and sequence values stay used, and work done on other servers may stay;
- a procedure that runs its own `COMMIT` or `ROLLBACK` ends the transaction, and what it writes then is saved. The console notices, stops and says so.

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

**Passwords** stay in the `.env`: the file above only names the variable, and a `password` in it is refused. The panel never reads the password; the process that connects does.

## For other mods

`tab.new {mod: "sqlserver", props: {sql, folder}}` opens the console with a text in the editor. It never runs it by itself.

## Develop

`mods/sqlserver/`: `main.js` (the view), `sql.js` (batches and what writes), `config.js` (connections), `format.js`, `history.js`, `runner.ps1` (connects, runs, answers JSON).

```sh
npm test                                              # the pure modules
SQLSERVER_TEST_ENV=/path/to/.env npm test             # also runner.ps1, in tempdb only
npm run install-mod && herdr-app check ~/.config/herdr-app/mods/sqlserver
```

MIT
