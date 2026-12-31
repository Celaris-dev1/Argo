import { setTimeout as delay } from "node:timers/promises";
import { parse } from "shell-quote";
import { BOXLITE_COMPUTER_CHECKPOINT, BoxliteSandboxProvider } from "./boxlite-sandbox.js";
import { encodeTarEntry, TarReader } from "./kubernetes-sandbox.js";
import { desktopCommandResponder, simpleCommand } from "./linux-desktop.test-support.js";

export const BOXLITE_WORKSPACE = "/home/boxlite/argo-home";
const MAX_BODY_BYTES = 32 * 1024 * 1024;

interface FakeBox {
  id: string;
  name: string;
  status: string;
  params: Record<string, unknown>;
  files: Map<string, { content: Uint8Array; executable: boolean }>;
  links: Map<string, string>;
}

interface CommandResult {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
}

/** BoxLite's HTTP API over boxes, files, and checkpoints in memory; commands are scripted, not run. */
export class FakeBoxlite {
  readonly boxes = new Map<string, FakeBox>();
  readonly checkpoints = new Map<string, string>();
  /** Every command the adapter started, once each however often the request was sent. */
  readonly commands: Array<{ id: string; argv: string[]; cwd: string }> = [];
  /** Commands still running, so a test can see a timeout or abort end them. */
  readonly running = new Set<string>();
  /** `METHOD /path` of every request, with ids left out. */
  readonly calls: string[] = [];
  /** What the next requests of a call do instead: a status to answer, or `lost` to drop the reply. */
  readonly failures = new Map<string, Array<{ status: number; retryAfter?: string } | "lost">>();
  private readonly results = new Map<string, CommandResult | "forever">();
  private readonly desktop = desktopCommandResponder();
  private created = 0;

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const [resource, id, ...action] = url.pathname.replace(/^\/v1\//, "").split("/");
    const call = `${init?.method} /${[resource, ...action].join("/")}`;
    this.calls.push(call);
    if (new Headers(init?.headers).get("authorization") !== "Bearer test-key") {
      return refuse(401, "Invalid credentials");
    }
    const failure = this.failures.get(call)?.shift();
    if (failure && failure !== "lost") {
      return refuse(
        failure.status,
        "scripted failure",
        failure.retryAfter ? { "retry-after": failure.retryAfter } : {},
      );
    }
    const response =
      resource === "checkpoints"
        ? this.checkpoint(init!, id)
        : await this.box(init!, call, id, url.searchParams);
    if (failure === "lost") throw new TypeError("fetch failed");
    return response;
  };

  /** The box with this id or name. */
  find(idOrName: string): FakeBox | undefined {
    return (
      this.boxes.get(idOrName) ?? [...this.boxes.values()].find((box) => box.name === idOrName)
    );
  }

  private checkpoint(init: RequestInit, name?: string): Response {
    if (init.method === "POST") {
      const body = JSON.parse(String(init.body)) as { source_box_id: string; name: string };
      if (this.find(body.source_box_id)?.status !== "stopped") {
        return refuse(409, "Checkpoint source must be idle and stopped");
      }
      this.checkpoints.set(body.name, "ready");
      return Response.json({ name: body.name, state: "creating" }, { status: 201 });
    }
    const state = this.checkpoints.get(name!);
    if (!state) return refuse(404, `Checkpoint ${name} not found`);
    if (init.method === "DELETE") this.checkpoints.delete(name!);
    return Response.json({ name, state });
  }

