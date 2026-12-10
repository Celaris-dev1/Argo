# Bubblewrap Scout supervisor

Headless Scout-only supervisor for hosts without Docker nesting (LXC VPS).
Implements the Docker supervisor subset the worker needs for shell/file work:
`GET /health`, `POST /computers`, `GET|DELETE /computers/:id`,
`POST /computers/:id/exec` (NDJSON stream), `GET|POST /computers/:id/files`,
`POST /computers/:id/stop`. Screen/browser/terminal return 501 (headless).

Idle scouts are directories only — no process per scout — so 20+ idle scouts
fit a 1.5-core / 4 GB / 10 GB host; active exec is the CPU bottleneck.
Homes persist at `DATA_DIR/homes/<botId>` and are never deleted by this
service (DELETE only marks stopped), so checkpoint/export stays with the
worker's existing home-object-store path.

## Run

```sh
DATA_DIR=/srv/argo-scouts SUPERVISOR_PORT=7091 \
SANDBOX_SUPERVISOR_TOKEN=<scoped-token-for-this-shard-only> \
ARGO_BWRAP_NETWORK=none ARGO_MAX_HOME_MB=256 \
node server.mjs
```

Binds 127.0.0.1 only. Expose it to the worker through an authenticated
tunnel/reverse proxy; never publish the port directly.

## Security boundaries

- Use a **scoped token for this shard only** — never the fleet supervisor
  token, DB credentials, or object-storage keys on an untrusted host.
- Bot/space identity headers must match the registry entry.
- Network is unshared by default. `ARGO_BWRAP_NETWORK=host` exposes host
  localhost services to scout code; only use it behind egress firewalling.
- The worker that drives this shard still needs DB/Graphile access; on an
  untrusted host that is the real blocker. Prefer a trusted worker calling
  this supervisor over a tunnel, or a DB role scoped to this shard's rows
  with a 1–2 connection budget, before routing real users.
- Runtime-limited hosts (e.g. 3-day free VPS) must checkpoint homes to
  object storage before expiry or homes are lost with the host.

## Test

```sh
node smoke.mjs
```
