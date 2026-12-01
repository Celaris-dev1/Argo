import type { AdapterContext } from "@argo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import type { PrismaWebPushStore, WebPushSubscriptionJson } from "./web-push.js";
import { WebPushSender, webPushConfigFromEnv } from "./web-push.js";

const config = { publicKey: "pub", privateKey: "priv", subject: "mailto:ops@example.test" };
const context: AdapterContext = {
  operationId: "notify",
  traceId: "t",
  spaceId: "space-1",
  userId: "user-1",
  signal: new AbortController().signal,
};
const message = {
  kind: "finished",
  botId: "bot-1",
  threadId: "thread-1",
  title: "Done",
  body: "Report ready",
};
const sub = (n: number): WebPushSubscriptionJson => ({
  endpoint: `https://push.example.test/${n}`,
  keys: { p256dh: "p", auth: "a" },
});

function fakeStore(subscriptions: WebPushSubscriptionJson[]) {
  return {
    list: vi.fn(async () => subscriptions),
    has: vi.fn(async () => subscriptions.length > 0),
    remove: vi.fn(async () => undefined),
  };
}

describe("web push", () => {
  it("is configured only with both keys and a contact", () => {
    expect(
      webPushConfigFromEnv({ WEB_PUSH_PUBLIC_KEY: "a", WEB_PUSH_PRIVATE_KEY: "b" }),
    ).toBeUndefined();
    expect(
      webPushConfigFromEnv({
        WEB_PUSH_PUBLIC_KEY: "a",
        WEB_PUSH_PRIVATE_KEY: "b",
        WEB_PUSH_SUBJECT: "mailto:x@example.test",
      }),
    ).toEqual({ publicKey: "a", privateKey: "b", subject: "mailto:x@example.test" });
  });

  it("sends to every browser and drops ones the push service retired", async () => {
    const store = fakeStore([sub(1), sub(2)]);
    const sendNotification = vi.fn(
      async (subscription: WebPushSubscriptionJson, _payload: string) => {
        if (subscription.endpoint.endsWith("/2"))
          throw Object.assign(new Error("gone"), { statusCode: 410 });
      },
    );
    const sender = new WebPushSender(store as unknown as PrismaWebPushStore, config, async () => ({
      sendNotification,
    }));

    await expect(sender.send(message as never, context)).resolves.toBe(true);
    expect(JSON.parse(sendNotification.mock.calls[0]![1] as string)).toEqual({
      title: "Done",
      body: "Report ready",
      threadId: "thread-1",
      spaceId: "space-1",
    });
    expect(store.remove).toHaveBeenCalledWith("user-1", "https://push.example.test/2");
  });

  it("does not load the library when the account has no browser", async () => {
    const load = vi.fn();
    const sender = new WebPushSender(fakeStore([]) as unknown as PrismaWebPushStore, config, load);
    await expect(sender.send(message as never, context)).resolves.toBe(false);
    expect(load).not.toHaveBeenCalled();
  });
});
