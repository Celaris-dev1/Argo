import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { routineRetryJob } from "@argo/adapter-kit";
import { ComposioConnector, FakeComposioClient } from "@argo/adapters";
import { afterEach, describe, expect, it } from "vitest";
import { discardBotIntroRun } from "./discard-bot-intro.js";
import { sessionCookieHeader } from "./index.js";
import type { ModelEmulatorRequest, ModelEmulatorResponse } from "./model-emulator.js";
import { startModelEmulator } from "./model-emulator.js";
import { asSystem } from "./system-db.js";

type App = { request: (input: string, init?: RequestInit) => Response | Promise<Response> };
type Reply = (request: ModelEmulatorRequest) => ModelEmulatorResponse;
const databaseAvailable = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const origin = "http://127.0.0.1:5173";
const LONG_TASK_STEPS = 45;
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A model that answers every request with whatever `reply` currently is. */
async function startModel(modelId: string, first: Reply) {
  const state = { reply: first };
  const apiKey = `${modelId}-fixture-key`;
  const emulator = await startModelEmulator({
    modelId,
    apiKey,
    steps: Array.from({ length: 300 }, () => ({
      expect: () => undefined,
      response: (request: ModelEmulatorRequest) => state.reply(request),
    })),
  });
  cleanups.push(() => emulator.close());
  return { ...emulator, apiKey, modelId, state };
}

async function startFixture(model: Awaited<ReturnType<typeof startModel>>) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "argo-continuity-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const { createApp } = await import("@argo/api/app");
  const handles = await createApp({
    databaseUrl: process.env.DATABASE_URL!,
    realtimeDatabaseUrl: process.env.DATABASE_URL!,
    authUrl: origin,
    webOrigin: origin,
    dataDir,
    sandboxProvider: "fake",
    agentRuntime: "pi",
    wakeupDriver: "memory",
    signupsEnabled: "true",
    composio: new ComposioConnector({ client: new FakeComposioClient() }),
    encryptionKey: "offline-model-fixture-encryption-key",
  });
  cleanups.push(() => handles.stop());
  const signup = await handles.app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({
      email: `continuity-${randomUUID()}@argo.test`,
      password: "password12",
      name: "Continuity fixture",
    }),
  });
  expect(signup.status).toBeLessThan(400);
  const cookie = sessionCookieHeader(signup);
  const call = <T>(procedure: string, input: unknown = {}) =>
    rpc<T>(handles.app, cookie, procedure, input);
  const connect = (target: Awaited<ReturnType<typeof startModel>>, label: string) =>
    call<{ id: string }>("models/connect", {
      provider: target.model.provider,
      modelId: target.modelId,
      baseUrl: target.baseUrl,
      apiKey: target.apiKey,
      label,
      credentialId: null,
      contextWindow: 160_000,
      maxTokens: 4096,
    });
  const connection = await connect(model, "Fixture account");
  const main = {
    provider: model.model.provider,
    modelId: model.modelId,
    credentialId: connection.id,
  };
  await call("models/setRole", { role: "main", primary: main });
  const bot = await call<{ id: string }>("bots/create", {
    name: "Continuity fixture",
    title: "",
    description: "",
    instructions: "Complete the task.",
    notifyOnFinish: false,
  });
  await discardBotIntroRun(handles, cookie, bot.id);
  const db = asSystem(handles.prisma);
  const finished = async (runId: string, status: string) => {
    await expect
      .poll(async () => (await db.run.findUnique({ where: { id: runId } }))?.status, {
        timeout: 40_000,
        interval: 50,
      })
      .toBe(status);
  };
  const send = async (text: string) =>
    (await call<{ runId: string }>("threads/send", { botId: bot.id, text })).runId;
  const said = async () =>
    JSON.stringify(
      (await call<{ messages: unknown[] }>("threads/get", { botId: bot.id })).messages,
    );
  return { handles, db, call, connect, main, bot, finished, send, said };
}

const shell = (step: number): ModelEmulatorResponse => ({
  type: "tool",
  id: `step-${step}`,
  name: "shell",
  arguments: { command: `echo step-${step}` },
});
const toolResults = (request: ModelEmulatorRequest) =>
  request.messages.filter((message) => message.role === "tool").length;
const lastUser = (request: ModelEmulatorRequest) =>
  JSON.stringify(request.messages.findLast((message) => message.role === "user")?.content);

