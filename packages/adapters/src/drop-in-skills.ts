import { type Dirent, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseSkillMd } from "@argo/core";

/**
 * Drop-in Agent Skills: a folder containing SKILL.md dropped into a skills
 * directory is discovered on next load — no code change, no DB row.
 *
 * Directories, highest priority first:
 * - $ARGO_SKILLS_DIR, or /data/skills (the appdata volume) when unset.
 *   Skills dropped here survive image deploys and box handovers.
 * - the bundled `skills/` directory shipped in the app image (found by
 *   walking up from the working directory), so a fresh deploy already
 *   carries the bundled set without seeding the data volume.
 */

export type DropInSkill = {
  name: string;
  description: string;
  content: string;
  files: Record<string, string>;
};

const MAX_SKILL_CONTENT_CHARS = 100_000;

function bundledSkillsDir(start: string): string | undefined {
  let dir = resolve(start);
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = join(dir, "skills");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

export function dropInSkillDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs = [env.ARGO_SKILLS_DIR?.trim() || "/data/skills"];
  const bundled = bundledSkillsDir(process.cwd());
  if (bundled && !dirs.includes(bundled)) dirs.push(bundled);
  return dirs;
}

function loadFromDir(dir: string): DropInSkill[] {
  if (!existsSync(dir)) return [];
  const skills: DropInSkill[] = [];
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillDir = join(dir, entry.name);
    const skillPath = join(skillDir, "SKILL.md");
    if (!existsSync(skillPath)) continue;
    try {
      const content = readFileSync(skillPath, "utf8");
      if (content.length > MAX_SKILL_CONTENT_CHARS) continue;
      const parsed = parseSkillMd(content);
      // A broken drop-in never breaks the catalog.
      if ("error" in parsed) continue;
      const files: Record<string, string> = {};
      for (const file of readdirSync(skillDir)) {
        if (file !== "SKILL.md" && file.endsWith(".md")) {
          files[file] = readFileSync(join(skillDir, file), "utf8");
        }
      }
      skills.push({ name: parsed.name, description: parsed.description, content, files });
    } catch {}
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

let cache: { key: string; skills: DropInSkill[] } | undefined;

/** Load drop-in skills from the given directories (first directory wins on name clashes). */
export function loadDropInSkills(dirs: string[] = dropInSkillDirs()): DropInSkill[] {
  const key = dirs
    .map((dir) => {
      try {
        return `${dir}:${statSync(dir).mtimeMs}`;
      } catch {
        return `${dir}:missing`;
      }
    })
    .join("|");
  if (cache?.key === key) return cache.skills;
  const seen = new Set<string>();
  const skills: DropInSkill[] = [];
  for (const dir of dirs) {
    for (const skill of loadFromDir(dir)) {
      const name = skill.name.toLowerCase();
      if (seen.has(name)) continue;
      seen.add(name);
      skills.push(skill);
    }
  }
  cache = { key, skills };
  return skills;
}
