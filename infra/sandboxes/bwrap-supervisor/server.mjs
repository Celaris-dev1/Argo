// Bubblewrap Scout supervisor: Docker-supervisor-compatible subset for headless
// Scout computers on hosts without Docker nesting (e.g. an LXC VPS).
// Zero dependencies. Homes persist under DATA_DIR/homes/<botId>; idle scouts
// are just directories (no process), so 20+ idle scouts cost disk only.
//
// Contract notes (vs DockerSandboxProvider + the Docker supervisor):
// - botId is the computer homeKey (team computers share one homeKey); the
//   per-bot screen id header is ignored, this supervisor is headless.
// - homePath must be exactly DATA_DIR/homes/<botId>, unless remote-home mode
//   is on (SANDBOX_SUPERVISOR_REMOTE_HOME=1 here AND on the worker): then the
//   worker is on another host, sends its own <worker DATA_DIR>/homes/<botId>,
//   and checkpoint/restore export/import through the files API instead of
//   treating the worker's local copy as the live home. The supplied path is
//   only validated (absolute, .../homes/<botId> with botId = homeKey) and
//   mapped to DATA_DIR/homes/<botId> here; it is never used as a host path.
//   Without remote-home mode a mismatched homePath fails loudly instead of
//   checkpointing a different (empty/stale) directory than the scout writes.
// - The registry (bot/space identity + running flag) persists in
//   DATA_DIR/registry.json so exec/files/checkpoint survive a supervisor
//   restart. DELETE removes the registry entry (next provision is fresh,
//   like a removed container) but never deletes the home directory.
// - Each exec is a fresh bubblewrap namespace: background processes do not
//   survive the exec that started them, unlike a Docker container.
// Security: bearer token required (scoped to this shard only — never reuse the
// fleet supervisor token), bot/space identity headers must match the registry,
// the sandbox environment is cleared (no supervisor env/token leaks), /etc is
// a minimal synthetic set (no host shadow/sudoers), network is unshared by
// default (ARGO_BWRAP_NETWORK=host opts into host net, which exposes localhost
// services to scout code — avoid on untrusted hosts). Run as a dedicated
// uid-1000 user, not root: inside uid 1000 maps to the supervisor's host uid,
// so a root supervisor makes scout files root-owned and host files that are
// root-readable readable wherever they are bound.
import { spawn, spawnSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { constants, existsSync, readdirSync } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import path from "node:path";

function intEnv(name, fallback, min = 0) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) {
    console.error(`${name} must be an integer >= ${min}`);
    process.exit(1);
  }
  return value;
}

const PORT = intEnv("SUPERVISOR_PORT", 7091, 1);
const DATA_DIR = path.resolve(process.env.DATA_DIR ?? "./data");
const HOMES_DIR = path.join(DATA_DIR, "homes");
const REGISTRY_FILE = path.join(DATA_DIR, "registry.json");
const TOKEN = process.env.SANDBOX_SUPERVISOR_TOKEN ?? "";
const REMOTE_HOME = /^(1|true|yes|on)$/i.test(process.env.SANDBOX_SUPERVISOR_REMOTE_HOME ?? "");
const NETWORK = process.env.ARGO_BWRAP_NETWORK ?? "none";
const PROC_MODE = process.env.ARGO_BWRAP_PROC ?? "auto"; // auto | proc | bind | none
const MAX_SCOUTS = intEnv("ARGO_BWRAP_MAX_SCOUTS", 64, 1);
const SPACE_LIMIT = intEnv("SANDBOX_MAX_COMPUTERS_PER_SPACE", 0);
const MAX_HOME_MB = intEnv("ARGO_MAX_HOME_MB", 256);
const MAX_EXEC = intEnv("ARGO_BWRAP_MAX_EXEC", 2, 1);
const MAX_EXEC_QUEUE = intEnv("ARGO_BWRAP_MAX_EXEC_QUEUE", 32);
const MAX_FILE_MB = intEnv("ARGO_BWRAP_MAX_FILE_MB", MAX_HOME_MB > 0 ? MAX_HOME_MB : 1024, 1);
const TMP_MB = intEnv("ARGO_BWRAP_TMP_MB", 256, 16);
const ALLOWED_PROFILES = new Set(
  (process.env.ARGO_BWRAP_PROFILES ?? "headless,scout")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);
