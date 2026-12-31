import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  AdapterContext,
  CommandRequest,
  ComputerActionRequest,
  ComputerFileEntry,
  ComputerInput,
  ComputerRef,
  ControlLeaseRef,
  PortableFile,
  ProcessEvent,
  SandboxProvider,
  ScreenRequest,
  TerminalRequest,
  WorkspaceExportLimits,
} from "@argo/adapter-kit";
import {
  SandboxRateLimitError,
  SandboxUnavailableError,
  WorkspaceTooLargeError,
} from "@argo/adapter-kit";
import { boundedSandboxCommandTimeoutMs } from "@argo/core";
import { getLogger } from "@argo/logging";
import { z } from "zod";
import { normalizeWorkspacePath, shellQuote, workspacePath } from "./computer-support.js";
import { encodeTarEntry, TarReader } from "./kubernetes-sandbox.js";
import {
  INSTALL_LINUX_BROWSER,
  LinuxDesktop,
  onBotScreen,
  PREPARE_LINUX_DESKTOP,
  VERIFY_LINUX_DESKTOP,
} from "./linux-desktop.js";
import { sandboxCommandArgv } from "./sandbox-command-environment.js";
import { shellExportScript } from "./sandbox-shell-environment.js";
import {
  shouldSkipPortableWorkspaceFile,
  workspaceSaveFindExpression,
} from "./workspace-save-policy.js";

const API_URL = "https://api.boxlite.ai/v1";
const DISPLAY_START = 20;
const HOME = "/home/boxlite";
const WORKSPACE = `${HOME}/argo-home`;
const BROWSER_PROFILES = `${WORKSPACE}/.browser-profiles`;
/** Outside the workspace so checkpoints and exports never carry command output. */
const COMMANDS = `${HOME}/.argo-commands`;
const UPLOADS = `${HOME}/.argo-uploads`;
/** The desktop gateway serves every screen and terminal on this port, each behind its own token. */
const SCREEN_PORT = 6100;
/** The largest computer every BoxLite plan can create. */
const COMPUTER_SPEC = { image: "base", cpus: 1, memory_mib: 2048, disk_size_gb: 10 };
const READY_TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 60_000;
const TRANSFER_TIMEOUT_MS = 5 * 60_000;
const DESKTOP_COMMAND_TIMEOUT_MS = 120_000;
const PREPARE_TIMEOUT_MS = 10 * 60_000;
const LIST_TIMEOUT_MS = 120_000;
/** How long one request waits for a command before asking again. */
const COMMAND_WAIT_MS = 20_000;
/** BoxLite returns at most 10 MiB per stream; the rest leaves room for the status line. */
const MAX_REPLY_BYTES = 10 * 1024 * 1024;
const MAX_OUTPUT_BYTES = MAX_REPLY_BYTES - 1024;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
/** One saved file; anything over a transfer batch is read alone, so only one is in memory. */
const MAX_SAVED_FILE_BYTES = 256 * 1024 * 1024;
/** BoxLite refuses request bodies over 32 MiB. */
const UPLOAD_BYTES = 16 * 1024 * 1024;
const UPLOAD_FILES = 500;
/** Bounds the command line that names a bundle's files. */
const BUNDLE_PATH_BYTES = 256 * 1024;
/** Bounds a base checkpoint build: a fresh box, the desktop install, and the save. */
const CHECKPOINT_BUILD_TIMEOUT_MS = 30 * 60_000;
/** How long a process waits before building again after a failed build. */
const CHECKPOINT_RETRY_MS = 15 * 60_000;
/** How long a process waits before looking again while another process saves the checkpoint. */
const CHECKPOINT_LOOKUP_RETRY_MS = 60_000;

const BoxReply = z.object({ box_id: z.string().min(1), status: z.string() });
const CheckpointReply = z.object({ state: z.string() });
const TunnelReply = z.object({ uri: z.string() });
const ExecReply = z.object({
  exit_code: z.number(),
  stdout: z.string(),
  stderr: z.string(),
});

interface BoxliteCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
}

interface BoxliteRequest {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  json?: unknown;
  body?: Uint8Array;
  signal: AbortSignal;
  timeoutMs?: number;
  /** Safe to send again when BoxLite may or may not have received it. */
  repeatable?: boolean;
}

class BoxliteApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "BoxliteApiError";
  }
}

export class BoxliteSandboxProvider implements SandboxProvider {
  billsWhileRunning(): boolean {
    return true;
  }

  private readonly desktops = new LinuxDesktop({
    environment: async () => ({
      homeDir: HOME,
      workspaceDir: WORKSPACE,
      browserProfilesDir: BROWSER_PROFILES,
      displayStart: DISPLAY_START,
      portStart: SCREEN_PORT,
      // BoxLite's proxy reaches the box through its network interface.
      bindHost: "0.0.0.0",
    }),
    run: async (computer, command, context) => {
      const result = await this.run(this.id(computer), ["bash", "-c", command], {
        timeoutMs: DESKTOP_COMMAND_TIMEOUT_MS,
        signal: context.signal,
      });
      return {
        code: result.timedOut ? 124 : result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    },
    screenUrl: async (computer, port, context) => {
      if (port !== SCREEN_PORT) throw new Error("BoxLite computer has no tunnel for that port");
      return `${await this.screenOrigin(this.id(computer), context.signal)}/vnc.html`;
    },
  });
  private readonly prepared = new Set<string>();
  private readonly preparations = new Map<string, Promise<void>>();
  private readonly screens = new Map<string, string>();
  private baseCheckpoint?: "ready";
  private baseCheckpointBuild?: Promise<void>;
  private baseCheckpointRetryAt = 0;

  constructor(
    private readonly config: { apiKey: string },
    private readonly request: typeof fetch = fetch,
  ) {}

  describe() {
    return {
      id: "boxlite",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        graphical: true,
        pty: false,
        snapshots: true,
        takeover: true,
        persistentHome: true,
        multiScreen: true,
      },
    };
  }

