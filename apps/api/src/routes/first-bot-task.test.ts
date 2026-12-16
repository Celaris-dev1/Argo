import { describe, expect, it } from "vitest";
import { FIRST_TASK_FOLLOW_UP, firstBotTask } from "./bots.js";

describe("first bot task", () => {
  const env = { task: "Find today's top story.", siteTask: "Read https://{site} and sum it up." };

  it("is off unless the deployment sets a task", () => {
    expect(firstBotTask("ada@example.com", {})).toBeUndefined();
    expect(firstBotTask("ada@example.com", { task: "  " })).toBeUndefined();
  });

  it("reads the person's own site when their address is at their own domain", () => {
    expect(firstBotTask("ada@Example.com", env)).toBe(
      `Read https://example.com and sum it up.\n\n${FIRST_TASK_FOLLOW_UP}`,
    );
  });

  it("uses the general task for shared mail providers and unusable addresses", () => {
    expect(firstBotTask("ada@gmail.com", env)).toBe(
      `Find today's top story.\n\n${FIRST_TASK_FOLLOW_UP}`,
    );
    expect(firstBotTask("ada@outlook.co.uk", env)).toBe(
      `Find today's top story.\n\n${FIRST_TASK_FOLLOW_UP}`,
    );
    expect(firstBotTask("ada", env)).toBe(
      `Find today's top story.\n\n${FIRST_TASK_FOLLOW_UP}`,
    );
    expect(firstBotTask(null, env)).toBe(
      `Find today's top story.\n\n${FIRST_TASK_FOLLOW_UP}`,
    );
  });

  it("ends by asking for one concrete next task and a routine offer", () => {
    const task = firstBotTask("ada@gmail.com", env);
    expect(task?.endsWith(FIRST_TASK_FOLLOW_UP)).toBe(true);
    expect(FIRST_TASK_FOLLOW_UP).toContain("one concrete task");
    expect(FIRST_TASK_FOLLOW_UP).toContain("daily routine");
    expect(FIRST_TASK_FOLLOW_UP).toContain("set the routine up yourself");
  });

  it("ignores a site task without the {site} placeholder", () => {
    expect(firstBotTask("ada@example.com", { task: "General.", siteTask: "No placeholder." })).toBe(
      `General.\n\n${FIRST_TASK_FOLLOW_UP}`,
    );
  });
});