  private async box(
    init: RequestInit,
    call: string,
    idOrName: string | undefined,
    query: URLSearchParams,
  ): Promise<Response> {
    if (call === "POST /boxes") return this.create(JSON.parse(String(init.body)));
    const box = this.find(idOrName!);
    if (!box) return refuse(404, `Box with ID or name ${idOrName} not found`);
    const record = () => Response.json({ box_id: box.id, name: box.name, status: box.status });
    if (box.status === "deleting") {
      // The delete finishes while the request that found it is refused.
      this.boxes.delete(box.id);
      return refuse(409, "Box state change in progress");
    }
    switch (call) {
      case "GET /boxes": {
        const response = record();
        if (box.status === "stopping") box.status = "stopped";
        return response;
      }
      case "DELETE /boxes":
        box.status = "deleting";
        return new Response(null, { status: 204 });
      case "POST /boxes/start":
        box.status = "running";
        return record();
      case "POST /boxes/stop":
        box.status = "stopping";
        return record();
      case "POST /boxes/network/tunnel":
        return Response.json({
          uri: `https://${query.get("port")}-${box.id}.proxy.boxlite.test/`,
        });
      case "GET /boxes/files":
        return this.download(box, query.get("path")!);
      case "PUT /boxes/files": {
        const body = Buffer.from(init.body as Uint8Array);
        if (body.byteLength > MAX_BODY_BYTES) return refuse(413, "Payload too large");
        const reader = new TarReader(MAX_BODY_BYTES);
        for (const { path, content, executable } of reader.push(body)) {
          box.files.set(`${query.get("path")}/${path}`, {
            content: Uint8Array.from(content),
            executable: Boolean(executable),
          });
        }
        reader.finish();
        return new Response(null, { status: 204 });
      }
      case "POST /boxes/exec":
        // A command wakes a stopped box.
        box.status = "running";
        return this.exec(box, JSON.parse(String(init.body)), init.signal!);
    }
    return refuse(404, `No route ${call}`);
  }

  private create(params: Record<string, unknown>): Response {
    const checkpoint = params.checkpoint_id;
    if (checkpoint && this.checkpoints.get(String(checkpoint)) !== "ready") {
      return refuse(404, `Checkpoint ${checkpoint} not found`);
    }
    const id = `box${++this.created}`;
    const box: FakeBox = {
      id,
      name: String(params.name),
      status: "running",
      params,
      files: new Map(),
      links: new Map(),
    };
    this.boxes.set(id, box);
    return Response.json({ box_id: id, name: box.name, status: box.status }, { status: 201 });
  }

  private download(box: FakeBox, path: string): Response {
    const link = box.links.get(path);
    if (link) return new Response(symlinkArchive(link));
    const file = box.files.get(path);
    if (!file) return refuse(404, `${path} not found`);
    return new Response(
      Buffer.concat([
        ...encodeTarEntry(path.split("/").at(-1)!, file.content, file.executable),
        Buffer.alloc(1024),
      ]),
    );
  }

  /** `bash -c SCRIPT argo DIR` ends a command; `... DIR WAIT_MS CWD [ARGV...]` starts or awaits it. */
  private async exec(
    box: FakeBox,
    body: { args: string[]; env?: Record<string, string> },
    signal: AbortSignal,
  ): Promise<Response> {
    const [directory, waitMs, cwd, ...argv] = body.args.slice(3) as [string, ...string[]];
    const reply = (state: string, result: CommandResult = {}) =>
      Response.json({
        exit_code: 0,
        stdout: `${state}\n${result.stdout ?? ""}`,
        stderr: result.stderr ?? "",
      });
    if (waitMs === undefined) {
      this.running.delete(directory);
      return reply("stopped");
    }
    if (argv.length && !this.results.has(directory)) {
      this.commands.push({ id: box.id, argv, cwd: cwd! });
      const env = exported(body.env?.ARGO_COMMAND_ENV ?? "");
      const result = this.shell(box, argv, env);
      if (result === "forever") this.running.add(directory);
      this.results.set(directory, result);
    }
    const result = this.results.get(directory);
    if (!result) return reply("gone");
    if (result === "forever") {
      await delay(Number(waitMs), undefined, { signal });
      return reply("running");
    }
    return reply(`done ${result.exitCode ?? 0}`, result);
  }

