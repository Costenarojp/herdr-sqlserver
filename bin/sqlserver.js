#!/usr/bin/env node
// `sqlserver`: lets a coding agent ask the person to run a query in Herdr's SQL Server console.
// It never connects to a database and never reads a .env: it leaves a request in
// <app home>/data/sqlserver/inbox and waits for the console's answer in outbox.
import { mkdirSync, writeFileSync, renameSync, readFileSync, existsSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const HELP = `sqlserver (herdr-sqlserver): ask the person to run a query on their project's database

  sqlserver ask --why "what it is for" < query.sql
  sqlserver ask --why "what it is for" --file query.sql
      --rows 50        rows wanted in the answer (default 20, at most 200)
      --from NAME      who asks (default: Claude Code when it is, else "An agent")
      --folder PATH    a folder of the project (default: this one)
      --wait SECONDS   how long to wait (default 110)
  sqlserver wait ID    keep waiting for a request made before
  sqlserver cancel ID  take a request back

The person sees the query in the SQL Server console and decides. Exit codes:
0 it ran (the rows are printed), 1 refused, 2 it failed or was used wrong, 3 no answer yet.`;

const DEFAULT_WAIT = 110; // under the two minutes agents usually give a command
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
class Wrong extends Error {}

export function parseArgs(argv, valued = ["why", "file", "rows", "from", "folder", "wait"]) {
  const options = {}, rest = [];
  for (let i = 0; i < argv.length; i++) {
    const [, name, inline] = /^--([a-z]+)(?:=([\s\S]*))?$/.exec(argv[i]) ?? [];
    if (!name) { rest.push(argv[i]); continue; }
    if (!valued.includes(name)) throw new Wrong(`Unknown option --${name}`);
    const value = inline ?? argv[++i];
    if (value === undefined) throw new Wrong(`--${name} needs a value`);
    options[name] = value;
  }
  return { options, rest };
}

const number = (text, fallback, low, high) => {
  if (text === undefined) return fallback;
  if (!/^\d+$/.test(text)) throw new Wrong(`"${text}" is not a number`);
  return Math.max(low, Math.min(high, Number(text)));
};

const box = () => join(process.env.HERDR_APP_HOME ?? join(homedir(), ".config", "herdr-app"), "data", "sqlserver");
const drop = (path) => { try { unlinkSync(path); return true; } catch { return false; } };

export async function wait(id, seconds, { say = (t) => console.error(t), step = 400 } = {}) {
  if (!/^[a-z0-9]+$/.test(id ?? "")) throw new Wrong("Which request? sqlserver wait ID");
  const answer = join(box(), "outbox", `${id}.json`), asked = join(box(), "inbox", `${id}.json`);
  const until = Date.now() + seconds * 1000;
  let warned = false;
  for (const from = Date.now(); ; await sleep(step)) {
    if (existsSync(answer)) {
      let a = null;
      try { a = JSON.parse(readFileSync(answer, "utf8")); } catch {} // still being written
      if (a) {
        drop(answer);
        console.log(a.text);
        return a.state === "done" ? 0 : a.state === "refused" ? 1 : 2;
      }
    }
    if (!warned && Date.now() - from > 8000 && existsSync(asked) && !existsSync(`${asked.slice(0, -5)}.seen`)) {
      warned = true;
      say("Nobody has seen it yet: the SQL Server console has to be open on this project in Herdr. Ask the person to open it.");
    }
    if (Date.now() >= until) {
      say(`No answer yet. Keep waiting with: sqlserver wait ${id}`);
      return 3;
    }
  }
}

export async function main(argv, { stdin = () => readFileSync(0, "utf8"), tty = process.stdin.isTTY } = {}) {
  const [command, ...args] = argv;
  if (!command || ["help", "--help", "-h"].includes(command)) { console.log(HELP); return 0; }
  if (command === "version" || command === "--version") {
    console.log(`herdr-sqlserver ${JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version}`);
    return 0;
  }
  const { options, rest } = parseArgs(args);
  const seconds = number(options.wait, DEFAULT_WAIT, 0, 3600);
  if (command === "wait") return wait(rest[0], seconds);
  if (command === "cancel") {
    if (!/^[a-z0-9]+$/.test(rest[0] ?? "")) throw new Wrong("Which request? sqlserver cancel ID");
    const there = drop(join(box(), "inbox", `${rest[0]}.json`));
    drop(join(box(), "inbox", `${rest[0]}.seen`));
    console.log(there ? "Taken back." : "It is not waiting anymore.");
    return 0;
  }
  if (command !== "ask") throw new Wrong(`Unknown command "${command}". Try: sqlserver help`);
  if (rest.length) throw new Wrong("The query goes through standard input or --file, not as an argument (a shell would change it).");
  if (!options.file && tty) throw new Wrong("Give the query through standard input or --file.");
  const sql = (options.file ? readFileSync(options.file, "utf8") : stdin()).replace(/^\uFEFF/, "");
  if (!sql.trim()) throw new Wrong("The query is empty.");
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const request = {
    sql, why: options.why ?? "", from: options.from ?? (process.env.CLAUDECODE ? "Claude Code" : "An agent"),
    folder: resolve(options.folder ?? process.cwd()), rows: number(options.rows, 20, 1, 200), at: Date.now(),
  };
  const inbox = join(box(), "inbox");
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(inbox, `${id}.tmp`), JSON.stringify(request)); // whole, or not there
  renameSync(join(inbox, `${id}.tmp`), join(inbox, `${id}.json`));
  console.error(`Request ${id}: waiting for the person to decide in Herdr.`);
  return wait(id, seconds);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(e instanceof Wrong || e.code ? e.message : e.stack); process.exitCode = 2; });
}
