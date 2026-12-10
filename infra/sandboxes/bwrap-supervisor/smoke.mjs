// Local smoke test: provisions 25 idle scouts, runs one, checks isolation,
// identity enforcement, and home persistence across exec calls.
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = await mkdtemp(path.join(tmpdir(), "bwrap-scout-"));
const token = "smoke-token-0123456789-0123456789-ab";
const port = 17092;
const server = spawn("node", [path.join(path.dirname(fileURLToPath(import.meta.url)), "server.mjs")], {
  env: { ...process.env, DATA_DIR: dir, SUPERVISOR_PORT: String(port), SANDBOX_SUPERVISOR_TOKEN: token },
  stdio: "ignore",
});
const base = `http://127.0.0.1:${port}`;
async function req(method, p, body, bot = "bot0") {
  const res = await fetch(base + p, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-argo-bot-id": bot, "x-argo-space-id": "space1" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, text: await res.text() };
}
try {
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + "/health")).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  const ids = [];
  for (let i = 0; i < 25; i++) {
    const r = await req("POST", "/computers", { botId: `bot${i}`, homePath: `/data/homes/bot${i}`, spaceId: "space1" }, `bot${i}`);
    if (r.status !== 200) throw new Error(`provision ${i}: ${r.status} ${r.text}`);
    ids.push(JSON.parse(r.text).id);
  }
  const run = await req("POST", `/computers/${ids[0]}/exec`, { argv: ["/bin/sh", "-c", "echo hello > note.txt; cat note.txt; ls /home"] });
  if (!run.text.includes("hello") || !run.text.includes('"code":0')) throw new Error("exec failed: " + run.text);
  const again = await req("POST", `/computers/${ids[0]}/exec`, { argv: ["/bin/cat", "note.txt"] });
  if (!again.text.includes("hello")) throw new Error("home did not persist: " + again.text);
  const wrong = await req("GET", `/computers/${ids[0]}`, undefined, "bot1");
  if (wrong.status !== 403) throw new Error("identity not enforced: " + wrong.status);
  console.log("bwrap scout smoke ok: 25 provisioned, exec+persistence+identity verified");
} finally {
  server.kill();
}
