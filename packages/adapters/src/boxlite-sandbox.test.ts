import type { AdapterContext, ComputerRef, ProcessEvent } from "@argo/adapter-kit";
import { SandboxRateLimitError, WorkspaceTooLargeError } from "@argo/adapter-kit";
import { screenDisplayArgv } from "@argo/core/node/desktop-runtime";
import { describe, expect, it } from "vitest";
import { BOXLITE_COMPUTER_CHECKPOINT, BoxliteSandboxProvider } from "./boxlite-sandbox.js";
import {
  BOXLITE_WORKSPACE,
  FakeBoxlite,
  fakeBoxliteProvider,
} from "./boxlite-sandbox.test-support.js";
import { isSandboxGoneError } from "./sandbox-errors.js";
import { assertSandboxWorkspaceContract } from "./sandbox-test-support.js";

const ctx = {
  operationId: "op",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};
const request = { botId: "bot", homePath: "/unused" };

async function start(boxlite = new FakeBoxlite()) {
  const provider = fakeBoxliteProvider(boxlite);
  return { boxlite, provider, computer: await provider.provision(request, ctx) };
}

async function events(
  provider: BoxliteSandboxProvider,
  computer: ComputerRef,
  command: Parameters<BoxliteSandboxProvider["execute"]>[1],
  context: AdapterContext = ctx,
) {
  const seen: ProcessEvent[] = [];
  for await (const event of provider.execute(computer, command, context)) seen.push(event);
  return seen;
}

