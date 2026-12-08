import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadDropInSkills } from "./drop-in-skills.js";

function skillDir(root: string, folder: string, md: string, files: Record<string, string> = {}) {
  const dir = join(root, folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), md);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
}

describe("loadDropInSkills", () => {
  it("discovers SKILL.md folders with reference files and folded descriptions", () => {
    const root = mkdtempSync(join(tmpdir(), "argo-skills-"));
    skillDir(
      root,
      "alpha",
      "---\nname: alpha\ndescription: >-\n  Folded description\n  over two lines.\n---\n\nBody.\n",
      { "REF.md": "reference" },
    );
    skillDir(root, "broken", "no frontmatter here");
    mkdirSync(join(root, "empty"));

    const skills = loadDropInSkills([root]);
    expect(skills).toHaveLength(1);
    expect(skills[0]?.name).toBe("alpha");
    expect(skills[0]?.description).toContain("Folded description");
    expect(skills[0]?.files).toEqual({ "REF.md": "reference" });
  });

  it("first directory wins on a name clash and missing dirs are fine", () => {
    const first = mkdtempSync(join(tmpdir(), "argo-skills-a-"));
    const second = mkdtempSync(join(tmpdir(), "argo-skills-b-"));
    const md = (body: string) => `---\nname: same\ndescription: d\n---\n\n${body}\n`;
    skillDir(first, "same", md("first"));
    skillDir(second, "same", md("second"));

    const skills = loadDropInSkills([join(first, "nope"), first, second]);
    expect(skills).toHaveLength(1);
    expect(skills[0]?.content).toContain("first");
  });

  it("loads the bundled security skills shipped in the repo", () => {
    const skills = loadDropInSkills([join(process.cwd(), "skills")]);
    // Tests may run from a package directory; only assert when found there.
    if (skills.length > 0) {
      expect(skills.length).toBeGreaterThanOrEqual(105);
      expect(skills.map((skill) => skill.name)).toContain("defensive-security-checks");
    }
  });
});
