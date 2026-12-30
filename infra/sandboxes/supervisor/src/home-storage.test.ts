import { describe, expect, it } from "vitest";
import {
  checkHomeStorage,
  hasUnlimitedHomeStorage,
  homeStorageOverrun,
  homeStorageRefusal,
  isCleanupCommand,
  parseDuMb,
  resolveMaxHomeMb,
  resolveMaxTmpMb,
  tmpStorageOverrun,
  tmpStorageRefusal,
} from "./home-storage.js";

describe("home storage cap", () => {
  it("is off unless configured", () => {
    expect(resolveMaxHomeMb(undefined)).toBe(0);
    expect(resolveMaxHomeMb("2048")).toBe(2048);
    expect(() => resolveMaxHomeMb("lots")).toThrow();
  });

  it("reads du output", () => {
    expect(parseDuMb("1530\t/home/argo\n")).toBe(1530);
    expect(parseDuMb("du: cannot read")).toBeUndefined();
  });

  it("lets cleanup commands through and nothing else", () => {
    expect(isCleanupCommand(["bash", "-lc", "rm -rf ~/big && du -sh ~"])).toBe(true);
    expect(isCleanupCommand(["bash", "-lc", "du -sh ~/* | sort -h"])).toBe(true);
    expect(isCleanupCommand(["bash", "-lc", "ls -la; rm a.zip"])).toBe(true);
    // A run makes its empty folders before the bot can clean up.
    expect(isCleanupCommand(["mkdir", "-p", "/home/argo/bots/a"])).toBe(true);
    expect(isCleanupCommand(["bash", "-lc", "pip install torch"])).toBe(false);
    expect(isCleanupCommand(["rm", "-rf", "/home/argo/cache"])).toBe(true);
    expect(isCleanupCommand(["bash", "-lc", "cd /home/argo && rm -rf big && echo done"])).toBe(
      true,
    );
    expect(isCleanupCommand(["bash", "-lc", "cd /home/argo && pip install torch"])).toBe(false);
  });

  it("exempts listed spaces from the cap", () => {
    expect(hasUnlimitedHomeStorage("space-1", " space-1 ,space-2 ")).toBe(true);
    expect(hasUnlimitedHomeStorage("space-3", "space-1,space-2")).toBe(false);
    expect(hasUnlimitedHomeStorage(undefined, "space-1")).toBe(false);
    expect(hasUnlimitedHomeStorage("space-1", undefined)).toBe(false);
    expect(hasUnlimitedHomeStorage("space-1", "")).toBe(false);
  });

  it("refuses a full home and allows when measuring fails", async () => {
    const full = await checkHomeStorage("a", async () => 2100, 2048, 1);
    expect(full).toEqual({ ok: false, usedMb: 2100, maxMb: 2048 });
    expect(await checkHomeStorage("b", async () => 100, 2048, 1)).toEqual({ ok: true });
    expect(
      await checkHomeStorage(
        "c",
        async () => {
          throw new Error("no du");
        },
        2048,
        1,
      ),
    ).toEqual({ ok: true });
    expect(await checkHomeStorage("d", async () => 9999, 0, 1)).toEqual({ ok: true });
    if (!full.ok) expect(homeStorageRefusal(full)).toContain("2.1 GB of 2.0 GB");
  });
});

describe("home storage overrun while a command runs", () => {
  it("lets a command run until the home passes the cap by the overrun margin", () => {
    expect(homeStorageOverrun(3072 + 511, 3072)).toBeUndefined();
    expect(homeStorageOverrun(undefined, 3072)).toBeUndefined();
    expect(homeStorageOverrun(9000, 0)).toBeUndefined();
    expect(homeStorageOverrun(3072 + 512, 3072)).toContain("3.5 GB of 3.0 GB");
  });
});

describe("temporary files cap", () => {
  it("is off unless configured, apart from the home cap", () => {
    expect(resolveMaxTmpMb(undefined)).toBe(0);
    expect(resolveMaxTmpMb("1024")).toBe(1024);
    expect(() => resolveMaxTmpMb("1g")).toThrow("ARGO_MAX_TMP_MB");
  });

  it("refuses a full /tmp, says where to look, and stops a runaway command", async () => {
    const full = await checkHomeStorage("t:tmp", async () => 1500, 1024, 1);
    expect(full).toEqual({ ok: false, usedMb: 1500, maxMb: 1024 });
    if (!full.ok) expect(tmpStorageRefusal(full)).toContain("/tmp is full (1.5 GB of 1.0 GB)");
    expect(tmpStorageOverrun(1024 + 511, 1024)).toBeUndefined();
    expect(tmpStorageOverrun(1024 + 512, 1024)).toContain("/tmp passed its limit");
    expect(tmpStorageOverrun(9000, 0)).toBeUndefined();
  });
});