  async provision(
    request: {
      botId: string;
      homePath: string;
      providerRef?: string;
      providerKind?: ComputerRef["kind"];
    },
    context: AdapterContext,
  ): Promise<ComputerRef> {
    context.signal.throwIfAborted();
    if (request.providerRef && request.providerKind === "boxlite") {
      try {
        const started = await this.ensureRunning(request.providerRef, context.signal);
        return { ...this.ref(request.providerRef, request.botId, false), started };
      } catch (error) {
        if (!isBoxGone(error)) throw error;
        this.forget(request.providerRef);
      }
    }
    const checkpoint = await this.computerCheckpoint(context.signal);
    const id = await this.create(
      `argo-${randomUUID().replaceAll("-", "").slice(0, 20)}`,
      checkpoint,
      context.signal,
    );
    return this.ref(id, request.botId, true);
  }

  /**
   * Builds the checkpoint new computers start from, unless it is already ready: a fresh box with
   * the desktop tools installed and checked. The build box is deleted afterwards.
   */
  async buildComputerCheckpoint(
    signal: AbortSignal = AbortSignal.timeout(CHECKPOINT_BUILD_TIMEOUT_MS),
  ): Promise<{ name: string; built: boolean }> {
    const name = BOXLITE_COMPUTER_CHECKPOINT;
    // A save already in progress, from another process or an earlier run, may finish it.
    const existing = await this.settledCheckpoint(name, signal);
    if (existing === "ready") return { name, built: false };
    if (existing) await this.call(`/checkpoints/${name}`, { method: "DELETE", signal });
    const id = await this.create(
      `argo-checkpoint-${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      undefined,
      signal,
    );
    try {
      for (const command of BOXLITE_COMPUTER_SETUP) {
        const result = await this.run(id, ["bash", "-c", command], {
          cwd: HOME,
          timeoutMs: PREPARE_TIMEOUT_MS,
          signal,
        });
        if (result.exitCode !== 0) {
          throw new Error("could not prepare the BoxLite computer checkpoint", {
            cause: new Error(commandFailure(result)),
          });
        }
      }
      await this.shutDown(id, signal);
      await this.call("/checkpoints", {
        method: "POST",
        json: { source_box_id: id, name },
        signal,
      });
      if ((await this.settledCheckpoint(name, signal)) !== "ready") {
        throw new Error(`BoxLite could not save checkpoint ${name}`);
      }
      return { name, built: true };
    } finally {
      await this.remove(id).catch(() => undefined);
    }
  }

  async isRunning(computer: ComputerRef): Promise<boolean> {
    return (await this.status(computer)) === "running";
  }

  async isStopped(computer: ComputerRef): Promise<boolean> {
    return (await this.status(computer)) === "stopped";
  }

  async prepare(computer: ComputerRef, context: AdapterContext): Promise<void> {
    const id = this.id(computer);
    if (this.prepared.has(id)) return;
    const pending = this.preparations.get(id);
    if (pending) return pending;
    let preparation!: Promise<void>;
    preparation = (async () => {
      await this.ensureRunning(id, context.signal);
      // A computer from the checkpoint already has the tools; this only checks for them.
      const result = await this.run(
        id,
        ["bash", "-c", [CONFIGURE_WORKSPACE, PREPARE_BOXLITE_DESKTOP].join("\n")],
        { cwd: HOME, timeoutMs: PREPARE_TIMEOUT_MS, signal: context.signal },
      );
      if (result.exitCode !== 0) {
        throw new Error("could not prepare BoxLite computer", {
          cause: new Error(commandFailure(result)),
        });
      }
      if (this.preparations.get(id) !== preparation) {
        throw new Error("BoxLite computer preparation was invalidated during teardown");
      }
      this.prepared.add(id);
    })().finally(() => {
      if (this.preparations.get(id) === preparation) this.preparations.delete(id);
    });
    this.preparations.set(id, preparation);
    return preparation;
  }

  async *execute(
    computer: ComputerRef,
    requested: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    const request = onBotScreen(requested, context, DISPLAY_START);
    if (context.signal.aborted) {
      yield { type: "stderr", data: "command aborted\n" };
      yield { type: "exit", code: 130 };
      return;
    }
    const timeoutMs = boundedSandboxCommandTimeoutMs(request.timeoutMs);
    const result = await this.run(
      this.id(computer),
      sandboxCommandArgv({ ...request, argv: request.argv.length ? request.argv : ["true"] }),
      {
        cwd: boxliteCwd(request.cwd),
        env: request.env,
        timeoutMs,
        signal: context.signal,
      },
    );
    if (result.aborted) {
      yield { type: "stderr", data: "command aborted\n" };
      yield { type: "exit", code: 130 };
      return;
    }
    if (result.stdout) yield { type: "stdout", data: result.stdout };
    if (result.timedOut) {
      yield { type: "stderr", data: `command timed out after ${timeoutMs} ms\n` };
      yield { type: "exit", code: 124 };
      return;
    }
    if (result.stderr) yield { type: "stderr", data: result.stderr };
    yield { type: "exit", code: result.exitCode };
  }

  async connectScreen(computer: ComputerRef, request: ScreenRequest, context: AdapterContext) {
    return this.desktops.connectScreen(computer, request, context);
  }

  async connectTerminal(computer: ComputerRef, request: TerminalRequest, context: AdapterContext) {
    return this.desktops.connectTerminal(computer, request, context);
  }

  async setScreenControl(
    computer: ComputerRef,
    interactive: boolean,
    context: AdapterContext,
    controlToken?: string,
  ) {
    return this.desktops.setScreenControl(computer, interactive, context, controlToken);
  }

  async sendInput(
    computer: ComputerRef,
    input: ComputerInput,
    _lease: ControlLeaseRef,
    context: AdapterContext,
  ) {
    return this.desktops.sendInput(computer, input, context);
  }

  async observe(computer: ComputerRef, context: AdapterContext) {
    return this.desktops.observe(computer, context);
  }

  async act(computer: ComputerRef, request: ComputerActionRequest, context: AdapterContext) {
    return this.desktops.act(computer, request, context);
  }

  async releaseScreen(computer: ComputerRef, context: AdapterContext) {
    return this.desktops.releaseScreen(computer, context);
  }

  async listFiles(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    const relative = normalizeWorkspacePath(directory);
    const result = await this.run(
      this.id(computer),
      [
        "find",
        // The slash follows a directory that is a symbolic link.
        `${workspacePath(WORKSPACE, relative)}/`,
        "-mindepth",
        "1",
        "-maxdepth",
        "1",
        "-printf",
        "%P\\0%m\\0%s\\0%y\\0",
      ],
      { timeoutMs: LIST_TIMEOUT_MS, signal: context.signal },
    );
    if (result.exitCode !== 0) {
      throw new Error(`could not list computer files (${commandFailure(result)})`);
    }
    const fields = result.stdout.split("\0");
    const entries: ComputerFileEntry[] = [];
    for (let index = 0; index + 3 < fields.length; index += 4) {
      const [name, mode, size, type] = fields.slice(index, index + 4) as [
        string,
        string,
        string,
        string,
      ];
      if (type !== "d" && type !== "f") continue;
      entries.push({
        path: normalizeWorkspacePath(path.posix.join(relative, name)),
        kind: type === "d" ? "dir" : "file",
        size: type === "d" ? 0 : Number(size),
        ...(type === "f" && isExecutable(mode) ? { executable: true } : {}),
      });
    }
    return entries.sort((a, b) => a.path.localeCompare(b.path));
  }

  async readFile(
    computer: ComputerRef,
    filePath: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ): Promise<Uint8Array> {
    const id = this.id(computer);
    const maxBytes = options?.maxBytes ?? MAX_FILE_BYTES;
    const target = workspacePath(WORKSPACE, filePath);
    const content = await this.download(id, target, maxBytes, context.signal);
    if (content) return content;
    // Downloads return a symbolic link as itself, so read the file it points at.
    const resolved = await this.run(id, ["realpath", "-ez", "--", target], {
      cwd: HOME,
      timeoutMs: LIST_TIMEOUT_MS,
      signal: context.signal,
    });
    const real = resolved.exitCode === 0 ? resolved.stdout.replace(/\0$/, "") : target;
    const linked =
      real === target ? undefined : await this.download(id, real, maxBytes, context.signal);
    if (!linked) throw new Error("computer file not found");
    return linked;
  }

  async writeFile(computer: ComputerRef, file: PortableFile, context: AdapterContext) {
    await this.upload(this.id(computer), [file], context.signal);
  }

  async *exportWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
    limits?: WorkspaceExportLimits,
  ): AsyncIterable<PortableFile> {
    const id = this.id(computer);
    await this.desktops.stopBrowsers(computer, context);
    const listing = await this.run(id, ["bash", "-c", LIST_WORKSPACE], {
      timeoutMs: LIST_TIMEOUT_MS,
      signal: context.signal,
    });
    if (listing.exitCode !== 0) {
      throw new Error(`could not list BoxLite workspace (${commandFailure(listing)})`);
    }
    const files = parseWorkspaceListing(listing.stdout).filter(
      (file) => !shouldSkipPortableWorkspaceFile(file.path),
    );
    if (limits && files.length > limits.maxFiles) throw new WorkspaceTooLargeError("files");
    const bytes = files.reduce((total, file) => total + file.size, 0);
    if (
      files.some((file) => file.size > MAX_SAVED_FILE_BYTES) ||
      (limits && bytes > limits.maxBytes)
    ) {
      throw new WorkspaceTooLargeError("bytes");
    }
    let batch: typeof files = [];
    let batchBytes = 0;
    let pathBytes = 0;
    for (const file of files) {
      const length = Buffer.byteLength(file.path) + 1;
      if (
        batch.length &&
        (batch.length >= UPLOAD_FILES ||
          batchBytes + file.size > UPLOAD_BYTES ||
          pathBytes + length > BUNDLE_PATH_BYTES)
      ) {
        yield* await this.downloadBundle(id, batch, context.signal);
        batch = [];
        batchBytes = 0;
        pathBytes = 0;
      }
      batch.push(file);
      batchBytes += file.size;
      pathBytes += length;
    }
    if (batch.length) yield* await this.downloadBundle(id, batch, context.signal);
  }

  /** Reads workspace files in one request. Files removed since the listing are left out. */
  private async downloadBundle(
    id: string,
    files: { path: string; executable: boolean }[],
    signal: AbortSignal,
  ): Promise<PortableFile[]> {
    if (files.length === 1) {
      const { path, executable } = files[0]!;
      const target = workspacePath(WORKSPACE, path);
      const content = await this.download(id, target, MAX_SAVED_FILE_BYTES, signal);
      return content ? [{ path, executable, content }] : [];
    }
    const directory = `${UPLOADS}/${randomUUID()}`;
    const bundle = `${directory}/bundle.tar`;
    try {
      const packed = await this.run(
        id,
        ["bash", "-c", PACK_BUNDLE, "argo", bundle, ...files.map(({ path }) => path)],
        { timeoutMs: LIST_TIMEOUT_MS, signal },
      );
      if (packed.exitCode !== 0) {
        throw new Error(`could not read computer files (${commandFailure(packed)})`);
      }
      const content = await this.download(id, bundle, MAX_SAVED_FILE_BYTES, signal);
      if (!content) throw new Error("could not read computer files (no bundle)");
      const reader = new TarReader(MAX_SAVED_FILE_BYTES);
      const read = reader.push(Buffer.from(content.buffer, content.byteOffset, content.byteLength));
      reader.finish();
      return read;
    } finally {
      await this.removeTransfer(id, directory);
    }
  }

  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ) {
    const id = this.id(computer);
    await this.desktops.stopBrowsers(computer, context);
    let batch: PortableFile[] = [];
    let batchBytes = 0;
    for await (const file of files) {
      if (shouldSkipPortableWorkspaceFile(file.path)) continue;
      if (
        batch.length >= UPLOAD_FILES ||
        (batch.length && batchBytes + file.content.byteLength > UPLOAD_BYTES)
      ) {
        await this.upload(id, batch, context.signal);
        batch = [];
        batchBytes = 0;
      }
      batch.push(file);
      batchBytes += file.content.byteLength;
    }
    if (batch.length) await this.upload(id, batch, context.signal);
  }

  async snapshot(computer: ComputerRef, context: AdapterContext) {
    const observation = await this.observe(computer, context);
    return { id: observation.frameId, createdAt: observation.capturedAt };
  }

  /** Shuts the box down and keeps its disk; running programs end. */
  async stop(computer: ComputerRef) {
    const id = this.id(computer);
    if ((await this.status(computer)) !== "running") return;
    try {
      await this.shutDown(id, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    } catch (error) {
      if (!isBoxGone(error)) throw error;
    }
  }

  async destroy(computer: ComputerRef, _context: AdapterContext) {
    const id = this.id(computer);
    this.forget(id);
    await this.remove(id);
  }

  private async create(
    name: string,
    checkpoint: string | undefined,
    signal: AbortSignal,
  ): Promise<string> {
    try {
      const box = BoxReply.parse(
        await this.call("/boxes", {
          method: "POST",
          // A box from a checkpoint keeps the settings of the box it was saved from.
          json: checkpoint
            ? { name, checkpoint_id: checkpoint }
            : {
                ...COMPUTER_SPEC,
                name,
                // Argo's idle sleep stops the computer; BoxLite's own counts only requests and
                // would end a program working on its own.
                auto_stop: 0,
                auto_delete: 0,
                // An open screen tab must not wake a sleeping computer.
                auto_resume: false,
                network: {
                  outbound: { mode: "enabled", allow_net: [] },
                  // Only ports given a tunnel are reachable.
                  inbound: { mode: "enabled" },
                },
              },
          timeoutMs: READY_TIMEOUT_MS,
          signal,
        }),
      );
      signal.throwIfAborted();
      return box.box_id;
    } catch (error) {
      // A lost reply can hide a box created under this name.
      await this.remove(name).catch(() => undefined);
      throw error;
    }
  }

  /** Stops the box and waits until it has: BoxLite answers while it is still shutting down. */
  private async shutDown(id: string, signal: AbortSignal) {
    await this.call(`/boxes/${id}/stop`, { method: "POST", json: {}, signal }).catch(
      (error: unknown) => {
        throw goneError(error, id);
      },
    );
    while ((await this.boxStatus(id, signal)) !== "stopped") {
      await delay(250, undefined, { signal });
    }
  }

  /** Brings the box up, starting it as needed, and says whether it was stopped. */
  private async ensureRunning(id: string, signal: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    let started = false;
    while (true) {
      const status = await this.boxStatus(id, signal);
      if (status === "running") return started;
      if (status === "failed") throw boxGone(id);
      if (status === "stopped" || status === "configured") {
        started = true;
        try {
          await this.call(`/boxes/${id}/start`, {
            method: "POST",
            timeoutMs: READY_TIMEOUT_MS,
            signal,
          });
        } catch (error) {
          // Another process may be starting it already.
          if (!(error instanceof BoxliteApiError && error.status === 409))
            throw goneError(error, id);
        }
      }
      if (Date.now() > deadline) throw new SandboxUnavailableError();
      await delay(started ? 250 : 1_000, undefined, { signal });
    }
  }

  /**
   * Runs a command until it exits, times out, or is aborted. The box keeps the command and its
   * output, and each request waits a bounded time for the end, so a long command survives a lost
   * connection and BoxLite's five-minute request limit.
   */
  private async run(
    id: string,
    argv: string[],
    options: {
      cwd?: string;
      env?: Record<string, string>;
      timeoutMs: number;
      signal: AbortSignal;
    },
  ): Promise<BoxliteCommandResult> {
    options.signal.throwIfAborted();
    const directory = `${COMMANDS}/${randomUUID()}`;
    const deadline = Date.now() + options.timeoutMs;
    const environment = shellExportScript(options.env ?? {});
    let command = argv;
    while (true) {
      const waitMs = Math.max(0, Math.min(COMMAND_WAIT_MS, deadline - Date.now()));
      let reply: { state: string; stdout: string; stderr: string };
      try {
        reply = await this.script(
          id,
          RUN_COMMAND,
          [directory, String(waitMs), options.cwd ?? WORKSPACE, ...command],
          {
            // A command line shows in the box's process list; values travel in one variable.
            ...(command.length && environment ? { env: { ARGO_COMMAND_ENV: environment } } : {}),
            waitMs,
            signal: options.signal,
          },
        );
      } catch (error) {
        if (options.signal.aborted) return this.stopCommand(id, directory, "abort");
        throw error;
      }
      if (reply.state === "overflow") {
        throw new Error(`BoxLite command output exceeds ${MAX_OUTPUT_BYTES} bytes`);
      }
      const finished = reply.state.match(/^done (\d+)$/);
      if (finished) {
        return {
          stdout: reply.stdout,
          stderr: reply.stderr,
          exitCode: Number(finished[1]),
          timedOut: false,
          aborted: false,
        };
      }
      if (reply.state !== "running") throw new Error("the computer stopped during a command");
      if (Date.now() >= deadline) return this.stopCommand(id, directory, "timeout");
      // The box is only asked about this command from here on, never told to start it.
      command = [];
      // A request would start a box that was stopped meanwhile.
      if ((await this.boxStatus(id, options.signal)) !== "running") {
        throw new Error("the computer stopped during a command");
      }
    }
  }

  /** Ends the command's whole process group and returns what it had printed. */
  private async stopCommand(
    id: string,
    directory: string,
    reason: "timeout" | "abort",
  ): Promise<BoxliteCommandResult> {
    const output = await this.script(id, STOP_COMMAND, [directory], {
      waitMs: 0,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch(() => ({ stdout: "", stderr: "" }));
    const aborted = reason === "abort";
    return {
      stdout: output.stdout,
      stderr: output.stderr,
      exitCode: aborted ? 130 : 124,
      timedOut: !aborted,
      aborted,
    };
  }

  /** Runs one of the command scripts, whose first output line is the command's state. */
  private async script(
    id: string,
    script: string,
    args: string[],
    options: { env?: Record<string, string>; waitMs: number; signal: AbortSignal },
  ) {
    const reply = ExecReply.parse(
      await this.call(`/boxes/${id}/exec`, {
        method: "POST",
        json: {
          command: "bash",
          args: ["-c", script, "argo", ...args],
          ...(options.env ? { env: options.env } : {}),
          sync: true,
          timeout_seconds: options.waitMs / 1_000 + 30,
          max_output_bytes: MAX_REPLY_BYTES,
        },
        timeoutMs: options.waitMs + REQUEST_TIMEOUT_MS,
        // The scripts start a command once however often they are sent.
        repeatable: true,
        signal: options.signal,
      }).catch((error: unknown) => {
        throw goneError(error, id);
      }),
    );
    const end = reply.stdout.indexOf("\n");
    if (reply.exit_code !== 0 || end < 0) {
      throw new Error("could not run a command on the BoxLite computer", {
        cause: new Error(reply.stderr.trim().slice(0, 300)),
      });
    }
    return {
      state: reply.stdout.slice(0, end),
      stdout: reply.stdout.slice(end + 1),
      stderr: reply.stderr,
    };
  }

  /** A regular file's content, or undefined when the path is missing or is not a regular file. */
  private async download(
    id: string,
    target: string,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<Uint8Array | undefined> {
    const response = await this.send(`/boxes/${id}/files?path=${encodeURIComponent(target)}`, {
      timeoutMs: TRANSFER_TIMEOUT_MS,
      repeatable: true,
      signal,
    }).catch(async (error: unknown) => {
      if (!isNotFound(error)) throw error;
      // The file or the whole box can be missing; this throws for the box.
      await this.boxStatus(id, signal);
      return undefined;
    });
    if (!response) return undefined;
    const reader = new TarReader(maxBytes);
    // The archive adds headers and padding around the one file.
    const limit = maxBytes + 64 * 1024;
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > limit) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`computer file exceeds ${maxBytes} bytes`);
      }
      parts.push(chunk);
    }
    const [file] = reader.push(Buffer.concat(parts));
    reader.finish();
    return file?.content;
  }

  /** Writes workspace files; one larger than a request may carry goes up in parts. */
  private async upload(id: string, files: PortableFile[], signal: AbortSignal) {
    const small = files.filter((file) => file.content.byteLength <= UPLOAD_BYTES);
    if (small.length) {
      await this.extract(
        id,
        WORKSPACE,
        small.map((file) => ({ ...file, path: normalizeWorkspacePath(file.path) })),
        signal,
      );
    }
    for (const file of files) {
      if (file.content.byteLength <= UPLOAD_BYTES) continue;
      const upload = randomUUID();
      const count = Math.ceil(file.content.byteLength / UPLOAD_BYTES);
      try {
        for (let part = 0; part < count; part++) {
          const content = file.content.subarray(part * UPLOAD_BYTES, (part + 1) * UPLOAD_BYTES);
          await this.extract(id, UPLOADS, [{ path: `${upload}/${part}`, content }], signal);
        }
        const joined = await this.run(
          id,
          [
            "bash",
            "-c",
            JOIN_UPLOAD,
            "argo",
            `${UPLOADS}/${upload}`,
            String(count),
            workspacePath(WORKSPACE, file.path),
            file.executable ? "700" : "600",
          ],
          { cwd: HOME, timeoutMs: LIST_TIMEOUT_MS, signal },
        );
        if (joined.exitCode !== 0) {
          throw new Error(`could not write computer file (${commandFailure(joined)})`);
        }
      } finally {
        await this.removeTransfer(id, `${UPLOADS}/${upload}`);
      }
    }
  }

  /** Clears a transfer's working files, even after the transfer was aborted. */
  private async removeTransfer(id: string, directory: string) {
    await this.run(id, ["rm", "-rf", "--", directory], {
      cwd: HOME,
      timeoutMs: LIST_TIMEOUT_MS,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch(() => undefined);
  }

  private async extract(id: string, directory: string, files: PortableFile[], signal: AbortSignal) {
    const archive = [
      ...files.flatMap((file) => [...encodeTarEntry(file.path, file.content, file.executable)]),
      Buffer.alloc(1024),
    ];
    await this.call(`/boxes/${id}/files?path=${encodeURIComponent(directory)}`, {
      method: "PUT",
      body: Buffer.concat(archive),
      timeoutMs: TRANSFER_TIMEOUT_MS,
      repeatable: true,
      signal,
    }).catch((error: unknown) => {
      throw goneError(error, id);
    });
  }

  /** The public address of the desktop gateway. Every screen and terminal adds its own token. */
  private async screenOrigin(id: string, signal: AbortSignal): Promise<string> {
    const cached = this.screens.get(id);
    if (cached) return cached;
    const { uri } = TunnelReply.parse(
      await this.call(`/boxes/${id}/network/tunnel?port=${SCREEN_PORT}`, {
        method: "POST",
        json: {},
        repeatable: true,
        signal,
      }).catch((error: unknown) => {
        throw goneError(error, id);
      }),
    );
    const origin = uri.replace(/\/$/, "");
    if (!/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(origin)) {
      throw new Error("Invalid BoxLite screen address");
    }
    this.screens.set(id, origin);
    return origin;
  }

  /** The checkpoint new computers start from once it is ready; until then they install the tools. */
  private async computerCheckpoint(signal: AbortSignal): Promise<string | undefined> {
    if (this.baseCheckpoint === "ready") return BOXLITE_COMPUTER_CHECKPOINT;
    if (this.baseCheckpointBuild || Date.now() < this.baseCheckpointRetryAt) return undefined;
    let state: string | undefined;
    try {
      state = await this.checkpointState(BOXLITE_COMPUTER_CHECKPOINT, signal);
    } catch (error) {
      // A cancelled boot says nothing about the checkpoint.
      if (signal.aborted) throw error;
      this.baseCheckpointRetryAt = Date.now() + CHECKPOINT_LOOKUP_RETRY_MS;
      return undefined;
    }
    if (state === "ready") {
      this.baseCheckpoint = "ready";
      return BOXLITE_COMPUTER_CHECKPOINT;
    }
    if (state === "creating") {
      // Another process is saving it.
      this.baseCheckpointRetryAt = Date.now() + CHECKPOINT_LOOKUP_RETRY_MS;
      return undefined;
    }
    this.buildCheckpointInBackground();
    return undefined;
  }

  private buildCheckpointInBackground(): void {
    const started = performance.now();
    const event = { provider: "boxlite", name: BOXLITE_COMPUTER_CHECKPOINT };
    getLogger().warn("sandbox.base_image", { ...event, outcome: "missing" });
    this.baseCheckpointBuild = this.buildComputerCheckpoint()
      .then(
        () => {
          this.baseCheckpoint = "ready";
          getLogger().info("sandbox.base_image", {
            ...event,
            outcome: "built",
            durationMs: Math.round(performance.now() - started),
          });
        },
        (error: unknown) => {
          this.baseCheckpointRetryAt = Date.now() + CHECKPOINT_RETRY_MS;
          getLogger().warn("sandbox.base_image", { ...event, outcome: "build_failed", error });
        },
      )
      .finally(() => {
        this.baseCheckpointBuild = undefined;
      });
  }

  /** The checkpoint's state once any save in progress has finished, or undefined when absent. */
  private async settledCheckpoint(name: string, signal: AbortSignal) {
    while (true) {
      const state = await this.checkpointState(name, signal);
      if (state !== "creating") return state;
      await delay(2_000, undefined, { signal });
    }
  }

  private async checkpointState(name: string, signal: AbortSignal): Promise<string | undefined> {
    try {
      return CheckpointReply.parse(
        await this.call(`/checkpoints/${name}`, { repeatable: true, signal }),
      ).state;
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  private async boxStatus(id: string, signal: AbortSignal): Promise<string> {
    try {
      return BoxReply.parse(await this.call(`/boxes/${id}`, { repeatable: true, signal })).status;
    } catch (error) {
      throw goneError(error, id);
    }
  }

  private async status(computer: ComputerRef): Promise<string | undefined> {
    try {
      return await this.boxStatus(this.id(computer), AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    } catch (error) {
      if (isBoxGone(error)) return undefined;
      throw error;
    }
  }

  private async remove(idOrName: string) {
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    while (true) {
      try {
        await this.call(`/boxes/${idOrName}?force=true`, {
          method: "DELETE",
          repeatable: true,
          signal,
        });
        return;
      } catch (error) {
        if (isNotFound(error)) return;
        // The box is still starting, stopping, or being deleted by an earlier request.
        if (!(error instanceof BoxliteApiError && error.status === 409)) throw error;
      }
      await delay(250, undefined, { signal });
    }
  }

  private async call(pathname: string, options: BoxliteRequest): Promise<unknown> {
    const text = await (await this.send(pathname, options)).text();
    return text ? JSON.parse(text) : undefined;
  }

  private async send(pathname: string, options: BoxliteRequest): Promise<Response> {
    const body = options.json === undefined ? options.body : JSON.stringify(options.json);
    for (let attempt = 1; ; attempt++) {
      options.signal.throwIfAborted();
      let failure: unknown;
      try {
        const response = await this.request(`${API_URL}${pathname}`, {
          method: options.method ?? "GET",
          headers: {
            authorization: `Bearer ${this.config.apiKey}`,
            ...(body === undefined
              ? {}
              : { "content-type": options.body ? "application/x-tar" : "application/json" }),
          },
          ...(body === undefined ? {} : { body: body as BodyInit }),
          redirect: "error",
          signal: AbortSignal.any([
            options.signal,
            AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
          ]),
        });
        if (response.ok) return response;
        failure = await responseError(response);
      } catch (error) {
        failure = error;
      }
      options.signal.throwIfAborted();
      const refused = failure instanceof SandboxRateLimitError || isClientError(failure);
      if (refused || !options.repeatable || attempt === 3) throw failure;
      await delay(500 * attempt, undefined, { signal: options.signal });
    }
  }

  private ref(id: string, botId: string, fresh: boolean): ComputerRef {
    return { id, botId, kind: "boxlite", providerRef: id, fresh };
  }

  private id(computer: ComputerRef): string {
    return computer.providerRef;
  }

  private forget(id: string): void {
    this.prepared.delete(id);
    this.preparations.delete(id);
    this.screens.delete(id);
  }
}

function boxGone(id: string, cause?: unknown): Error {
  return Object.assign(new Error(`BoxLite box ${id} is gone`, { cause }), {
    name: "SandboxNotFoundError",
  });
}

function isBoxGone(error: unknown): boolean {
  return error instanceof Error && error.name === "SandboxNotFoundError";
}

function isNotFound(error: unknown): boolean {
  return error instanceof BoxliteApiError && error.status === 404;
}

function isClientError(error: unknown): boolean {
  return error instanceof BoxliteApiError && error.status < 500 && error.status !== 408;
}

function goneError(error: unknown, id: string): unknown {
  return isNotFound(error) ? boxGone(id, error) : error;
}

async function responseError(response: Response): Promise<Error> {
  const text = await response.text().catch(() => "");
  let message = "";
  try {
    const body = JSON.parse(text) as { message?: unknown; error?: { message?: unknown } };
    message = String(body.message ?? body.error?.message ?? "");
  } catch {
    // Not every failure comes from the API itself.
  }
  const error = new BoxliteApiError(
    response.status,
    `BoxLite request failed (${response.status})${message ? `: ${message.slice(0, 300)}` : ""}`,
  );
  if (response.status !== 429) return error;
  const seconds = Number(response.headers.get("retry-after"));
  return new SandboxRateLimitError({
    cause: error,
    ...(seconds > 0 ? { retryAfterMs: seconds * 1_000 } : {}),
  });
}

function isExecutable(mode: string): boolean {
  return (Number.parseInt(mode, 8) & 0o111) !== 0;
}

function commandFailure(result: BoxliteCommandResult): string {
  if (result.timedOut) return "timed out";
  const last = (result.stderr || result.stdout).trim().split("\n").at(-1)?.slice(0, 300);
  return last ? `exit ${result.exitCode}: ${last}` : `exit ${result.exitCode}`;
}

function boxliteCwd(cwd: string | undefined): string {
  if (!cwd || cwd === "." || cwd === "/" || cwd === "/home/argo" || cwd === HOME) return WORKSPACE;
  const relative = cwd.startsWith(`${WORKSPACE}/`)
    ? cwd.slice(WORKSPACE.length + 1)
    : cwd.startsWith("/home/argo/")
      ? cwd.slice("/home/argo/".length)
      : cwd;
  return workspacePath(WORKSPACE, relative);
}

/** `path\0mode\0size\0` for every workspace file, relative to the workspace. */
const LIST_WORKSPACE = `cd ${shellQuote(WORKSPACE)} && find . ${workspaceSaveFindExpression()} -printf '%P\\0%m\\0%s\\0'`;

function parseWorkspaceListing(
  listing: string,
): Array<{ path: string; executable: boolean; size: number }> {
  const fields = listing.split("\0");
  const files: Array<{ path: string; executable: boolean; size: number }> = [];
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const filePath = fields[index]!;
    const size = Number(fields[index + 2]);
    if (!filePath || !Number.isSafeInteger(size) || size < 0) {
      throw new Error("could not read the BoxLite workspace listing");
    }
    files.push({
      path: normalizeWorkspacePath(filePath),
      executable: (Number.parseInt(fields[index + 1]!, 8) & 0o111) !== 0,
      size,
    });
  }
  return files;
}

const CONFIGURE_WORKSPACE = [
  `mkdir -p ${shellQuote(BROWSER_PROFILES)}`,
  `chmod 700 ${shellQuote(WORKSPACE)}`,
  `mkdir -p -m 700 ${shellQuote(UPLOADS)}`,
].join("\n");

const PREPARE_BOXLITE_DESKTOP = [PREPARE_LINUX_DESKTOP, INSTALL_LINUX_BROWSER].join("\n");

/** What a computer checkpoint captures, in order: the same setup `prepare` repeats, then a check. */
const BOXLITE_COMPUTER_SETUP = [
  CONFIGURE_WORKSPACE,
  PREPARE_BOXLITE_DESKTOP,
  VERIFY_LINUX_DESKTOP,
] as const;

/** A checkpoint name that changes with what it captures, so older computers keep theirs. */
export const BOXLITE_COMPUTER_CHECKPOINT = `argo-computer-${createHash("sha256")
  .update([JSON.stringify(COMPUTER_SPEC), ...BOXLITE_COMPUTER_SETUP].join("\0"))
  .digest("hex")
  .slice(0, 12)}`;

// biome-ignore-start lint/suspicious/noTemplateCurlyInString: shell parameters, not template strings.
/** `DIR CWD ARGV...`: runs the command, then leaves its exit code. */
const COMMAND_CHILD = [
  "directory=$1",
  "environment=${ARGO_COMMAND_ENV-}",
  "unset ARGO_COMMAND_ENV",
  '( cd -- "$2" || exit 1; shift 2; eval "$environment" || exit 1; exec "$@" ) >"$directory/out" 2>"$directory/err"',
  'echo $? >"$directory/code.part"',
  'mv -f -- "$directory/code.part" "$directory/code"',
].join("\n");

const PRINT_OUTPUT = 'cat -- "$directory/out" 2>/dev/null; cat -- "$directory/err" >&2 2>/dev/null';

/**
 * `DIR WAIT_MS CWD [ARGV...]`: starts the command unless DIR shows it already started, then waits
 * for it. Prints `done CODE`, `running`, `overflow`, or `gone`, then the output of a finished one.
 */
const RUN_COMMAND = [
  "directory=$1",
  "end=$(( ${EPOCHREALTIME/[^0-9]/} + $2 * 1000 ))",
  "cwd=$3",
  "shift 3",
  `if [ $# -gt 0 ] && mkdir -p -m 700 ${COMMANDS} && mkdir -m 700 "$directory" 2>/dev/null; then`,
  // Output of earlier commands, kept a while in case a lost reply is asked for again.
  `  find ${COMMANDS} -mindepth 2 -maxdepth 2 -name code -mmin +5 -printf '%h\\0' | xargs -0r rm -rf --`,
  `  setsid bash -c ${shellQuote(COMMAND_CHILD)} argo "$directory" "$cwd" "$@" </dev/null >/dev/null 2>&1 &`,
  '  echo $! >"$directory/pid"',
  "fi",
  "turns=0",
  "while true; do",
  // Read before the exit code, so a command that ends in between is not taken for a lost one.
  '  alive=1; pid=$(cat -- "$directory/pid" 2>/dev/null) && { kill -0 "$pid" 2>/dev/null || alive=0; }',
  '  [ -d "$directory" ] || alive=0',
  '  size=$(du -cb -- "$directory/out" "$directory/err" 2>/dev/null | tail -n 1 | cut -f 1)',
  "  size=$((size + 0))",
  `  if [ "$size" -gt ${MAX_OUTPUT_BYTES} ]; then kill -KILL -- "-$pid" 2>/dev/null; echo overflow; exit 0; fi`,
  '  if [ -e "$directory/code" ]; then',
  '    echo "done $(cat -- "$directory/code")"',
  `    ${PRINT_OUTPUT}`,
  "    exit 0",
  "  fi",
  '  if [ "$alive" -eq 0 ]; then echo gone; exit 0; fi',
  "  if [ ${EPOCHREALTIME/[^0-9]/} -ge $end ]; then echo running; exit 0; fi",
  "  turns=$((turns + 1))",
  '  if [ "$turns" -lt 20 ]; then sleep 0.05; else sleep 0.25; fi',
  "done",
].join("\n");

// biome-ignore-end lint/suspicious/noTemplateCurlyInString: shell parameters, not template strings.

/** `DIR`: ends the command's process group, then prints what it had written. */
const STOP_COMMAND = [
  "directory=$1",
  // A request cut off while it was starting the command can still be writing the process id.
  'for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$directory/pid" ] && break; sleep 0.1; done',
  'pid=$(cat -- "$directory/pid" 2>/dev/null) && kill -KILL -- "-$pid" 2>/dev/null',
  "echo stopped",
  PRINT_OUTPUT,
  "exit 0",
].join("\n");

/** `PARTS COUNT TARGET MODE`: joins an upload's parts and moves it into place. */
const JOIN_UPLOAD = [
  "set -eu",
  'mkdir -p -- "$(dirname -- "$3")"',
  'for ((part = 0; part < $2; part++)); do cat -- "$1/$part"; done >"$1/whole"',
  'chmod "$4" -- "$1/whole"',
  'mv -fT -- "$1/whole" "$3"',
].join("\n");

/** `BUNDLE PATH...`: packs the workspace files that still exist into one archive. */
const PACK_BUNDLE = [
  "bundle=$1",
  "shift",
  'mkdir -p -- "$(dirname -- "$bundle")" || exit 2',
  `for path; do if [ -f "$path" ] && [ ! -L "$path" ]; then printf '%s\\0' "$path"; fi; done |`,
  '  tar --create --format=posix --null --verbatim-files-from --files-from=- --file="$bundle"',
  // 1 means a file changed while it was read; the bundle still holds it.
  '[ "$?" -le 1 ]',
].join("\n");