const UNLIMITED_SPACES = new Set(
  (process.env.ARGO_UNLIMITED_STORAGE_SPACE_IDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);
const OUTPUT_CAP_BYTES = 15 * 1024 * 1024; // provider caps NDJSON at 16 MiB
const FILE_READ_CAP_BYTES = 16 * 1024 * 1024;
if (TOKEN.length < 32) {
  console.error("SANDBOX_SUPERVISOR_TOKEN must be >=32 chars");
  process.exit(1);
}
if (!["none", "host"].includes(NETWORK)) {
  console.error("ARGO_BWRAP_NETWORK must be none or host");
  process.exit(1);
}
if (!["auto", "proc", "bind", "none"].includes(PROC_MODE)) {
  console.error("ARGO_BWRAP_PROC must be auto, proc, bind or none");
  process.exit(1);
}
if (spawnSync("bwrap", ["--version"]).error) {
  console.error("bwrap not found");
  process.exit(1);
}
if (spawnSync("prlimit", ["--version"]).error) {
  console.error("prlimit not found (util-linux)");
  process.exit(1);
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const registry = new Map(); // id -> {botId, spaceId, home, running, children:Set, homeCache}
const idFor = (botId) => "bwrap-" + createHash("sha256").update(botId).digest("hex").slice(0, 24);
// Reject "." / ".." / leading-dot ids: botId ".." would make the home DATA_DIR itself.
const safeId = (s) =>
  typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(s) && !s.includes("..");
// The home is always DATA_DIR/homes/<botId> on this host. Same-host workers
// must send exactly that; a remote-home worker sends its own
// <DATA_DIR>/homes/<botId> (botId is the homeKey), which maps here by the
// validated basename. Anything else is rejected, never followed.
function homePathOk(homePath, botId) {
  if (typeof homePath !== "string" || homePath.includes("\0")) return false;
  const resolved = path.resolve(homePath);
  if (resolved === path.join(HOMES_DIR, botId)) return true;
  return (
    REMOTE_HOME &&
    path.isAbsolute(homePath) &&
    path.basename(resolved) === botId &&
    path.basename(path.dirname(resolved)) === "homes"
  );
}

function authed(req) {
  const got = Buffer.from(req.headers.authorization ?? "");
  const want = Buffer.from(`Bearer ${TOKEN}`);
  return got.length === want.length && timingSafeEqual(got, want);
}
function json(res, code, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
async function bodyJson(req, limitBytes) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limitBytes) throw new HttpError(413, "Request body is too large.");
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
}
function identityOk(req, entry) {
  return (
    req.headers["x-argo-bot-id"] === entry.botId && req.headers["x-argo-space-id"] === entry.spaceId
  );
}

// --- registry persistence ---------------------------------------------------
let saveChain = Promise.resolve();
function saveRegistry() {
  const snapshot = JSON.stringify({
    version: 1,
    computers: [...registry.values()].map(({ botId, spaceId, running }) => ({
      botId,
      spaceId,
      running,
    })),
  });
  saveChain = saveChain
    .catch(() => {})
    .then(async () => {
      const tmp = `${REGISTRY_FILE}.tmp-${process.pid}`;
      await writeFile(tmp, snapshot, { mode: 0o600 });
      await rename(tmp, REGISTRY_FILE);
    });
  return saveChain;
}
async function loadRegistry() {
  await mkdir(HOMES_DIR, { recursive: true });
  let raw;
  try {
    raw = await readFile(REGISTRY_FILE, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return;
    throw e;
  }
  const parsed = JSON.parse(raw); // corrupt registry: fail closed at startup
  for (const c of parsed.computers ?? []) {
    if (!safeId(c.botId) || !safeId(c.spaceId)) continue;
    registry.set(idFor(c.botId), {
      botId: c.botId,
      spaceId: c.spaceId,
      home: path.join(HOMES_DIR, c.botId),
      running: c.running === true,
      children: new Set(),
      homeCache: null,
    });
  }
}

// --- synthetic /etc -----------------------------------------------------------
// Only what tools need; never the host /etc wholesale (shadow, sudoers, ssh
// host keys are root-readable when the supervisor runs as root).
const ETC_DIR = path.join(DATA_DIR, ".bwrap-etc");
async function prepareEtc() {
  await mkdir(ETC_DIR, { recursive: true });
  await writeFile(
    path.join(ETC_DIR, "passwd"),
    "root:x:0:0:root:/root:/bin/sh\nargo:x:1000:1000:argo:/home/argo:/bin/bash\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n",
    { mode: 0o644 },
  );
  await writeFile(path.join(ETC_DIR, "group"), "root:x:0:\nargo:x:1000:\nnogroup:x:65534:\n", {
    mode: 0o644,
  });
}
function etcBinds() {
  const binds = [
    ["--ro-bind", path.join(ETC_DIR, "passwd"), "/etc/passwd"],
    ["--ro-bind", path.join(ETC_DIR, "group"), "/etc/group"],
  ];
  const names = [
    "hosts",
    "nsswitch.conf",
    "ld.so.cache",
    "localtime",
    "timezone",
    "protocols",
    "services",
    "ssl",
    "alternatives",
    "ca-certificates.conf",
    "mime.types",
  ];
  if (NETWORK === "host") names.push("resolv.conf", "ssh/ssh_config", "ssh/ssh_config.d");
  try {
    for (const name of readdirSync("/etc")) if (/^python3(\.\d+)?$/.test(name)) names.push(name);
  } catch {}
  for (const name of names) {
    if (existsSync(`/etc/${name}`)) binds.push(["--ro-bind", `/etc/${name}`, `/etc/${name}`]);
  }
  return binds.flat();
}

// Fresh /proc for the pid namespace is preferred, but mounting proc is often
// denied in LXC / masked-proc containers; probe once and fall back to a
// read-only bind of the host proc (host pids/cmdlines visible, environ not).
function probeProc() {
  if (PROC_MODE === "bind" || PROC_MODE === "none") return PROC_MODE;
  const args = [
    "--clearenv",
    "--ro-bind",
    "/usr",
    "/usr",
    ...(existsSync("/lib64") ? ["--ro-bind", "/lib64", "/lib64"] : []),
    "--ro-bind",
    "/lib",
    "/lib",
    "--proc",
    "/proc",
    "--unshare-user",
    "--unshare-pid",
    "--uid",
    "1000",
    "--gid",
    "1000",
    "/bin/true",
  ];
  const ok = spawnSync("bwrap", args, { timeout: 5000 }).status === 0;
  if (ok) return "proc";
  if (PROC_MODE === "proc") {
    console.error("ARGO_BWRAP_PROC=proc but mounting /proc is denied here");
    process.exit(1);
  }
  console.error("warning: mounting fresh /proc denied; falling back to host /proc bind");
  return "bind";
}
const PROC = probeProc();

function bwrapArgs(entry, argv, cwd, env) {
  const args = [
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    "--cap-drop",
    "ALL",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/lib",
    "/lib",
    ...(existsSync("/lib64") ? ["--ro-bind", "/lib64", "/lib64"] : []),
    "--ro-bind",
    "/bin",
    "/bin",
    "--tmpfs",
    "/etc",
    ...etcBinds(),
    ...(PROC === "proc"
      ? ["--proc", "/proc"]
      : PROC === "bind"
        ? ["--ro-bind", "/proc", "/proc"]
        : ["--dir", "/proc"]),
    "--dev",
    "/dev",
    "--size",
    String(64 * 1024 * 1024),
    "--tmpfs",
    "/dev/shm",
    "--size",
    String(TMP_MB * 1024 * 1024),
    "--tmpfs",
    "/tmp",
    "--dir",
    "/var",
    "--size",
    String(64 * 1024 * 1024),
    "--tmpfs",
    "/var/tmp",
    "--dir",
    "/run",
    "--bind",
    entry.home,
    "/home/argo",
    "--chdir",
    cwd,
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-cgroup-try",
    ...(NETWORK === "host" ? [] : ["--unshare-net"]),
    "--uid",
    "1000",
    "--gid",
    "1000",
    "--setenv",
    "PATH",
    "/home/argo/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "--setenv",
    "LANG",
    "C.UTF-8",
    "--setenv",
    "TERM",
    "xterm",
    "--setenv",
    "SHELL",
    existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh",
    "--setenv",
    "TMPDIR",
    "/tmp",
  ];
  for (const [k, v] of Object.entries(env)) args.push("--setenv", k, v);
  // Identity env wins over request env, matching the mounted home.
  args.push(
    "--setenv",
    "HOME",
    "/home/argo",
    "--setenv",
    "USER",
    "argo",
    "--setenv",
    "LOGNAME",
    "argo",
  );
  args.push("--", ...argv);
  return args;
}

// --- validation ---------------------------------------------------------------
function validateExec(body) {
  if (!body || typeof body !== "object") throw new HttpError(400, "invalid exec body");
  let argv = body.argv;
  if (argv === undefined || (Array.isArray(argv) && argv.length === 0))
    argv = ["/bin/echo", "ready"];
  if (
    !Array.isArray(argv) ||
    argv.length > 256 ||
    argv.some((a) => typeof a !== "string" || a.includes("\0")) ||
    argv.reduce((n, a) => n + a.length, 0) > 256 * 1024
  )
    throw new HttpError(400, "invalid argv");
  const env = body.env ?? {};
  if (typeof env !== "object" || Array.isArray(env)) throw new HttpError(400, "invalid env");
  const entries = Object.entries(env);
  if (
    entries.length > 128 ||
    entries.some(
      ([k, v]) =>
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ||
        typeof v !== "string" ||
        v.includes("\0") ||
        v.length > 32768,
    )
  )
    throw new HttpError(400, "invalid env");
  let cwd = "/home/argo";
  if (body.cwd !== undefined && body.cwd !== "" && body.cwd !== "." && body.cwd !== "/") {
    if (typeof body.cwd !== "string" || body.cwd.includes("\0"))
      throw new HttpError(400, "invalid cwd");
    const rel = body.cwd.replace(/^\/home\/argo(?=\/|$)/, "").replace(/^\//, "");
    const segments = rel.split("/").filter((s) => s && s !== ".");
    if (segments.includes("..") || (body.cwd.startsWith("/") && !body.cwd.startsWith("/home/argo")))
      throw new HttpError(400, "cwd escapes home");
    cwd = segments.length ? `/home/argo/${segments.join("/")}` : "/home/argo";
  }
  const timeoutMs = Math.min(Math.max(Number(body.timeoutMs ?? 120000) || 120000, 1000), 600000);
  return { argv, env, cwd, timeoutMs };
}

const CLEANUP_COMMANDS = new Set([
  "rm",
  "cd",
  "echo",
  "mkdir",
  "rmdir",
  "du",
  "df",
  "ls",
  "find",
  "sort",
  "head",
  "tail",
  "trash",
  "trash-put",
]);
function isCleanupCommand(argv) {
  let args = argv;
  if (args[0] === "env") {
    // provider encodes unsetEnv as env -u NAME -- ...
    let i = 1;
    while (args[i] === "-u") i += 2;
    if (args[i] === "--") i += 1;
    args = args.slice(i);
  }
  let script;
  if (/(^|\/)(ba)?sh$/.test(args[0] ?? "")) {
    const flag = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
    script = flag >= 0 ? (args[flag + 1] ?? "") : args.join(" ");
  } else script = args.join(" ");
  const parts = script
    .split(/&&|\|\||;|\|/)
    .map((p) => p.trim())
    .filter(Boolean);
  return (
    parts.length > 0 &&
    parts.every((part) => {
      const word = part.replace(/^(sudo|cd\s+\S+\s*&&)\s+/, "").split(/\s+/)[0] ?? "";
      return CLEANUP_COMMANDS.has(word.replace(/^.*\//, ""));
    })
  );
}

async function homeMb(entry, force = false) {
  const now = Date.now();
  if (!force && entry.homeCache && now - entry.homeCache.at < 60000) return entry.homeCache.mb;
  let total = 0;
  const walk = async (dir) => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(dir, e.name);
      if (e.isDirectory())
        await walk(p); // Dirent: symlinked dirs are not directories here
      else if (e.isFile()) total += (await lstat(p).catch(() => ({ size: 0 }))).size;
    }
  };
  await walk(entry.home);
  const mb = total / 1048576;
  entry.homeCache = { at: now, mb };
  return mb;
}

// --- home-confined file paths ---------------------------------------------------
// Lexical containment is not enough: a symlink inside the home must not let
// files read/write escape to the host or another scout's home.
async function assertHomeDir(entry) {
  const st = await lstat(entry.home).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isDirectory())
    throw new HttpError(409, "computer home is missing");
  const [realHome, realHomes] = await Promise.all([realpath(entry.home), realpath(HOMES_DIR)]);
  if (realHome !== path.join(realHomes, entry.botId))
    throw new HttpError(409, "computer home is missing");
}
function homeSegments(p) {
  if (typeof p !== "string" || p.includes("\0")) throw new HttpError(400, "invalid path");
  const rel = p
    .replace(/\\/g, "/")
    .replace(/^\/home\/argo(?=\/|$)/, "")
    .replace(/^\/+/, "");
  const segments = rel.split("/").filter((s) => s && s !== ".");
  if (segments.includes("..")) throw new HttpError(400, "path escapes home");
  return segments;
}
async function resolveInHome(entry, p, { createParents = false } = {}) {
  await assertHomeDir(entry);
  const segments = homeSegments(p);
  let current = entry.home;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);
    const st = await lstat(current).catch(() => null);
    if (!st) {
      if (createParents && i < segments.length - 1) {
        await mkdir(current);
        continue;
      }
      if (createParents || i === segments.length - 1) return current;
      throw new HttpError(404, "not found");
    }
    if (st.isSymbolicLink()) throw new HttpError(400, "path escapes home");
    if (i < segments.length - 1 && !st.isDirectory()) throw new HttpError(400, "not a directory");
  }
  return current;
}

