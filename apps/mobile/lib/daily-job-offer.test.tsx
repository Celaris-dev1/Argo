// @vitest-environment jsdom
import { DAILY_JOB_STARTERS } from "@argo/contracts";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { DailyJobOffer } from "../components/thread/daily-job-offer";
import type { MobileSnapshot } from "./api";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const rpc = vi.hoisted(() => vi.fn());
vi.mock("./api", () => ({ rpc }));
vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
}));
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) =>
    createElement("button", { onClick: onPress, type: "button" }, label),
}));

afterEach(() => {
  document.body.innerHTML = "";
  rpc.mockReset();
});

const text = [{ kind: "text", text: "hi" }];
const answered = {
  messages: [
    { id: "1", role: "user", blocks: text },
    { id: "2", role: "bot", blocks: text },
  ],
  olderCursor: null,
  run: null,
} as unknown as MobileSnapshot;

async function buttons(botCount: number, onPick = vi.fn()) {
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () =>
    createRoot(host).render(
      <DailyJobOffer
        botId="b"
        snapshot={answered}
        running={false}
        botCount={botCount}
        onPick={onPick}
      />,
    ),
  );
  return [...host.querySelectorAll("button")];
}

it("fills the composer with the tapped job", async () => {
  rpc.mockResolvedValue([]);
  const onPick = vi.fn();
  const [first] = await buttons(1, onPick);
  act(() => first!.click());
  expect(onPick).toHaveBeenCalledWith(DAILY_JOB_STARTERS[0]);
});

it("offers nothing when a job already repeats or the list cannot be read", async () => {
  rpc.mockResolvedValue([{ crons: ["0 8 * * *"] }]);
  expect(await buttons(1)).toHaveLength(0);
  rpc.mockRejectedValue(new Error("offline"));
  expect(await buttons(1)).toHaveLength(0);
});

it("does not ask the server for someone with several bots", async () => {
  expect(await buttons(2)).toHaveLength(0);
  expect(rpc).not.toHaveBeenCalled();
});
