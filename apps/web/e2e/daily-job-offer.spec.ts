import type { Routine } from "@argo/contracts";
import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

test("a new member's first answer offers a daily job until one exists", async ({
  page,
}, testInfo) => {
  await signup(page, `daily-job-${Date.now()}@argo.test`, "password12", "Daily Job");
  await completeOnboarding(page);
  const composer = page.getByRole("combobox", { name: "Message Chief" });
  await composer.fill("What can you do?");
  await composer.press("Enter");

  const offer = page.getByTestId("starter-tasks");
  await expect(offer.getByRole("button")).toHaveCount(2, { timeout: 30_000 });
  await captureScreenshot(page, testInfo, "daily-job-offer");
  await offer.getByRole("button", { name: "Do this every day at 8am" }).click();
  await expect(composer).toContainText("Do this every day at 8am");

  await rpc<Routine>(page, "routines/create", {
    botId: page.url().split("/app/")[1],
    name: "Morning",
    prompt: "Say good morning",
    crons: ["0 8 * * *"],
  });
  await page.reload();
  await expect(composer).toBeVisible();
  await expect(offer).toHaveCount(0);
});