// --- exec concurrency -------------------------------------------------------------
let activeExec = 0;
const execQueue = [];
function acquireExec(res) {
  if (activeExec < MAX_EXEC) {
    activeExec++;
    return Promise.resolve(true);
  }
  if (execQueue.length >= MAX_EXEC_QUEUE) return Promise.resolve(false);
  return new Promise((resolve) => {
    const waiter = { resolve, cancelled: false };
    execQueue.push(waiter);
    res.on("close", () => {
      if (!waiter.granted) {
        waiter.cancelled = true;
        resolve(false);
      }
    });
  });
}
function releaseExec() {
  while (execQueue.length) {
    const waiter = execQueue.shift();
    if (!waiter.cancelled) {
      waiter.granted = true;
      waiter.resolve(true);
      return;
    }
  }
  activeExec--;
}
function killChildren(entry) {
  for (const child of entry.children) child.kill("SIGKILL");
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/health") return json(res, 200, { ok: true, image: "bwrap-scout" });
    if (!authed(req)) return json(res, 401, { error: "unauthorized" });

    if (req.method === "POST" && url.pathname === "/computers") {
      const b = await bodyJson(req, 1024 * 1024);
      if (!safeId(b.botId) || !safeId(b.spaceId)) return json(res, 400, { error: "bad identity" });
      if (req.headers["x-argo-bot-id"] !== b.botId || req.headers["x-argo-space-id"] !== b.spaceId)
        return json(res, 403, { error: "identity mismatch" });
      if (!homePathOk(b.homePath, b.botId))
        return json(res, 400, { error: "computer home must be the bot's home directory" });
      if (b.profile !== undefined && !ALLOWED_PROFILES.has(b.profile))
        return json(res, 400, {
          error: `profile not available on headless scout: ${String(b.profile).slice(0, 32)}`,
        });
      const id = idFor(b.botId);
      let entry = registry.get(id);
      const existed = Boolean(entry);
      if (entry && entry.spaceId !== b.spaceId)
        return json(res, 403, { error: "identity mismatch" });
      if (!entry) {
        const spaceCount = [...registry.values()].filter((e) => e.spaceId === b.spaceId).length;
        if (SPACE_LIMIT > 0 && spaceCount >= SPACE_LIMIT)
          return json(res, 429, {
            error: `Computer limit reached for space (max: ${SPACE_LIMIT})`,
          });
        if (registry.size >= MAX_SCOUTS)
          return json(res, 429, { error: `Computer limit reached for space (max: ${MAX_SCOUTS})` });
        entry = {
          botId: b.botId,
          spaceId: b.spaceId,
          home: path.join(HOMES_DIR, b.botId),
          running: false,
          children: new Set(),
          homeCache: null,
        };
        registry.set(id, entry); // synchronously, before any await: no provision race
      }
      try {
        await mkdir(entry.home, { recursive: true });
        await assertHomeDir(entry);
      } catch (e) {
        if (!existed) registry.delete(id);
        throw e;
      }
      const started = !entry.running;
      entry.running = true;
      await saveRegistry();
      return json(res, 200, { id, image: "bwrap-scout", resumed: existed, started });
    }

    const m = url.pathname.match(
      /^\/computers\/([^/]+)(?:\/(exec|files|stop|browser|observe|actions|screen|screen-mode|terminal|input))?$/,
    );
    if (!m) return json(res, 404, { error: "not found" });
    const entry = registry.get(m[1]);
    if (!entry) return json(res, 404, { error: "computer not found" });
    if (!identityOk(req, entry)) return json(res, 403, { error: "identity mismatch" });
    const action = m[2];

    if (!action && req.method === "GET")
      return json(res, 200, { id: m[1], running: entry.running, image: "bwrap-scout" });
    if (!action && req.method === "DELETE") {
      killChildren(entry);
      registry.delete(m[1]); // home kept on disk; next provision is fresh
      await saveRegistry();
      return json(res, 200, { ok: true });
    }
    if (action === "stop" && req.method === "POST") {
      killChildren(entry);
      entry.running = false;
      entry.homeCache = null;
      await saveRegistry();
      return json(res, 200, { ok: true });
    }
    if (action === "screen" && req.method === "DELETE") return json(res, 200, { ok: true });
    if (
      ["browser", "observe", "actions", "screen", "screen-mode", "terminal", "input"].includes(
        action,
      )
    )
      return json(res, 501, { error: "headless scout: no screen/browser" });

    if (action === "exec" && req.method === "POST") {
      if (!entry.running) return json(res, 409, { error: "computer is not running" });
      const { argv, env, cwd, timeoutMs } = validateExec(await bodyJson(req, 1024 * 1024));
      await assertHomeDir(entry);
      const capped =
        MAX_HOME_MB > 0 && !UNLIMITED_SPACES.has(entry.spaceId) && !isCleanupCommand(argv);
      if (capped && (await homeMb(entry)) >= MAX_HOME_MB) {
        return json(res, 200, {
          stdout: "",
          stderr: `This computer's storage is full (limit ${MAX_HOME_MB} MB). Delete files you no longer need (rm, or find large ones with du -sh ~/* | sort -h), then try again.`,
          code: 1,
        });
      }
      if (!(await acquireExec(res))) {
        if (!res.writableEnded && !res.destroyed)
          return json(res, 503, { error: "Not enough free memory to start another computer" });
        return;
      }
      if (!entry.running || registry.get(m[1]) !== entry) {
        releaseExec();
        return json(res, 409, { error: "computer is not running" });
      }
      let child;
      try {
        res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-cache" });
        let sent = 0,
          overCap = false,
          finished = false;
        const send = (e) => {
          if (finished || res.writableEnded) return true;
          if (overCap && e.type !== "exit") return true; // discard, don't pause the pipe
          const line = JSON.stringify(e) + "\n";
          sent += Buffer.byteLength(line); // provider caps encoded NDJSON bytes
          if (sent > OUTPUT_CAP_BYTES && !overCap) {
            overCap = true;
            res.write(
              JSON.stringify({ type: "stderr", data: "exec failed: response too large\n" }) + "\n",
            );
            child?.kill("SIGKILL");
            return true;
          }
          return res.write(line);
        };
        child = spawn(
          "prlimit",
          [
            "--nofile=1024:1024",
            `--fsize=${MAX_FILE_MB * 1024 * 1024}`,
            "--core=0",
            "--",
            "bwrap",
            ...bwrapArgs(entry, argv, cwd, env),
          ],
          { stdio: ["ignore", "pipe", "pipe"], env: {}, cwd: DATA_DIR },
        );
        entry.children.add(child);
        const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
        const homeTimer = capped
          ? setInterval(async () => {
              if ((await homeMb(entry, true).catch(() => 0)) >= MAX_HOME_MB + 128) {
                send({
                  type: "stderr",
                  data: "Stopped: this computer's storage passed its limit while the command ran. Delete files you no longer need, then try again.\n",
                });
                child.kill("SIGKILL");
              }
            }, 15000)
          : null;
        res.on("close", () => {
          if (!finished) child.kill("SIGKILL");
        });
        for (const [stream, type] of [
          [child.stdout, "stdout"],
          [child.stderr, "stderr"],
        ]) {
          stream.on("data", (d) => {
            if (!send({ type, data: d.toString() })) stream.pause();
          });
        }
        res.on("drain", () => {
          child.stdout.resume();
          child.stderr.resume();
        });
        await new Promise((resolve) => {
          let settled = false;
          const done = (code) => {
            if (!settled) {
              settled = true;
              resolve(overCap ? 1 : (code ?? 1));
            }
          };
          child.on("error", (e) => {
            send({ type: "stderr", data: String(e.message) });
            done(1);
          });
          child.on("close", done);
          // A paused pipe (backpressure) can delay 'close' after the process
          // is killed; resume and settle on 'exit' if stdio does not drain.
          child.on("exit", (code) => {
            child.stdout.resume();
            child.stderr.resume();
            setTimeout(() => done(code), 1000).unref();
          });
        }).then((code) => {
          clearTimeout(timer);
          if (homeTimer) clearInterval(homeTimer);
          entry.children.delete(child);
          entry.homeCache = null;
          finished = true;
          if (!res.writableEnded) {
            res.write(JSON.stringify({ type: "exit", code }) + "\n");
            res.end();
          }
        });
      } finally {
        releaseExec();
      }
      return;
    }

    if (action === "files" && req.method === "GET") {
      const rel = homeSegments(url.searchParams.get("path") ?? "").join("/");
      const full = await resolveInHome(entry, rel);
      const st = await lstat(full).catch(() => null);
      if (!st) return json(res, 404, { error: "not found" });
      if (url.searchParams.get("mode") === "read") {
        const maxBytes = url.searchParams.has("maxBytes")
          ? Number(url.searchParams.get("maxBytes"))
          : undefined;
        if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0))
          return json(res, 400, { error: "invalid maxBytes" });
        if (!st.isFile()) return json(res, 400, { error: "not a file" });
        const limit = Math.min(maxBytes ?? FILE_READ_CAP_BYTES, FILE_READ_CAP_BYTES);
        if (st.size > limit)
          return json(res, 413, { error: `computer file exceeds ${maxBytes ?? limit} bytes` });
        const handle = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          // Read at most limit+1 so a file growing after the stat cannot
          // blow up supervisor memory.
          const buf = Buffer.alloc(limit + 1);
          let offset = 0;
          while (offset < buf.length) {
            const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
          }
          if (offset > limit)
            return json(res, 413, { error: `computer file exceeds ${maxBytes ?? limit} bytes` });
          return json(res, 200, { content: buf.subarray(0, offset).toString("base64") });
        } finally {
          await handle.close();
        }
      }
      if (!st.isDirectory()) return json(res, 400, { error: "not a directory" });
      const entries = [];
      for (const e of await readdir(full, { withFileTypes: true })) {
        if (e.isSymbolicLink() || (!e.isDirectory() && !e.isFile())) continue;
        const s2 = await lstat(path.join(full, e.name)).catch(() => null);
        if (!s2) continue;
        entries.push({
          path: rel ? `${rel}/${e.name}` : e.name,
          kind: e.isDirectory() ? "dir" : "file",
          size: s2.size,
          ...(e.isFile() && s2.mode & 0o100 ? { executable: true } : {}),
        });
        if (entries.length > 50000) return json(res, 413, { error: "directory too large" });
      }
      return json(
        res,
        200,
        entries.sort((a, b) => a.path.localeCompare(b.path)),
      );
    }
    if (action === "files" && req.method === "POST") {
      const b = await bodyJson(req, 17 * 1024 * 1024);
      if (typeof b.content !== "string" || !homeSegments(b.path).length)
        return json(res, 400, { error: "invalid file write" });
      const full = await resolveInHome(entry, b.path, { createParents: true });
      const handle = await open(
        full,
        constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
        b.executable ? 0o755 : 0o644,
      );
      try {
        await handle.writeFile(Buffer.from(b.content, "base64"));
        await handle.chmod(b.executable ? 0o755 : 0o644);
      } finally {
        await handle.close();
      }
      entry.homeCache = null;
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: "not found" });
  } catch (e) {
    return json(res, e instanceof HttpError ? e.status : 500, { error: String(e?.message ?? e) });
  }
});
server.requestTimeout = 0; // exec streams may run up to the 600s command cap
server.headersTimeout = 60000;
server.maxConnections = 128;

await loadRegistry();
await prepareEtc();
server.listen(PORT, "127.0.0.1", () =>
  console.log(
    `bwrap scout supervisor on 127.0.0.1:${PORT} data=${DATA_DIR} network=${NETWORK} proc=${PROC} remoteHome=${REMOTE_HOME} scouts=${registry.size}`,
  ),
);
