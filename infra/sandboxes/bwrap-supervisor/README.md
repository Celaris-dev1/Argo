# Bubblewrap Scout supervisor

Headless Scout-only supervisor for hosts without Docker nesting (LXC VPS).
Implements the Docker supervisor subset the worker needs for shell/file work:
`GET /health`, `POST /computers`, `GET|DELETE /computers/:id`,
`POST /computers/:id/exec` (NDJSON stream), `GET|POST /computers/:id/files`,
`POST /computers/:id/stop`. Screen/browser/terminal/observe/actions/input
return 501 (headless); set `ARGO_COMPUTER_HEADLESS=1` on the worker so those
tools are not offered.

Idle scouts are directories only — no process per scout — so 20+ idle scouts
fit a 1.5-core / 4 GB / 10 GB host; active exec is the CPU bottleneck
(`ARGO_BWRAP_MAX_EXEC`, default 2 concurrent, the rest queue).

## Checkpoint contract (read before routing real users)

The worker drives this through `DockerSandboxProvider`, and kind `docker`
normally means "the computer mounts the worker's home directory":
`restoreComputerWorkspace`/`checkpointComputerWorkspace` do **not**
export/import files for a local home store, and for an object-backed store
they hydrate/commit the worker's local cache copy. Two supported layouts:

- **Same host (default):** worker and supervisor share one data dir, and the
  supervisor's `DATA_DIR` equals the worker's data dir, so the provision
  `homePath` is exactly `DATA_DIR/homes/<botId>`. The supervisor rejects any
  other `homePath` rather than checkpointing a different directory than the
  scout writes.
- **Remote home (trusted worker elsewhere, supervisor here over a tunnel):**
  set `SANDBOX_SUPERVISOR_REMOTE_HOME=1` on **both** the worker and this
  supervisor. The worker then treats the home as not mounted: restore
  imports the stored home through the files API and checkpoint exports the
  scout's files back into the worker's home store (local or object-backed).
  Provision still sends the worker's own `<worker DATA_DIR>/homes/<homeKey>`
  as `homePath`; the supervisor validates that shape (absolute,
  `.../homes/<botId>`, `botId` = homeKey) and maps it to
  `DATA_DIR/homes/<botId>` on this host — the supplied path is never used as
  a host path, and any other shape is rejected. Setting it on only one side
  is a misconfiguration: supervisor-only leaves the worker checkpointing its
  stale local copy; worker-only makes provision fail loudly here. The home
  on this host is the live working copy between checkpoints, so work since
  the last checkpoint is lost if this host dies first — checkpoint on
  idle/stop is what makes the stored revision current.
- `botId` here is the computer homeKey; team computers share one homeKey and
  home, with `shared/` + `bots/<botId>/` layout created by plain execs.
- The registry persists in `DATA_DIR/registry.json`, so exec/files/stop keep
  working across a supervisor restart without a re-provision. Re-provision
  after stop returns `resumed: true`; after DELETE it is fresh again
  (registry entry removed, home directory kept — this service never deletes
  home data; account/space deletion removes homes on the worker side).
- Homes are never deleted here, so runtime-limited hosts (e.g. a 3-day free
  VPS) must checkpoint homes to object storage before expiry or homes are
  lost with the host. Idle eviction of the local home copy is the worker's
  existing path and only safe once a checkpoint revision has landed.

## Run

```sh
DATA_DIR=/srv/argo-scouts SUPERVISOR_PORT=7091 \
SANDBOX_SUPERVISOR_TOKEN=<scoped-token-for-this-shard-only> \
SANDBOX_SUPERVISOR_REMOTE_HOME=1 \
ARGO_BWRAP_NETWORK=none ARGO_MAX_HOME_MB=256 \
node server.mjs
```

(`SANDBOX_SUPERVISOR_REMOTE_HOME=1` above is for the remote-worker layout;
the worker must set it too. Omit it for a same-host worker sharing
`DATA_DIR`.)

Binds 127.0.0.1 only. Expose it to the worker through an authenticated
tunnel/reverse proxy; never publish the port directly. Requires `bwrap` and
`prlimit` (util-linux). Run it as a **dedicated uid-1000 user**, not root:
scout uid 1000 maps to the supervisor's host uid, so a root supervisor makes
scout files root-owned (worker checkpoint/evict then needs root too) and any
root-readable host file that gets bound is scout-readable. If the token lives
in a root-only env file, let systemd read it (`EnvironmentFile=`) and drop to
the service user (`User=`), and `chown -R` existing homes once.

Useful knobs: `ARGO_BWRAP_MAX_SCOUTS` (64), `SANDBOX_MAX_COMPUTERS_PER_SPACE`
(0 = off), `ARGO_MAX_HOME_MB` (256, 0 = off; cleanup commands still run over
the cap, `ARGO_UNLIMITED_STORAGE_SPACE_IDS` exempts spaces),
`ARGO_BWRAP_MAX_EXEC` (2), `ARGO_BWRAP_TMP_MB` (256),
`ARGO_BWRAP_PROFILES` (comma list of provision profiles to accept, default
`headless,scout`; anything else is rejected instead of silently downgraded).

## Security boundaries and known gaps

- Use a **scoped token for this shard only** — never the fleet supervisor
  token, DB credentials, or object-storage keys on an untrusted host. The
  sandbox environment is cleared, so the token does not leak into exec.
- Bot/space identity headers must match the registry entry. File paths are
  confined to the home with symlink components refused (read/write/list).
- `/etc` inside is a minimal synthetic set (passwd/group with an `argo`
  entry, hosts, ssl, alternatives, …), never the host `/etc` — no shadow,
  sudoers, or ssh host keys. `/usr`, `/lib`, `/bin` are the host's, read-only:
  scouts get exactly the host's installed tools (a minimal Debian may lack
  python3/node/git — install what Scout tasks need on the host), and host
  `/usr/local/bin` is visible.
- `/proc`: a fresh proc for the pid namespace is mounted when the host allows
  it (`ARGO_BWRAP_PROC=auto`, probed at startup). In LXC/masked-proc hosts
  that is usually denied and it falls back to a read-only bind of the host
  proc: host pids and cmdlines are visible to scout code (environ is not).
  `ARGO_BWRAP_PROC=none` hides proc entirely at the cost of tools that need
  `/proc/self`.
- Network is unshared by default: **no egress at all** (no curl/git/pip/npm,
  no DNS), unlike the Docker computers' restricted egress.
  `ARGO_BWRAP_NETWORK=host` is the opposite extreme — full host networking
  including localhost services (this supervisor, any local DB) — only behind
  egress firewalling, never for untrusted users. A restricted-egress mode
  (pasta/slirp4netns + firewall) is future work.
- Each exec is a fresh namespace: background/nohup processes die with the
  exec, there is no persistent container, PTY, or page browser. Exec output
  is capped (15 MiB), `/tmp` is size-capped tmpfs, and `prlimit` caps open
  files, single-file size, and core dumps. There is no per-scout memory/CPU
  cgroup (RLIMIT_NPROC is unusable here — it counts every process of the
  supervisor's host uid); the global exec concurrency cap is the main guard
  on a small host, so one scout can still OOM the box with a single process.
- The worker that drives this shard still needs DB/Graphile access; on an
  untrusted host that is the real blocker. Prefer a trusted worker on
  another host driving this supervisor over a tunnel in remote-home mode
  (see checkpoint contract), or a DB role scoped to this shard's rows with
  a 1–2 connection budget, before routing real users.

## Test

```sh
node smoke.mjs
```
