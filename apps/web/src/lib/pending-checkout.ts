const KEY = "argo.pendingCheckout";
const CHECKOUT_PATH = /^\/checkout\/[a-z]+\/[a-z]+$/;

/** Keeps the checkout a signed-out buyer came from (`/sign-in?next=`) until they can return to it. */
export function savePendingCheckout(next: string | null): void {
  if (!next || !CHECKOUT_PATH.test(next)) return;
  try {
    sessionStorage.setItem(KEY, next);
  } catch {}
}

/** Returns the saved checkout without forgetting it. */
export function peekPendingCheckout(): string | undefined {
  try {
    const path = sessionStorage.getItem(KEY);
    return path && CHECKOUT_PATH.test(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

/** Leaves the app for the checkout, and forgets it so coming back opens the app. */
export function returnToCheckout(path: string): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {}
  window.location.replace(path);
}
