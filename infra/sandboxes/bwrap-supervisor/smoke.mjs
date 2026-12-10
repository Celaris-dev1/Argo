// Local smoke test: 25 idle scouts, exec + persistence, identity, env/etc
// isolation, symlink confinement, files export/import, home cap cleanup,
// stop-kills-exec, and registry persistence across a supervisor restart.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = await mkdtemp(path.join(tmpdir(), "bwrap-scout-"));
const token = "smoke-token-0123456789-0123456789-ab";
const port = 17092;
const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "server.mjs");
let server;
function start(extraEnv = {}) {
  server = spawn("node", [serverPath], {
    env: {
      ...process.env,
      DATA_DIR: dir,
      SUPERVISOR_PORT: String(port),
      SANDBOX_SUPERVISOR_TOKEN: token,
      SANDBOX_SUPERVISOR_REMOTE_HOME: "1",
      ARGO_MAX_HOME_MB: "8",
      ...extraEnv,
    },
    stdio: "ignore",
  });
}
async function waitHealth() {
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(base + "/health")).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("supervisor did not become healthy");
}
const base = `http://127.0.0.1:${port}`;
async function req(method, p, body, bot = "bot0", space = "space1") {
  const res = await fetch(base + p, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-argo-bot-id": bot,
      "x-argo-space-id": space,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, text: await res.text() };
}
const homePath = (bot) => path.join(dir, "homes", bot);
const provision = (bot, space = "space1") =>
  req("POST", "/computers", { botId: bot, homePath: homePath(bot), spaceId: space }, bot, space);
function check(cond, label, extra = "") {
  if (!cond) throw new Error(`${label}: ${extra}`);
}

