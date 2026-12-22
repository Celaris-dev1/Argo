import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createApp } from "./app.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;

it.skipIf(!databaseUrl)("takes bot mail on an API that does not own messaging", async () => {
  vi.stubEnv("ARGO_MESSAGING_OWNER", "false");
  const dataDir = await mkdtemp(join(tmpdir(), "argo-bot-inbox-"));
  const handles = await createApp({
    databaseUrl: databaseUrl!,
    dataDir,
    sandboxProvider: "fake",
    agentRuntime: "scripted",
    wakeupDriver: "memory",
    inbox: { domain: "bots.example.test", token: "relay-token" },
  });
  try {
    const response = await handles.app.request("/api/v1/inbox", {
      method: "POST",
      headers: { "content-type": "application/json", "x-inbox-token": "relay-token" },
      body: JSON.stringify({ to: "nobody@bots.example.test", from: "a@example.test" }),
    });
    expect(response.status).toBe(200);
  } finally {
    await handles.stop();
    await rm(dataDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});
