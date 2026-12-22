// Copies mods/sqlserver/ into Herdr's mods folder (~/.config/herdr-app/mods/sqlserver, or
// $HERDR_APP_HOME/mods/sqlserver). Herdr hot-reloads only files that really live there:
// a junction or symlink to this repo is not watched. Run it after every change:
//   npm run install-mod
import { cpSync, mkdirSync, readdirSync, lstatSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const src = join(dirname(fileURLToPath(import.meta.url)), "..", "mods", "sqlserver");
const appHome = process.env.HERDR_APP_HOME ?? join(homedir(), ".config", "herdr-app");
const dest = join(appHome, "mods", "sqlserver");

try {
  if (lstatSync(dest).isSymbolicLink()) rmSync(dest); // an old junction/symlink
} catch {}
mkdirSync(dest, { recursive: true });
const files = readdirSync(src).filter((f) => /\.(js|json|svg|ps1)$/.test(f) && f !== "jsconfig.json");
for (const f of files) cpSync(join(src, f), join(dest, f));
console.log(`Copied ${files.join(", ")} to ${dest}`);