try {
  start();
  await waitHealth();
  const ids = [];
  for (let i = 0; i < 25; i++) {
    const r = await provision(`bot${i}`);
    check(r.status === 200, `provision ${i}`, r.text);
    const body = JSON.parse(r.text);
    check(body.resumed === false && body.started === true, "first provision is fresh", r.text);
    ids.push(body.id);
  }
  // Remote-home mode: a worker on another host sends its own
  // <DATA_DIR>/homes/<homeKey>; it maps to DATA_DIR/homes/<homeKey> here.
  const remote = await req(
    "POST",
    "/computers",
    { botId: "botX", homePath: "/data/homes/botX", spaceId: "space1" },
    "botX",
  );
  check(remote.status === 200, "remote homePath mapped", remote.text);
  const remoteId = JSON.parse(remote.text).id;
  const remoteWrite = await req(
    "POST",
    `/computers/${remoteId}/exec`,
    { argv: ["/bin/sh", "-c", "echo remote > note.txt"] },
    "botX",
  );
  check(remoteWrite.text.includes('"code":0'), "remote home exec", remoteWrite.text);
  check(
    (await readFile(path.join(homePath("botX"), "note.txt"), "utf8")).includes("remote"),
    "remote home lands under supervisor DATA_DIR",
  );
  // Anything that is not .../homes/<botId> is still rejected, never followed.
  for (const [bot, badPath] of [
    ["botY", "/data/homes/other"],
    ["botY", "/data/botY"],
    ["botY", "homes/botY"],
    ["botY", "/data/homes/botY/nested"],
  ]) {
    const bad = await req(
      "POST",
      "/computers",
      { botId: bot, homePath: badPath, spaceId: "space1" },
      bot,
    );
    check(bad.status === 400, `homePath ${badPath} rejected`, bad.text);
  }
  const dotdot = await req(
    "POST",
    "/computers",
    { botId: "..", homePath: dir, spaceId: "space1" },
    "..",
  );
  check(dotdot.status === 400, "dotdot botId rejected", dotdot.text);

  const run = await req("POST", `/computers/${ids[0]}/exec`, {
    argv: ["/bin/sh", "-c", "echo hello > note.txt; cat note.txt; ls /home"],
  });
  check(run.text.includes("hello") && run.text.includes('"code":0'), "exec", run.text);
  const again = await req("POST", `/computers/${ids[0]}/exec`, { argv: ["/bin/cat", "note.txt"] });
  check(again.text.includes("hello"), "home persists", again.text);

  // Supervisor env (token) must not leak; host /etc/shadow must not be bound.
  const env = await req("POST", `/computers/${ids[0]}/exec`, {
    argv: ["/bin/sh", "-c", "env; ls /etc; cat /etc/shadow 2>&1; id -un; echo PATH=$PATH"],
    env: { PATH: "/custom/bin:/usr/bin:/bin", MARKER: "yes" },
  });
  check(
    !env.text.includes(token) && !env.text.includes("SANDBOX_SUPERVISOR_TOKEN"),
    "token leak",
    env.text,
  );
  check(env.text.includes("/etc/shadow: No such file"), "shadow bound", env.text);
  check(
    env.text.includes("MARKER=yes") && env.text.includes("PATH=/custom/bin"),
    "env passthrough",
    env.text,
  );
  check(env.text.includes("argo"), "passwd entry", env.text);

  const wrong = await req("GET", `/computers/${ids[0]}`, undefined, "bot1");
  check(wrong.status === 403, "identity enforced", wrong.text);
  const cwdEscape = await req("POST", `/computers/${ids[0]}/exec`, {
    argv: ["/bin/pwd"],
    cwd: "/home/argo/../etc",
  });
  check(cwdEscape.status === 400, "cwd escape rejected", cwdEscape.text);

  // Symlinks inside the home must not escape via the files API.
  await symlink("/etc", path.join(homePath("bot0"), "escape"));
  await symlink("/etc/hosts", path.join(homePath("bot0"), "hosts-link"));
  const symRead = await req("GET", `/computers/${ids[0]}/files?path=hosts-link&mode=read`);
  check(symRead.status === 400, "symlink read rejected", symRead.text);
  const symWrite = await req("POST", `/computers/${ids[0]}/files`, {
    path: "escape/pwned",
    content: Buffer.from("x").toString("base64"),
  });
  check(symWrite.status === 400, "symlink write rejected", symWrite.text);

  // Files write/read/list + executable bit, then export/import to another scout
  // (the checkpoint/import shape the provider walks).
  const write = await req("POST", `/computers/${ids[0]}/files`, {
    path: "sub/run.sh",
    content: Buffer.from("#!/bin/sh\necho imported\n").toString("base64"),
    executable: true,
  });
  check(write.status === 200, "file write", write.text);
  const list = JSON.parse((await req("GET", `/computers/${ids[0]}/files?path=sub&mode=list`)).text);
  check(
    list[0]?.path === "sub/run.sh" && list[0]?.executable === true,
    "file list",
    JSON.stringify(list),
  );
  const read = JSON.parse(
    (await req("GET", `/computers/${ids[0]}/files?path=sub/run.sh&mode=read`)).text,
  );
  const imported = await req(
    "POST",
    `/computers/${ids[1]}/files`,
    { path: "sub/run.sh", content: read.content, executable: true },
    "bot1",
  );
  check(imported.status === 200, "import write", imported.text);
  const importedRun = await req(
    "POST",
    `/computers/${ids[1]}/exec`,
    { argv: ["/bin/sh", "sub/run.sh"] },
    "bot1",
  );
  check(importedRun.text.includes("imported"), "imported file runs", importedRun.text);

  // Home cap: non-cleanup exec refused, cleanup still allowed.
  await writeFile(path.join(homePath("bot0"), "big.bin"), Buffer.alloc(9 * 1024 * 1024));
  const capped = await req("POST", `/computers/${ids[0]}/exec`, {
    argv: ["/bin/sh", "-c", "touch x"],
  });
  check(capped.text.includes("storage is full"), "home cap refusal", capped.text);
  const cleanup = await req("POST", `/computers/${ids[0]}/exec`, { argv: ["/bin/rm", "big.bin"] });
  check(cleanup.text.includes('"code":0'), "cleanup allowed over cap", cleanup.text);

  // Network is unshared: the supervisor's own localhost port is unreachable.
  const net = await req("POST", `/computers/${ids[0]}/exec`, {
    argv: [
      "/bin/bash",
      "-c",
      `timeout 2 bash -c 'exec 3<>/dev/tcp/127.0.0.1/${port}' && echo REACHED || echo isolated`,
    ],
  });
  check(net.text.includes("isolated") && !net.text.includes("REACHED"), "network none", net.text);

  // Team layout commands (shared/ + bots/<bot>) run as plain execs.
  const team = JSON.parse((await provision("team-0123456789abcdef")).text);
  const layout = await req(
    "POST",
    `/computers/${team.id}/exec`,
    { argv: ["mkdir", "-p", "shared", "bots/botA"], cwd: "/home/argo" },
    "team-0123456789abcdef",
  );
  check(layout.text.includes('"code":0'), "team layout", layout.text);

  // Exec concurrency is queued, not unbounded; output is capped.
  const parallel = await Promise.all(
    [0, 1, 2].map(() =>
      req("POST", `/computers/${ids[0]}/exec`, { argv: ["/bin/sh", "-c", "sleep 1; echo done"] }),
    ),
  );
  check(
    parallel.every((r) => r.text.includes("done")),
    "exec queue",
    parallel.map((r) => r.text).join(),
  );
  const flood = await req("POST", `/computers/${ids[0]}/exec`, {
    argv: ["/bin/sh", "-c", "yes | head -c 20000000"],
  });
  check(
    flood.text.includes("response too large") && flood.text.length < 17 * 1024 * 1024,
    "output cap",
    String(flood.text.length),
  );

  // Stop kills an in-flight exec; re-provision resumes (not fresh).
  const sleeping = req("POST", `/computers/${ids[0]}/exec`, {
    argv: ["/bin/sh", "-c", "sleep 30; echo survived"],
    timeoutMs: 60000,
  });
  await new Promise((r) => setTimeout(r, 500));
  await req("POST", `/computers/${ids[0]}/stop`);
  const slept = await sleeping;
  check(!slept.text.includes("survived"), "stop kills exec", slept.text);
  const resumed = JSON.parse((await provision("bot0")).text);
  check(
    resumed.resumed === true && resumed.started === true,
    "resume after stop",
    JSON.stringify(resumed),
  );

  // Registry persists across a supervisor restart: no re-provision needed.
  server.kill();
  await new Promise((r) => setTimeout(r, 300));
  start();
  await waitHealth();
  const afterRestart = await req("POST", `/computers/${ids[0]}/exec`, {
    argv: ["/bin/cat", "note.txt"],
  });
  check(afterRestart.text.includes("hello"), "exec after supervisor restart", afterRestart.text);

  // DELETE drops the registry entry (next provision fresh) but keeps the home.
  await req("DELETE", `/computers/${ids[0]}`);
  const gone = await req("GET", `/computers/${ids[0]}`);
  check(
    gone.status === 404 && gone.text.includes("computer not found"),
    "delete removes entry",
    gone.text,
  );
  const fresh = JSON.parse((await provision("bot0")).text);
  check(fresh.resumed === false, "provision after delete is fresh", JSON.stringify(fresh));
  const kept = await req("POST", `/computers/${ids[0]}/exec`, { argv: ["/bin/cat", "note.txt"] });
  check(kept.text.includes("hello"), "home kept after delete", kept.text);

  // Without remote-home mode the strict same-host contract returns: a worker
  // path under another DATA_DIR is rejected, the exact local path works.
  server.kill();
  await new Promise((r) => setTimeout(r, 300));
  start({ SANDBOX_SUPERVISOR_REMOTE_HOME: "0" });
  await waitHealth();
  const strict = await req(
    "POST",
    "/computers",
    { botId: "botStrict", homePath: "/data/homes/botStrict", spaceId: "space1" },
    "botStrict",
  );
  check(strict.status === 400, "remote homePath rejected when remote-home off", strict.text);
  check((await provision("botStrict")).status === 200, "exact local homePath still works");

  console.log(
    "bwrap scout smoke ok: 25 provisioned, exec/persistence/identity/isolation/files/cap/stop/restart/remote-home verified",
  );
} finally {
  server?.kill();
}