describe("BoxLite computers", () => {
  it("starts computers from the desktop checkpoint", async () => {
    const { boxlite, provider, computer } = await start();

    expect(computer).toMatchObject({ kind: "boxlite", fresh: true, providerRef: "box1" });
    // BoxLite refuses box settings next to a checkpoint.
    expect(boxlite.find("box1")!.params).toEqual({
      name: expect.stringMatching(/^argo-[0-9a-f]{20}$/),
      checkpoint_id: BOXLITE_COMPUTER_CHECKPOINT,
    });
    await assertSandboxWorkspaceContract(provider, computer, ctx);
  });

  it("boots the stock image and builds the checkpoint once in the background when it is missing", async () => {
    const boxlite = new FakeBoxlite();
    const provider = new BoxliteSandboxProvider({ apiKey: "test-key" }, boxlite.fetch);

    const computer = await provider.provision(request, ctx);
    expect(boxlite.find(computer.providerRef)!.params).toMatchObject({
      image: "base",
      auto_stop: 0,
      auto_delete: 0,
      auto_resume: false,
    });
    await provider.provision({ ...request, botId: "other" }, ctx);
    await expect
      .poll(() => boxlite.checkpoints.get(BOXLITE_COMPUTER_CHECKPOINT), { timeout: 5_000 })
      .toBe("ready");
    expect(boxlite.calls.filter((call) => call === "POST /checkpoints")).toHaveLength(1);
    // The box it was saved from is deleted, and later computers use the checkpoint.
    await expect
      .poll(
        () => [...boxlite.boxes.values()].filter((box) => box.name.startsWith("argo-checkpoint-")),
        { timeout: 5_000 },
      )
      .toEqual([expect.objectContaining({ status: "deleting" })]);
    const next = await provider.provision({ ...request, botId: "third" }, ctx);
    expect(boxlite.find(next.providerRef)!.params).toHaveProperty("checkpoint_id");
  });

  it("does not rebuild a checkpoint that is already ready", async () => {
    const boxlite = new FakeBoxlite();
    const provider = fakeBoxliteProvider(boxlite);

    expect(await provider.buildComputerCheckpoint()).toEqual({
      name: BOXLITE_COMPUTER_CHECKPOINT,
      built: false,
    });
    expect(boxlite.calls).not.toContain("POST /boxes");
  });

  it("deletes a box whose create reply was lost", async () => {
    const boxlite = new FakeBoxlite();
    boxlite.failures.set("POST /boxes", ["lost"]);

    await expect(fakeBoxliteProvider(boxlite).provision(request, ctx)).rejects.toThrow(
      "fetch failed",
    );
    expect(boxlite.find("box1")!.status).toBe("deleting");
  });

  it("reports whether a reconnect had to start the computer", async () => {
    const { boxlite, provider, computer } = await start();
    const { providerRef } = computer;
    const reconnect = () =>
      provider.provision({ ...request, providerRef, providerKind: "boxlite" }, ctx);

    expect(await reconnect()).toMatchObject({ providerRef, fresh: false, started: false });
    await provider.stop(computer);
    expect(await provider.isStopped(computer)).toBe(true);
    expect(await reconnect()).toMatchObject({ providerRef, fresh: false, started: true });
    expect(boxlite.calls.filter((call) => call === "POST /boxes/start")).toHaveLength(1);
  });

  it("replaces a computer BoxLite no longer has", async () => {
    const { boxlite, provider, computer } = await start();
    boxlite.boxes.clear();

    const replacement = await provider.provision(
      { ...request, providerRef: computer.providerRef, providerKind: "boxlite" },
      ctx,
    );
    expect(replacement).toMatchObject({ fresh: true, providerRef: "box2" });
    await expect(provider.prepare(computer, ctx)).rejects.toSatisfy(isSandboxGoneError);
  });

  it("starts a command once when BoxLite's reply to it is lost", async () => {
    const { boxlite, provider, computer } = await start();
    boxlite.failures.set("POST /boxes/exec", ["lost"]);

    expect(await events(provider, computer, { argv: ["echo", "once"] })).toEqual([
      { type: "stdout", data: "once\n" },
      { type: "exit", code: 0 },
    ]);
    expect(boxlite.calls.filter((call) => call === "POST /boxes/exec")).toHaveLength(2);
    expect(boxlite.commands).toHaveLength(1);
  });

  it("keeps command environment values out of the command line", async () => {
    const { boxlite, provider, computer } = await start();

    expect(
      await events(provider, computer, {
        argv: ["printenv", "TOKEN"],
        env: { TOKEN: "secret 'value'" },
        cwd: "notes",
      }),
    ).toEqual([
      { type: "stdout", data: "secret 'value'\n" },
      { type: "exit", code: 0 },
    ]);
    const sent = boxlite.commands.at(-1)!;
    expect(sent.argv.join(" ")).not.toContain("secret");
    expect(sent.cwd).toBe(`${BOXLITE_WORKSPACE}/notes`);
  });

  it("runs a bot's commands on that bot's own screen unless the caller chose a display", async () => {
    const { boxlite, provider, computer } = await start();
    const argv = ["ffmpeg", "-f", "x11grab", "out.mp4"];
    const onScreen = screenDisplayArgv(argv, "beto", 20);

    await events(provider, computer, { argv }, { ...ctx, botId: "beto" });
    expect(boxlite.commands.at(-1)!.argv).toEqual(expect.arrayContaining(onScreen));
    await events(provider, computer, { argv });
    expect(boxlite.commands.at(-1)!.argv).toEqual(argv);
  });

  it("reports exit codes and stderr, and stops commands that time out or are aborted", async () => {
    const { boxlite, provider, computer } = await start();

    expect(await events(provider, computer, { argv: ["fail", "3", "broken"] })).toEqual([
      { type: "stderr", data: "broken\n" },
      { type: "exit", code: 3 },
    ]);
    expect(await events(provider, computer, { argv: ["sleep", "60"], timeoutMs: 50 })).toEqual([
      { type: "stderr", data: "command timed out after 50 ms\n" },
      { type: "exit", code: 124 },
    ]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    expect(
      await events(
        provider,
        computer,
        { argv: ["sleep", "60"] },
        { ...ctx, signal: controller.signal },
      ),
    ).toEqual([
      { type: "stderr", data: "command aborted\n" },
      { type: "exit", code: 130 },
    ]);
    expect(boxlite.running.size).toBe(0);
  });

  it("writes a file larger than BoxLite accepts in one request", async () => {
    const { boxlite, provider, computer } = await start();
    const content = Buffer.alloc(33 * 1024 * 1024, 7);
    content[content.length - 1] = 1;
    await provider.writeFile(computer, { path: "big.bin", content, executable: true }, ctx);

    const read = await provider.readFile(computer, "big.bin", ctx);
    expect(Buffer.compare(read, content)).toBe(0);
    // Only the finished file stays on the computer.
    expect([...boxlite.find(computer.providerRef)!.files.keys()]).toEqual([
      `${BOXLITE_WORKSPACE}/big.bin`,
    ]);
    await expect(provider.readFile(computer, "big.bin", ctx, { maxBytes: 1_000 })).rejects.toThrow(
      "computer file exceeds 1000 bytes",
    );
  });

  it("saves a file too large for a single read by a bot", async () => {
    const { provider, computer } = await start();
    const content = Buffer.alloc(65 * 1024 * 1024, 7);
    content[content.length - 1] = 1;
    await provider.writeFile(computer, { path: "big.bin", content }, ctx);
    await provider.writeFile(computer, { path: "small.txt", content: Buffer.from("s") }, ctx);

    const saved = new Map<string, Uint8Array>();
    for await (const file of provider.exportWorkspace(computer, ctx))
      saved.set(file.path, file.content);
    expect([...saved.keys()].sort()).toEqual(["big.bin", "small.txt"]);
    expect(Buffer.compare(saved.get("big.bin")!, content)).toBe(0);
    await expect(provider.readFile(computer, "big.bin", ctx)).rejects.toThrow(
      "computer file exceeds",
    );
  });

  it("reads the file a symbolic link points at, and reports a missing one", async () => {
    const { boxlite, provider, computer } = await start();
    const content = new TextEncoder().encode("target");
    await provider.writeFile(computer, { path: "real.txt", content }, ctx);
    boxlite
      .find(computer.providerRef)!
      .links.set(`${BOXLITE_WORKSPACE}/link.txt`, `${BOXLITE_WORKSPACE}/real.txt`);

    expect(Buffer.from(await provider.readFile(computer, "link.txt", ctx)).toString()).toBe(
      "target",
    );
    await expect(provider.readFile(computer, "none.txt", ctx)).rejects.toThrow(
      "computer file not found",
    );
  });

  it("serves screens through the box's tunnel with a per-screen token", async () => {
    const { boxlite, provider, computer } = await start();
    const view = { view: "stream", interactive: false } as const;
    const url = new URL((await provider.connectScreen(computer, view, ctx)).url!);

    expect(url.origin).toBe("https://6100-box1.proxy.boxlite.test");
    expect(url.pathname).toBe("/vnc.html");
    expect(url.searchParams.get("path")).toMatch(/token=view-/);
    await provider.connectScreen(computer, view, ctx);
    expect(boxlite.calls.filter((call) => call === "POST /boxes/network/tunnel")).toHaveLength(1);
  });

  it("treats a repeated stop or destroy of a deleted computer as done", async () => {
    const { boxlite, provider, computer } = await start();

    await provider.destroy(computer, ctx);
    // BoxLite refuses a second delete while the first is still finishing.
    await expect(provider.destroy(computer, ctx)).resolves.toBeUndefined();
    expect(boxlite.boxes.size).toBe(0);
    await expect(provider.stop(computer)).resolves.toBeUndefined();
    expect(await provider.isRunning(computer)).toBe(false);
  });

  it("turns a BoxLite rate limit into the sandbox rate-limit error without asking again", async () => {
    const boxlite = new FakeBoxlite();
    boxlite.failures.set("POST /boxes", [{ status: 429, retryAfter: "7" }]);

    const error = await fakeBoxliteProvider(boxlite)
      .provision(request, ctx)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SandboxRateLimitError);
    expect(error).toMatchObject({ retryAfterMs: 7_000 });
    expect(boxlite.calls.filter((call) => call === "POST /boxes")).toHaveLength(1);
  });

  it("refuses a workspace export over its limits before reading any file", async () => {
    const { boxlite, provider, computer } = await start();
    const content = new TextEncoder().encode("12345");
    for (const name of ["a.txt", "b.txt", ".browser-profiles/bot/Cache/data_1"]) {
      await provider.writeFile(computer, { path: name, content }, ctx);
    }
    const drain = async (limits: { maxBytes: number; maxFiles: number }) => {
      for await (const _ of provider.exportWorkspace(computer, ctx, limits));
    };

    await expect(drain({ maxBytes: 1_000, maxFiles: 1 })).rejects.toEqual(
      new WorkspaceTooLargeError("files"),
    );
    await expect(drain({ maxBytes: 9, maxFiles: 10 })).rejects.toEqual(
      new WorkspaceTooLargeError("bytes"),
    );
    expect(boxlite.calls).not.toContain("GET /boxes/files");
    // The skipped browser cache does not count toward the limits.
    await expect(drain({ maxBytes: 10, maxFiles: 2 })).resolves.toBeUndefined();
  });
});
