#!/usr/bin/env node
// `sqlserver`: lets a coding agent ask the person to run a query in Herdr's SQL Server console.
// It leaves a request in <app home>/data/sqlserver/inbox and waits for the console's answer in
// outbox. Reads run right away instead when the person allowed them (direct.js).
import { mkdirSync, writeFileSync, renameSync, readFileSync, existsSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { allowReads, notifyPerson, plan, readsAllowed, runRead } from "./direct.js";

const HELP = `sqlserver (herdr-sqlserver): ask the person to run a query on their project's database

  sqlserver ask --why "what it is for" < query.sql
  sqlserver ask --why "what it is for" --file query.sql
      --rows 50        rows wanted in the answer (default 20, at most 200)
      --from NAME      who asks (default: Claude Code when it is, else "An agent")
      --folder PATH    a folder of the project (default: this one)
      --wait SECONDS   how long to wait (default 110)
  sqlserver wait ID    keep waiting for a request made before
  sqlserver cancel ID  take a request back

For the person, not for agents:
  sqlserver allow reads     run reads on development databases without asking
  sqlserver allow nothing   ask about every query again (the default)

The person sees the query in the SQL Server console and decides, unless it is a read
and they allowed those. Exit codes:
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

export async function wait(id, seconds, { say = (t) => console.error(t), step = 400, from: who = "An agent" } = {}) {
  if (!/^[a-z0-9]+$/.test(id ?? "")) throw new Wrong("Which request? sqlserver wait ID");
  const answer = join(box(), "outbox", `${id}.json`), asked = join(box(), "inbox", `${id}.json`);
  const until = Date.now() + seconds * 1000;
  let warned = false, notified = false;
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
    if (!notified && Date.now() - from > 2500 && existsSync(asked) && !existsSync(`${asked.slice(0, -5)}.seen`)) {
      notified = true;
      notifyPerson("SQL Server", `${who} asks to run a query. Open the SQL Server console in Herdr, on its project, to decide.`);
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
  if (command === "allow") {
    if (!["reads", "nothing"].includes(rest[0])) throw new Wrong("sqlserver allow reads, or sqlserver allow nothing");
    allowReads(box(), rest[0] === "reads");
    console.log(rest[0] === "reads" ? "Agents' reads on development databases now run without asking. Writes and other databases still ask." : "Every query asks again.");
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
  if (readsAllowed(box())) {
    const { run, ask } = await plan(request);
    if (run) {
      const { failed, text } = await runRead(box(), id, request, run);
      console.log(text);
      return failed ? 2 : 0;
    }
    console.error(`The person has to decide this one: ${ask}.`);
  }
  const inbox = join(box(), "inbox");
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(inbox, `${id}.tmp`), JSON.stringify(request)); // whole, or not there
  renameSync(join(inbox, `${id}.tmp`), join(inbox, `${id}.json`));
  console.error(`Request ${id}: waiting for the person to decide in Herdr.`);
  return wait(id, seconds, { from: request.from });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(e instanceof Wrong || e.code ? e.message : e.stack); process.exitCode = 2; });
}
