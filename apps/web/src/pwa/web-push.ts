import { rpc } from "../lib/rpc";

/**
 * Lets finished runs reach this browser while Argo is closed. Runs only once
 * notifications are allowed, and only where the server has Web Push configured.
 */
export async function subscribeWebPush(nav: Navigator = navigator): Promise<void> {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  if (!("serviceWorker" in nav) || window.argoDesktop) return;
  try {
    const registration = await nav.serviceWorker.getRegistration();
    if (!registration?.pushManager) return;
    const { publicKey } = await rpc.notifications.webPushKey();
    if (!publicKey) return;
    const subscription =
      (await registration.pushManager.getSubscription()) ??
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64UrlBytes(publicKey),
      }));
    const json = subscription.toJSON();
    if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) return;
    await rpc.notifications.registerWebPush({
      endpoint: json.endpoint,
      keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
    });
  } catch {
    // The in-page notice still works; a later visit tries again.
  }
}

function base64UrlBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}