describe.skipIf(!databaseAvailable)("work that outlasts one reply", () => {
  it("knows after a long task what it did and planned", async () => {
    let step = 0;
    const model = await startModel("continuity-main", () => {
      step += 1;
      if (step === 1)
        return {
          type: "tool",
          id: "plan-1",
          name: "plan",
          arguments: {
            items: [
              { title: "Count the parts", status: "done" },
              { title: "Write the summary", status: "todo" },
            ],
          },
        };
      if (step <= LONG_TASK_STEPS + 1) return shell(step - 1);
      return { type: "text", text: "Counted the parts." };
    });
    const { send, finished } = await startFixture(model);
    await finished(await send("Count every part."), "completed");
    expect(step).toBe(LONG_TASK_STEPS + 2);

    model.state.reply = () => ({ type: "text", text: "The summary is left." });
    await finished(await send("What is left?"), "completed");
    const prompt = lastUser(model.requests.at(-1)!);
    expect(prompt).toContain("<work_memory>");
    expect(prompt).toContain("Write the summary");
    expect(prompt).toContain(`echo step-${LONG_TASK_STEPS}`);
    expect(prompt).toContain("earlier steps not shown");
  }, 90_000);

  it("carries on from the last step after the model goes down", async () => {
    const model = await startModel("continuity-main", (request) =>
      toolResults(request) < 20
        ? shell(toolResults(request) + 1)
        : { type: "error", status: 503, message: "Service unavailable" },
    );
    const { handles, db, send, finished, said } = await startFixture(model);
    const failed = await send("Do the twenty five steps.");
    await finished(failed, "failed");

    model.state.reply = () => ({ type: "text", text: "Finished the rest." });
    const before = model.requests.length;
    await handles.jobs.enqueue(routineRetryJob(failed, new Date()));
    await expect
      .poll(async () => (await db.run.findUnique({ where: { retryOfRunId: failed } }))?.status, {
        timeout: 20_000,
        interval: 50,
      })
      .toBe("completed");
    const prompt = lastUser(model.requests[before]!);
    expect(prompt).toContain("You already started this task");
    expect(prompt).toContain("echo step-20");
    expect(prompt).toContain("Do the twenty five steps.");
    expect(await said()).toContain("Finished the rest.");
  }, 90_000);

  it("leaves an interrupted task alone once its person has moved on", async () => {
    const model = await startModel("continuity-main", () => ({
      type: "error",
      status: 503,
      message: "Service unavailable",
    }));
    const { handles, db, send, finished } = await startFixture(model);
    const failed = await send("First task.");
    await finished(failed, "failed");
    model.state.reply = () => ({ type: "text", text: "Second done." });
    await finished(await send("Do this instead."), "completed");
    await handles.jobs.enqueue(routineRetryJob(failed, new Date()));
    await handles.awaitIdle?.();
    expect(await db.run.findUnique({ where: { retryOfRunId: failed } })).toBeNull();
  }, 90_000);

  it("finishes scheduled work without a person instead of stopping at a question", async () => {
    const model = await startModel("continuity-main", (request) =>
      toolResults(request) === 0
        ? {
            type: "tool",
            id: "ask-1",
            name: "ask_user",
            arguments: { question: "Which colour?", options: ["Red", "Blue"] },
          }
        : { type: "text", text: "Chose red; tell me if you prefer blue." },
    );
    const { db, call, bot, said } = await startFixture(model);
    const routine = await call<{ id: string }>("routines/create", {
      botId: bot.id,
      name: "Night work",
      prompt: "Prepare the poster.",
      crons: ["0 3 * * *"],
      timezone: "UTC",
    });
    await call("routines/testRun", { routineId: routine.id, clientNonce: randomUUID() });
    const latest = () =>
      db.run.findFirst({ where: { botId: bot.id }, orderBy: { createdAt: "desc" } });
    await expect
      .poll(async () => (await latest())?.status, { timeout: 30_000, interval: 50 })
      .toBe("completed");
    expect((await latest())?.trigger).toBe("routine");
    expect(lastUser(model.requests[0]!)).toContain("Nobody is here while you work");
    expect(JSON.stringify(model.requests.at(-1)!.messages)).toContain("Nobody is here to answer");
    expect(await said()).toContain("Chose red");
  }, 90_000);

  it("moves past an account with no credit and says so once", async () => {
    const dead = await startModel("continuity-main", () => ({
      type: "error",
      status: 402,
      message: "Недостаточно средств",
    }));
    const backup = await startModel("continuity-backup", () => ({
      type: "text",
      text: "Answered by the backup.",
    }));
    const { call, connect, main, send, finished, said } = await startFixture(dead);
    const spare = await connect(backup, "Spare account");
    await call("models/setRole", {
      role: "main",
      primary: main,
      backups: [
        { provider: backup.model.provider, modelId: backup.modelId, credentialId: spare.id },
      ],
    });
    await finished(await send("Hello."), "completed");
    await finished(await send("Hello again."), "completed");
    const messages = await said();
    expect(messages.split("Answered by the backup.").length - 1).toBe(2);
    expect(messages.split("has no credit left or refused its key").length - 1).toBe(1);
  }, 90_000);
});

async function rpc<T>(app: App, cookie: string, procedure: string, input: unknown): Promise<T> {
  const response = await app.request(`/rpc/${procedure}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin },
    body: JSON.stringify({ json: input }),
  });
  const body = (await response.json()) as { json?: T; error?: { message?: string } };
  if (response.status >= 400 || body.error)
    throw new Error(`${procedure}: ${body.error?.message ?? JSON.stringify(body).slice(0, 400)}`);
  return body.json as T;
}
