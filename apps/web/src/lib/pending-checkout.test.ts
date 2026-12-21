// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { peekPendingCheckout, savePendingCheckout } from "./pending-checkout";

describe("pending checkout", () => {
  afterEach(() => sessionStorage.clear());

  it("keeps the checkout a buyer came from", () => {
    savePendingCheckout("/checkout/card/navigator");
    expect(peekPendingCheckout()).toBe("/checkout/card/navigator");
  });

  it.each([
    null,
    "",
    "/app",
    "//evil.example/checkout/card/navigator",
    "https://evil.example/checkout/card/navigator",
    "/checkout/../admin/plugins",
    "/checkout/card/navigator?next=//evil.example",
    "javascript:alert(1)",
  ])("ignores %j", (next) => {
    savePendingCheckout(next);
    expect(peekPendingCheckout()).toBeUndefined();
  });

  it("ignores a stored value that is not a checkout", () => {
    sessionStorage.setItem("argo.pendingCheckout", "https://evil.example");
    expect(peekPendingCheckout()).toBeUndefined();
  });
});
