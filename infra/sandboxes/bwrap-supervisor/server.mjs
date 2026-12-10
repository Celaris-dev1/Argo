// Bubblewrap Scout supervisor: Docker-supervisor-compatible subset for headless
// Scout computers on hosts without Docker nesting (e.g. an LXC VPS).
// Zero dependencies. Homes persist under DATA_DIR/homes/<botId>; idle scouts
// are just directories (no process), so 20+ idle scouts cost disk only.
// Security: bearer token required (scoped to this shard only — never reuse the
// fleet supervisor token), bot/space identity headers must match the registry,
// network is unshared by default (ARGO_BWRAP_NETWORK=host opts into host net,
// which exposes localhost services to scout code — avoid on untrusted hosts).
import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";

const PORT = Number(process.env.SUPERVISOR_PORT ?? 7091);
const DATA_DIR = path.resolve(process.env.DATA_DIR ?? "./data");
const TOKEN = process.env.SANDBOX_SUPERVISOR_TOKEN ?? "";
const NETWORK = process.env.ARGO_BWRAP_NETWORK ?? "none";
const MAX_SCOUTS = Number(process.env.ARGO_BWRAP_MAX_SCOUTS ?? 64);
const MAX_HOME_MB = Number(process.env.ARGO_MAX_HOME_MB ?? 256);
if (TOKEN.length < 32) { console.error("SANDBOX_SUPERVISOR_TOKEN must be >=32 chars"); process.exit(1); }

const registry = new Map(); // id -> {botId, spaceId, home, running}
const idFor = (botId) => "bwrap-" + createHash("sha256").update(botId).digest("hex").slice(0, 24);
const safeId = (s) => /^[A-Za-z0-9._-]{1,128}$/.test(s ?? "");

