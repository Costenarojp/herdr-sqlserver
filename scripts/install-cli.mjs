// Puts the `sqlserver` command on the PATH and the agents' skill where Claude Code finds it:
//   ~/.local/bin/sqlserver and sqlserver.cmd   shims that run bin/sqlserver.js from this clone
//                                      (SQLSERVER_BIN_DIR picks another folder on the PATH)
//   ~/.claude/skills/sqlserver             a link to skills/sqlserver in this clone
// Run it once: `npm run install-cli`. It never replaces a `sqlserver` it didn't write.
import { existsSync, mkdirSync, readFileSync, writeFileSync, lstatSync, symlinkSync, chmodSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bin = join(root, "bin", "sqlserver.js").replace(/\\/g, "/");
const binDir = process.env.SQLSERVER_BIN_DIR ?? join(homedir(), ".local", "bin");
const MARK = "herdr-sqlserver";

function writeShim(path, text) {
  if (existsSync(path) && !readFileSync(path, "utf8").includes(MARK)) {
    console.log(`Skipped ${path}: a different sqlserver is there. Set SQLSERVER_BIN_DIR to another folder on the PATH.`);
    return;
  }
  writeFileSync(path, text);
  console.log(`Wrote ${path}`);
}

mkdirSync(binDir, { recursive: true });
writeShim(join(binDir, "sqlserver"), `#!/bin/sh\n# ${MARK}\nexec node "${bin}" "$@"\n`);
try { chmodSync(join(binDir, "sqlserver"), 0o755); } catch {}
if (process.platform === "win32") writeShim(join(binDir, "sqlserver.cmd"), `@echo off\nrem ${MARK}\nnode "${bin.replace(/\//g, "\\")}" %*\n`);

const skills = join(homedir(), ".claude", "skills");
const link = join(skills, "sqlserver");
const target = join(root, "skills", "sqlserver");
mkdirSync(skills, { recursive: true });
let present = false;
try { present = Boolean(lstatSync(link)); } catch {}
if (!present) {
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  console.log(`Linked ${link} -> ${target}`);
} else if (realpathSync(link) === realpathSync(target)) {
  console.log(`${link} already points here.`);
} else {
  console.log(`Skipped ${link}: something else is there.`);
}

const onPath = (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")
  .some((p) => resolve(p).toLowerCase() === resolve(binDir).toLowerCase());
if (!onPath) console.log(`Note: ${binDir} is not on your PATH; add it so agents find \`sqlserver\`.`);
console.log("Check: sqlserver version");
