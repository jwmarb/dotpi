/**
 * Where skills live on disk — the single owner of the skills-tree *layout*.
 *
 * `agent/skills/` is a flat library (`skills/<skill>/SKILL.md`), and this module
 * is the one place that knows how to find a skill in it. The walker is generic,
 * so other roots — such as a project's `.pi/skills/` — may nest and still be
 * found.
 *
 * It exists because the alternative already bit this repo once. Three readers
 * each did their own one-level `readdir` of `agent/skills/`:
 *
 *   - `loadSkillToolOwners` (`skill-activation.ts`) — tool gating
 *   - `discoverSkillAgents` (`agents.ts`) — skill-shipped subagents
 *   - `discoverSkills` (`subagent-herdr/lib.ts`) — the `skills:` key
 *
 * A one-level scan breaks all three **silently**. pi's own loader recurses
 * (`dist/core/skills.js`), so a nested skill still appears in the catalogue and
 * still loads when invoked — but a one-level reader never sees its frontmatter,
 * so its `tools:` is never registered and its `agents/` never found. Measured,
 * not assumed: pointing the old readers at a nested fixture returned
 * `tool owners: []` and `skill agents: []` with no error raised.
 *
 * The discovery rule mirrors pi's exactly, because two different answers to
 * "what is a skill directory" is the same drift the one-parser-per-format rule
 * forbids: **a directory containing `SKILL.md` is a skill root and is not
 * descended into**; anything else is a container to recurse through.
 *
 * Pure module: `node:fs/promises` + `node:path` only, no pi import (the `lib/`
 * rule), so extension top-level code can import it.
 *
 * @module extensions/lib/skill-tree
 */
import { readdir as fsReaddir } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** The filename that marks a directory as a skill root. */
const SKILL_FILE = "SKILL.md";

/**
 * How deep to search below the skills directory.
 *
 * One level covers the flat `<skill>/` library, with room for nesting in
 * other roots.
 * The cap is a safety rail, not a feature: `readdir` follows symlinks, and a
 * link pointing at an ancestor would otherwise recurse until the process died.
 * A skill buried deeper than this is simply not found — which the live-tree test
 * (`skill-catalogue.test.ts`) turns into a failure rather than a mystery.
 */
const MAX_DEPTH = 4;

/** A skill located on disk. */
export interface SkillLocation {
  /**
   * The skill directory's own name — `technical-analysis`, never a parent
   * path.
   *
   * This is the skill's *identity*: the string the `skills:` frontmatter key
   * names, that `skillDirFromPath` derives from a loaded path, and that the tool
   * gate matches on. Keeping it independent of where the skill sits below the
   * root is what makes moving a skill a pure move with no edits anywhere else.
   */
  dir: string;
  /** Absolute path to the skill's `SKILL.md`. */
  path: string;
  /** Absolute path to the skill's directory (the parent of `SKILL.md`). */
  root: string;
}

/**
 * Finds every skill under `skillsDirPath`, at any supported depth.
 *
 * Failure behaviour is part of the contract, and matches the readers that call
 * it: an unreadable directory yields no skills from that branch rather than
 * throwing, so one bad subtree costs only itself. A missing skills directory
 * yields `[]`.
 *
 * @param skillsDirPath - Absolute path to the skills library.
 * @param readdir - Injectable lister. Takes the same
 *        `(path) => Promise<string[]>` shape the existing callers already
 *        inject, which is why directories are detected by *listing* an entry
 *        rather than by `stat`: a plain file simply fails to list and is
 *        skipped. Tests pass a fake; the extensions use fs.
 * @returns Skills sorted by identity, so callers get a stable order and
 *          first-wins tie-breaks stay deterministic.
 */
export async function findSkills(
  skillsDirPath: string,
  readdir?: (p: string) => Promise<string[]>,
): Promise<SkillLocation[]> {
  const rd = readdir ?? ((p: string) => fsReaddir(p));
  const out: SkillLocation[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) return;
    let entries: string[];
    try {
      entries = await rd(dir);
    } catch {
      return; // not a directory, or unreadable: this branch yields nothing
    }

    // pi's rule: a SKILL.md makes this a skill root, and its contents are not
    // searched. Without the early return, a reference doc named SKILL.md inside
    // a skill would register as a second skill shadowing its own parent.
    if (entries.includes(SKILL_FILE)) {
      const rel = relative(skillsDirPath, dir);
      const segments = rel.split(sep).filter(Boolean);
      out.push({
        dir: segments[segments.length - 1] ?? "",
        path: join(dir, SKILL_FILE),
        root: dir,
      });
      return;
    }

    for (const entry of entries.sort()) {
      // Mirrors pi: dotfiles are config, node_modules is a dependency tree, and
      // scanning either is how a skills scan becomes a disk crawl.
      if (entry.startsWith(".") || entry === "node_modules") continue;
      await walk(join(dir, entry), depth + 1);
    }
  }

  await walk(skillsDirPath, 0);
  // A skill at the root itself yields dir "" — drop it rather than letting an
  // empty identity match an empty `skills:` entry.
  return out.filter((s) => s.dir !== "").sort((a, b) => a.dir.localeCompare(b.dir));
}

/**
 * Finds every skill under an ordered list of skills roots, highest precedence
 * first.
 *
 * The list is the project-layer shape (`project-layer.ts`'s
 * `ResourceRoots.skillsDirs`): a project skills dir before the profile's.
 * Skills are identified by directory name (the {@link SkillLocation.dir}
 * rule in this module's header), and the FIRST root to claim a name wins: a
 * project skill fully shadows the same-named profile skill — its `SKILL.md`,
 * its `agents/`, its `tools:` — the way pi's own project-before-user order
 * does.
 *
 * A missing or unreadable root costs only that branch, exactly as
 * {@link findSkills} does; the remaining roots are still walked.
 *
 * @param dirs - Skills roots, highest precedence first.
 * @param readdir - Injectable lister, forwarded to {@link findSkills}.
 * @returns The union of the roots' skills, deduplicated by skill directory
 *          name with the first root winning, sorted by identity.
 */
export async function findSkillsIn(
  dirs: readonly string[],
  readdir?: (p: string) => Promise<string[]>,
): Promise<SkillLocation[]> {
  const seen = new Set<string>();
  const out: SkillLocation[] = [];
  for (const dir of dirs) {
    for (const skill of await findSkills(dir, readdir)) {
      if (seen.has(skill.dir)) continue; // first root wins the name
      seen.add(skill.dir);
      out.push(skill);
    }
  }
  return out.sort((a, b) => a.dir.localeCompare(b.dir));
}

/**
 * True when `p` is `root` itself or nested under it, honoring the separator:
 * `/a/bc` is NOT under `/a/b`. Pure string logic — no `realpath`, so a caller
 * that needs identity compares realpaths first and passes the resolved forms.
 *
 * @param root - The root to test against.
 * @param p - The path to test.
 */
export function isUnder(root: string, p: string): boolean {
  return p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
}
