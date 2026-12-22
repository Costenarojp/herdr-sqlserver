// Where to connect: the project's .env (Laravel's DB_* names) and, optionally, extra
// connections in .herdr/sqlserver.json. Passwords never pass through here: the runner
// reads them from the .env file itself, by the name of the variable.

export const CONFIG_FILE = ".herdr/sqlserver.json";
export const DEFAULTS = { timeout: 30, maxRows: 1000 };
const SECRET = /PASS|SECRET|TOKEN|KEY|CREDENTIAL|PRIVATE/i;
const PRODUCTION = /(^|[^a-z])(prod|production|producao|produção|prd|live)([^a-z]|$)/i;
const DEVELOPMENT = /^(local|dev|develop|development|test|testing)$/i;

// The variables of a .env file, without the ones that look like secrets.
export function parseEnv(text) {
  const env = {};
  for (const line of String(text ?? "").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*)$/.exec(line);
    if (!m || SECRET.test(m[1])) continue;
    const quoted = /^(["'])(.*?)\1/.exec(m[2]);
    env[m[1]] = quoted ? quoted[2] : m[2].replace(/\s+#.*$/, "").trim();
  }
  return env;
}

// { connections, timeout, maxRows }; throws a readable message when the file is wrong.
export function parseConfig(text) {
  if (text === null || text === undefined) return { ...DEFAULTS, connections: [] };
  let raw;
  try { raw = JSON.parse(text.replace(/^\uFEFF/, "")); } catch (e) { throw new Error(`${CONFIG_FILE} is not valid JSON: ${e.message}`); }
  const connections = raw?.connections ?? [];
  if (!Array.isArray(connections)) throw new Error(`${CONFIG_FILE}: "connections" must be a list`);
  for (const c of connections) {
    if (!c?.name || typeof c.name !== "string") throw new Error(`${CONFIG_FILE}: every connection needs a "name"`);
    if ("password" in c) throw new Error(`${CONFIG_FILE}: "${c.name}" has a password in it. Put it in a .env variable and name it in "passwordKey"`);
    // A project from someone else must not reach another project's passwords.
    if ("envFile" in c && (typeof c.envFile !== "string" || !c.envFile || /^[\\/]|:|(^|[\\/])\.\.([\\/]|$)/.test(c.envFile))) throw new Error(`${CONFIG_FILE}: "envFile" of "${c.name}" must be a file inside the project`);
  }
  const number = (value, fallback, max) => (Number.isFinite(value) && value > 0 ? Math.min(max, Math.floor(value)) : fallback);
  return { timeout: number(raw?.timeout, DEFAULTS.timeout, 540), maxRows: number(raw?.maxRows, DEFAULTS.maxRows, 5000), connections };
}

// One connection, from its entry ({} for the .env's own) and the variables of its env file.
export function resolveConnection(entry, env, envFile) {
  const prefix = entry.prefix ?? "DB_";
  const pick = (field, key) => String(entry[field] ?? env[prefix + key] ?? "").trim();
  const host = pick("host", "HOST");
  if (!host) return null;
  const c = {
    name: entry.name ?? envFile, envFile, host,
    port: pick("port", "PORT"), database: pick("database", "DATABASE"), username: pick("username", "USERNAME"),
    passwordKey: entry.passwordKey ?? `${prefix}PASSWORD`,
    encrypt: /^(yes|true|1|mandatory|strict)$/i.test(pick("encrypt", "ENCRYPT")),
    trustCertificate: /^(yes|true|1)$/i.test(pick("trustCertificate", "TRUST_SERVER_CERTIFICATE")),
  };
  c.risk = risk(c, entry.production, env.APP_ENV);
  return c;
}

// "production", "development", or "unknown" when nothing says which.
export function risk({ host, database }, production, appEnv) {
  if (production === true) return "production";
  if (production === false) return "development";
  if (PRODUCTION.test(host) || PRODUCTION.test(database) || PRODUCTION.test(appEnv ?? "")) return "production";
  return DEVELOPMENT.test(appEnv ?? "") ? "development" : "unknown";
}

// Every connection of a project. read(path) gives a project file's text or null.
export async function loadConnections(read) {
  const config = parseConfig(await read(CONFIG_FILE));
  const files = new Map();
  const envOf = async (file) => {
    if (!files.has(file)) files.set(file, parseEnv(await read(file)));
    return files.get(file);
  };
  const connections = [];
  const main = await envOf(".env");
  if (!main.DB_CONNECTION || main.DB_CONNECTION === "sqlsrv") {
    const c = resolveConnection({}, main, ".env");
    if (c) connections.push(c);
  }
  for (const entry of config.connections) {
    const envFile = entry.envFile ?? ".env";
    const c = resolveConnection(entry, await envOf(envFile), envFile);
    if (!c) throw new Error(`${CONFIG_FILE}: "${entry.name}" has no host, and ${envFile} has no ${entry.prefix ?? "DB_"}HOST`);
    connections.push(c);
  }
  return { ...config, connections };
}