  private shell(
    box: FakeBox,
    argv: string[],
    env: Record<string, string>,
  ): CommandResult | "forever" {
    const [program, ...args] = argv;
    if (program === "sleep") return "forever";
    if (program === "fail") return { exitCode: Number(args[0]), stderr: `${args[1]}\n` };
    if (program === "realpath") {
      const target = box.links.get(args.at(-1)!);
      return target ? { stdout: `${target}\0` } : { exitCode: 1 };
    }
    if (program === "find") return this.list(box, args[0]!);
    if (program === "rm") {
      for (const path of box.files.keys()) {
        if (path.startsWith(`${args.at(-1)}/`)) box.files.delete(path);
      }
      return {};
    }
    if (program === "bash" && args[0] === "-c") {
      const [, script, , ...parameters] = args as [string, string, ...string[]];
      const desktop = this.desktop(script);
      if (desktop) return desktop;
      if (script.includes("find . ")) return this.workspace(box);
      if (script.includes("$1/whole")) {
        const [parts, count, target, mode] = parameters as [string, string, string, string];
        const content = Buffer.concat(
          Array.from({ length: Number(count) }, (_, part) => {
            return box.files.get(`${parts}/${part}`)!.content;
          }),
        );
        box.files.set(target, { content, executable: mode === "700" });
      }
      if (script.includes("--files-from")) {
        const [bundle, ...paths] = parameters as [string, ...string[]];
        const content = Buffer.concat([
          ...paths.flatMap((path) => {
            const file = box.files.get(`${BOXLITE_WORKSPACE}/${path}`);
            return file ? [...encodeTarEntry(path, file.content, file.executable)] : [];
          }),
          Buffer.alloc(1024),
        ]);
        box.files.set(bundle, { content, executable: false });
      }
      // The other scripts are setup the fake has no state for.
      return {};
    }
    return simpleCommand(argv, env);
  }

  private list(box: FakeBox, directory: string): CommandResult {
    const entries = new Map<string, string>();
    for (const [path, file] of box.files) {
      if (!path.startsWith(directory)) continue;
      const [name, ...rest] = path.slice(directory.length).split("/") as [string, ...string[]];
      entries.set(
        name,
        rest.length
          ? `${name}\x00755\x004096\0d\0`
          : `${name}\0${file.executable ? "700" : "600"}\0${file.content.byteLength}\0f\0`,
      );
    }
    if (!entries.size) return { exitCode: 1, stderr: `find: ${directory}: No such file\n` };
    return { stdout: [...entries.values()].join("") };
  }

  private workspace(box: FakeBox): CommandResult {
    let stdout = "";
    for (const [path, file] of [...box.files].sort(([a], [b]) => a.localeCompare(b))) {
      if (!path.startsWith(`${BOXLITE_WORKSPACE}/`)) continue;
      const mode = file.executable ? "700" : "600";
      stdout += `${path.slice(BOXLITE_WORKSPACE.length + 1)}\0${mode}\0${file.content.byteLength}\0`;
    }
    return { stdout };
  }
}

function refuse(status: number, message: string, headers: Record<string, string> = {}): Response {
  return Response.json({ message }, { status, headers });
}

/** A download of a symbolic link holds the link itself. */
function symlinkArchive(target: string): Uint8Array<ArrayBuffer> {
  const [header] = encodeTarEntry("link", new Uint8Array(), false);
  const block = Buffer.from(header!.subarray(0, 512));
  block.write("2", 156);
  block.write(target, 157);
  block.fill(" ", 148, 156);
  const checksum = block.reduce((total, byte) => total + byte, 0);
  block.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
  return Uint8Array.from(Buffer.concat([block, Buffer.alloc(1024)]));
}

function exported(script: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const token of parse(script)) {
    if (typeof token !== "string" || token === "export") continue;
    const [name, ...value] = token.split("=");
    env[name!] = value.join("=");
  }
  return env;
}

/** The real BoxLite adapter over an in-memory BoxLite, with its desktop checkpoint already saved. */
export function fakeBoxliteProvider(boxlite = new FakeBoxlite()): BoxliteSandboxProvider {
  if (!boxlite.checkpoints.size) boxlite.checkpoints.set(BOXLITE_COMPUTER_CHECKPOINT, "ready");
  return new BoxliteSandboxProvider({ apiKey: "test-key" }, boxlite.fetch);
}