function authed(req) {
  const got = Buffer.from(req.headers.authorization ?? "");
  const want = Buffer.from(`Bearer ${TOKEN}`);
  return got.length === want.length && timingSafeEqual(got, want);
}
function json(res, code, body) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
async function bodyJson(req) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 17 * 1024 * 1024) throw new Error("body too large"); chunks.push(c); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}
function identityOk(req, entry) {
  return req.headers["x-argo-bot-id"] === entry.botId && req.headers["x-argo-space-id"] === entry.spaceId;
}
async function homeMb(home) {
  let total = 0;
  const walk = async (dir) => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) total += (await stat(p).catch(() => ({ size: 0 }))).size;
    }
  };
  await walk(home);
  return total / 1048576;
}
function bwrapArgs(entry, argv, cwd, env) {
  const args = [
    "--die-with-parent", "--new-session",
    "--ro-bind", "/usr", "/usr", "--ro-bind", "/lib", "/lib",
    ...(existsSync("/lib64") ? ["--ro-bind", "/lib64", "/lib64"] : []),
    "--ro-bind", "/bin", "/bin", "--ro-bind", "/etc", "/etc",
    "--ro-bind", "/proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    "--bind", entry.home, "/home/argo",
    "--chdir", cwd && cwd.startsWith("/home/argo") ? cwd : "/home/argo",
    "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try",
    ...(NETWORK === "host" ? [] : ["--unshare-net"]),
    "--uid", "1000", "--gid", "1000",
    "--setenv", "HOME", "/home/argo", "--setenv", "USER", "argo",
    "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin",
  ];
  for (const [k, v] of Object.entries(env ?? {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !["HOME","PATH","USER"].includes(k)) args.push("--setenv", k, String(v));
  }
  args.push("--", ...(argv?.length ? argv : ["/bin/echo", "ready"]));
  return args;
}
function resolveInHome(entry, p) {
  const rel = String(p ?? "").replace(/^\/home\/argo\/?/, "").replace(/^\//, "");
  const full = path.resolve(entry.home, rel);
  if (full !== entry.home && !full.startsWith(entry.home + path.sep)) throw new Error("path escapes home");
  return full;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/health") return json(res, 200, { ok: true, image: "bwrap-scout", scouts: registry.size, network: NETWORK });
    if (!authed(req)) return json(res, 401, { error: "unauthorized" });

    if (req.method === "POST" && url.pathname === "/computers") {
      const b = await bodyJson(req);
      if (!safeId(b.botId) || !safeId(b.spaceId)) return json(res, 400, { error: "bad identity" });
      if (req.headers["x-argo-bot-id"] !== b.botId || req.headers["x-argo-space-id"] !== b.spaceId)
        return json(res, 403, { error: "identity mismatch" });
      const id = idFor(b.botId);
      let entry = registry.get(id);
      if (!entry) {
        if (registry.size >= MAX_SCOUTS) return json(res, 429, { error: "Computer limit reached for space" });
        const home = path.join(DATA_DIR, "homes", b.botId);
        await mkdir(home, { recursive: true });
        entry = { botId: b.botId, spaceId: b.spaceId, home, running: false };
        registry.set(id, entry);
      }
      if (entry.spaceId !== b.spaceId) return json(res, 403, { error: "identity mismatch" });
      const resumed = entry.running; entry.running = true;
      return json(res, 200, { id, image: "bwrap-scout", resumed, started: !resumed });
    }

    const m = url.pathname.match(/^\/computers\/([^/]+)(?:\/(exec|files|stop|browser|observe|actions|screen|screen-mode|terminal|input))?$/);
    if (!m) return json(res, 404, { error: "not found" });
    const entry = registry.get(m[1]);
    if (!entry) return json(res, 404, { error: "computer not found" });
    if (!identityOk(req, entry)) return json(res, 403, { error: "identity mismatch" });
    const action = m[2];

    if (!action && req.method === "GET") return json(res, 200, { id: m[1], running: entry.running, image: "bwrap-scout" });
    if (!action && req.method === "DELETE") { entry.running = false; return json(res, 200, { ok: true }); } // home kept; never delete user data here
    if (action === "stop") { entry.running = false; return json(res, 200, { ok: true }); }
    if (action === "screen" && req.method === "DELETE") return json(res, 200, { ok: true });
    if (["browser", "observe", "actions", "screen", "screen-mode", "terminal", "input"].includes(action))
      return json(res, 501, { error: "headless scout: no screen/browser" });

    if (action === "exec" && req.method === "POST") {
      if (!entry.running) return json(res, 409, { error: "computer is not running" });
      const b = await bodyJson(req);
      if (MAX_HOME_MB > 0 && (await homeMb(entry.home)) > MAX_HOME_MB)
        return json(res, 200, { stdout: "", stderr: "home storage limit reached; delete files to continue", code: 1 });
      const timeoutMs = Math.min(Math.max(Number(b.timeoutMs ?? 120000), 1000), 600000);
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-cache" });
      const send = (e) => res.write(JSON.stringify(e) + "\n");
      const child = spawn("bwrap", bwrapArgs(entry, b.argv, b.cwd, b.env), { stdio: ["ignore", "pipe", "pipe"] });
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      child.stdout.on("data", (d) => send({ type: "stdout", data: d.toString() }));
      child.stderr.on("data", (d) => send({ type: "stderr", data: d.toString() }));
      child.on("error", (e) => { clearTimeout(timer); send({ type: "stderr", data: String(e.message) }); send({ type: "exit", code: 1 }); res.end(); });
      child.on("close", (code) => { clearTimeout(timer); send({ type: "exit", code: code ?? 1 }); res.end(); });
      return;
    }

    if (action === "files" && req.method === "GET") {
      const rel = String(url.searchParams.get("path") ?? "").replace(/^\/+/, "");
      const full = resolveInHome(entry, rel);
      const st = await stat(full).catch(() => null);
      if (!st) return json(res, 404, { error: "not found" });
      if (url.searchParams.get("mode") === "read") {
        const maxBytes = url.searchParams.has("maxBytes") ? Number(url.searchParams.get("maxBytes")) : undefined;
        if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) return json(res, 400, { error: "invalid maxBytes" });
        if (maxBytes !== undefined && st.size > maxBytes) return json(res, 413, { error: `computer file exceeds ${maxBytes} bytes` });
        const data = await readFile(full);
        return json(res, 200, { content: data.toString("base64") });
      }
      if (!st.isDirectory()) return json(res, 400, { error: "not a directory" });
      const entries = [];
      for (const e of await readdir(full, { withFileTypes: true })) {
        if (e.isSymbolicLink()) continue;
        const s2 = await stat(path.join(full, e.name)).catch(() => null);
        entries.push({ path: rel ? `${rel}/${e.name}` : e.name, kind: e.isDirectory() ? "dir" : "file", size: s2?.size ?? 0, ...(e.isFile() && s2 && (s2.mode & 0o100) ? { executable: true } : {}) });
      }
      return json(res, 200, entries.sort((a, b) => a.path.localeCompare(b.path)));
    }
    if (action === "files" && req.method === "POST") {
      const b = await bodyJson(req);
      const full = resolveInHome(entry, b.path);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, Buffer.from(String(b.content ?? ""), "base64"), { mode: b.executable ? 0o755 : 0o644 });
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: "not found" });
  } catch (e) {
    return json(res, 500, { error: String(e?.message ?? e) });
  }
});
server.listen(PORT, "127.0.0.1", () => console.log(`bwrap scout supervisor on 127.0.0.1:${PORT} data=${DATA_DIR} network=${NETWORK}`));
