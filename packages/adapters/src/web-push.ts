import type { AdapterContext, NotificationMessage } from "@argo/adapter-kit";
import type { PrismaClient } from "@argo/db";
import { runAsSystem } from "@argo/db";
import { getLogger } from "@argo/logging";
import { credentialDigest } from "./credential-digest.js";
import { EncryptedSecretStore } from "./secrets.js";

/** A browser's Web Push subscription, as `PushSubscription.toJSON()` returns it. */
export interface WebPushSubscriptionJson {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface WebPushConfig {
  publicKey: string;
  privateKey: string;
  /** VAPID contact, a mailto: or https: URL. */
  subject: string;
}

/** Web Push (RFC 8030 with VAPID) is configured only when both keys and a contact are set. */
export function webPushConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): WebPushConfig | undefined {
  const publicKey = env.WEB_PUSH_PUBLIC_KEY?.trim();
  const privateKey = env.WEB_PUSH_PRIVATE_KEY?.trim();
  const subject = env.WEB_PUSH_SUBJECT?.trim();
  if (!publicKey || !privateKey || !subject) return undefined;
  return { publicKey, privateKey, subject };
}

const MAX_SUBSCRIPTIONS_PER_USER = 10;
const recordId = (userId: string) => `web-push:${userId}`;
const context = (userId: string): AdapterContext => ({
  operationId: "web-push.register",
  traceId: "web-push.register",
  spaceId: "",
  userId,
  signal: new AbortController().signal,
});

/** One row per browser profile; the endpoint and keys stay encrypted at rest. */
export class PrismaWebPushStore {
  private readonly encryption: EncryptedSecretStore;

  constructor(
    private readonly prisma: PrismaClient,
    encryptionKey: string,
  ) {
    this.encryption = new EncryptedSecretStore(encryptionKey);
  }

  async save(userId: string, subscription: WebPushSubscriptionJson): Promise<void> {
    const digest = credentialDigest(subscription.endpoint);
    const sealed = await this.encryption.put(JSON.stringify(subscription), context(userId), {
      recordId: recordId(userId),
    });
    await runAsSystem("register a browser for notifications", async () => {
      // A browser handed to another account belongs to the newest sign-in.
      await this.prisma.webPushSubscription.upsert({
        where: { digest },
        create: { userId, digest, ciphertext: sealed.ciphertext },
        update: { userId, ciphertext: sealed.ciphertext },
      });
      const extra = await this.prisma.webPushSubscription.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        skip: MAX_SUBSCRIPTIONS_PER_USER,
        select: { id: true },
      });
      if (extra.length)
        await this.prisma.webPushSubscription.deleteMany({
          where: { id: { in: extra.map((row) => row.id) } },
        });
    });
  }

  async list(userId: string): Promise<WebPushSubscriptionJson[]> {
    const rows = await runAsSystem("load an account's browser notifications", () =>
      this.prisma.webPushSubscription.findMany({ where: { userId }, select: { ciphertext: true } }),
    );
    const subscriptions: WebPushSubscriptionJson[] = [];
    for (const row of rows) {
      try {
        subscriptions.push(
          JSON.parse(await this.encryption.load(row.ciphertext, recordId(userId))),
        );
      } catch {
        // A row sealed under a retired key can no longer deliver; the next subscribe replaces it.
      }
    }
    return subscriptions;
  }

  async has(userId: string): Promise<boolean> {
    const count = await runAsSystem("check an account's browser notifications", () =>
      this.prisma.webPushSubscription.count({ where: { userId } }),
    );
    return count > 0;
  }

  async remove(userId: string, endpoint: string): Promise<void> {
    await runAsSystem("remove a browser from notifications", () =>
      this.prisma.webPushSubscription.deleteMany({
        where: { userId, digest: credentialDigest(endpoint) },
      }),
    );
  }
}

type WebPushModule = {
  sendNotification(
    subscription: WebPushSubscriptionJson,
    payload: string,
    options: { vapidDetails: WebPushConfig; TTL: number; urgency?: string; topic?: string },
  ): Promise<unknown>;
};
export type LoadWebPush = () => Promise<WebPushModule>;

const loadWebPushModule: LoadWebPush = async () => {
  const mod = (await import("web-push")) as unknown as { default?: WebPushModule } & WebPushModule;
  return mod.default ?? mod;
};

/** Notices wait a day at most: a finished run reported later is no longer news. */
const TTL_SECONDS = 24 * 60 * 60;

/** Sends run notices to every browser the account subscribed, dropping ones the browser retired. */
export class WebPushSender {
  constructor(
    private readonly store: PrismaWebPushStore,
    private readonly config: WebPushConfig,
    private readonly load: LoadWebPush = loadWebPushModule,
  ) {}

  hasRecipient(userId: string): Promise<boolean> {
    return this.store.has(userId);
  }

  /** True when at least one browser accepted the notice. */
  async send(message: NotificationMessage, ctx: AdapterContext): Promise<boolean> {
    const subscriptions = await this.store.list(ctx.userId);
    if (!subscriptions.length) return false;
    const webPush = await this.load();
    const payload = JSON.stringify({
      title: message.title,
      body: message.body,
      threadId: message.threadId,
      spaceId: ctx.spaceId,
    });
    let delivered = false;
    for (const subscription of subscriptions) {
      try {
        await webPush.sendNotification(subscription, payload, {
          vapidDetails: this.config,
          TTL: TTL_SECONDS,
          ...(message.threadId ? { topic: topicFor(message.threadId) } : {}),
        });
        delivered = true;
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) {
          await this.store.remove(ctx.userId, subscription.endpoint);
        } else {
          getLogger().warn("web push failed", { status });
        }
      }
    }
    return delivered;
  }
}

/** A Web Push topic replaces an undelivered notice for the same thread (max 32 URL-safe chars). */
function topicFor(threadId: string): string {
  return threadId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
}
