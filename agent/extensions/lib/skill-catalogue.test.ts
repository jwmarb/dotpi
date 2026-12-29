/**
 * Live-tree invariants for the flat skills library.
 *
 * Every other skill test uses a tmpdir fixture, which is the right default: a
 * unit test that depends on the real `agent/skills/` is a test that breaks when
 * you add a skill. This file deliberately does the opposite, because the failure
 * mode that motivated it is invisible to fixtures.
 *
 * `agent/skills/` is flat — `skills/<skill>/SKILL.md` — and the shared walker
 * in `skill-tree.ts` finds skills at any depth, so the three readers below
 * (`loadSkillToolOwners`, `discoverSkillAgents`, `discoverSkills`) all see the
 * same tree pi's own loader recurses into (`dist/core/skills.js`). A reader
 * that scanned only one level would break *silently*: pi would still show the
 * skill in the catalogue and still load it by hand, while its tooling — a
 * `trade_journal` that is never offered, an `agents/` directory that is never
 * found — disappeared with no error. The skill would simply stop working, and
 * the first symptom would be a model that cannot explain why its tool is
 * missing.
 *
 * So these tests assert reachability against the tree as it actually is on
 * disk. They are intentionally count-free where a count would rot: the
 * assertions are "every SKILL.md on disk is reachable by every reader" and
 * "every skill shipping agents/ still yields them", not "there are 37 skills".
 *
 * Run from the repo root: `bun test agent/extensions/lib/skill-catalogue.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, existsSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";

import { discoverSkillAgents } from "./agents.js";
import { skillsDir } from "./layout.js";
import { loadSkillToolOwners, skillDirFromPath } from "./skill-activation.js";

const SKILLS = skillsDir();

/**
 * Every `SKILL.md` under `agent/skills/`, at any depth.
 *
 * Mirrors pi's own rule (`loadSkillsFromDirInternal`): a directory holding a
 * `SKILL.md` is a skill root and is not descended into, so a reference doc that
 * happens to be named `SKILL.md` inside a skill cannot register as a second
 * skill. Walking the real tree rather than globbing a fixed depth is what lets
 * these tests outlive another reorganization.
 */
function findSkillRoots(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true });
  if (entries.some((e) => e.name === "SKILL.md" && !e.isDirectory())) {
    return [join(dir, "SKILL.md")];
  }
  const out: string[] = [];
  for (const e of entries) {
    if (e.name.startsWith(".") || e.name === "node_modules") continue;
    const full = join(dir, e.name);
    let isDir = e.isDirectory();
    if (e.isSymbolicLink()) {
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
    }
    if (isDir) out.push(...findSkillRoots(full));
  }
  return out;
}

const skillFiles = findSkillRoots(SKILLS);
/** Skill directory names — the identity `skills:` and the gate both match on. */
const skillNames = skillFiles.map((f) => basename(dirname(f)));

describe("the skills library on disk", () => {
  test("is non-empty, so a broken path cannot make every assertion below vacuous", () => {
    // Without this, a typo'd skillsDir() would make the whole file pass green
    // against zero skills — the exact failure these tests exist to catch.
    expect(skillFiles.length).toBeGreaterThan(20);
  });

  test("gives every skill a unique directory name", () => {
    // The directory name is the identity, so two skills sharing one means the
    // `skills:` key and the tool gate silently address only whichever wins.
    const dupes = skillNames.filter((n, i) => skillNames.indexOf(n) !== i);
    expect(dupes).toEqual([]);
  });

  test("keeps every skill directory name a valid pi skill name", () => {
    // pi validates with /^[a-z0-9-]+$/ (dist/core/skills.js) and warns rather
    // than failing, so an underscore or capital degrades to a diagnostic nobody
    // reads. A rename pass is exactly when this slips.
    const bad = skillNames.filter((n) => !/^[a-z0-9-]+$/.test(n));
    expect(bad).toEqual([]);
  });
});

describe("reader reachability (the silent-loss guard)", () => {
  test("the tool-owner gate sees every skill that declares a tool", async () => {
    // loadSkillToolOwners must reach the same SKILL.md set pi does. If it only
    // scans one level, a nested skill's `tools:` is never registered and its
    // tool is offered unconditionally (or never gated) with no error at all.
    const owners = await loadSkillToolOwners(SKILLS);

    // Read frontmatter directly to find who *should* be in the map.
    const expected = new Set<string>();
    for (const f of skillFiles) {
      const text = await Bun.file(f).text();
      const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
      if (fm && /^tools:\s*\S/m.test(fm)) expected.add(basename(dirname(f)));
    }

    const reached = new Set(owners.values());
    for (const skill of expected) {
      expect(reached.has(skill)).toBe(true);
    }
  });

  test("the trade_journal gate still resolves to its owning skill", async () => {
    // The one concrete tool-owning skill in the repo, and the only one whose
    // breakage is user-visible as "my journal tool vanished".
    const owners = await loadSkillToolOwners(SKILLS);
    const owner = owners.get("trade_journal");
    expect(owner).toBeDefined();
    expect(skillNames).toContain(owner!);
  });

  test("every skill shipping agent definitions still yields them", async () => {
    // Gate on `agents/*.md`, not on the existence of `agents/`: 23 of the 24
    // agents/ directories here hold only `openai.yaml` (optional presentation
    // metadata) and define no agent at all. Asserting on the directory would
    // demand agents from skills that ship none — the test would fail on a
    // perfectly healthy tree, which is how a guard gets deleted instead of
    // fixed. Today `technical-analysis` is the only real provider.
    const withAgents = skillFiles
      .map((f) => dirname(f))
      .filter((d) => {
        const dir = join(d, "agents");
        if (!existsSync(dir)) return false;
        return readdirSync(dir).some((e) => e.endsWith(".md"));
      })
      .map((d) => basename(d));
    expect(withAgents.length).toBeGreaterThan(0);

    const discovered = await discoverSkillAgents(SKILLS);
    const covered = new Set(discovered.map((a) => a.skill));
    for (const skill of withAgents) {
      expect(covered.has(skill)).toBe(true);
    }
  });

  test("restricting discovery to one skill matches its directory name", async () => {
    // The `only` filter matches on the skill's directory name, not its path.
    // If that identity changed, `skills: technical-analysis` would resolve to
    // nothing while looking perfectly correct in the agent file.
    const target = skillFiles
      .map((f) => dirname(f))
      .filter((d) => {
        const dir = join(d, "agents");
        return existsSync(dir) && readdirSync(dir).some((e) => e.endsWith(".md"));
      })
      .map((d) => basename(d))[0];
    expect(target).toBeDefined();

    const agents = await discoverSkillAgents(SKILLS, [target]);
    expect(agents.length).toBeGreaterThan(0);
    expect(new Set(agents.map((a) => a.skill))).toEqual(new Set([target]));
  });

  test("activation keys a SKILL.md path to its directory name", async () => {
    // A `/skill:x` invocation and a read_skill both route through
    // skillDirFromPath. Returning anything but the directory name would
    // activate the wrong thing for every skill at once.
    for (const f of skillFiles) {
      expect(skillDirFromPath(f)).toBe(basename(dirname(f)));
    }
  });
});

describe("flat layout", () => {
  test("every skill sits directly under the library root", () => {
    // The library is flat: every SKILL.md is `<skill>/SKILL.md`, exactly two
    // segments below the skills root. The separator is the platform's: a
    // hardcoded "/" split would call every Windows path one segment and
    // report the whole tree as non-flat.
    const notFlat = skillFiles.filter((f) => relative(SKILLS, f).split(sep).length !== 2);
    expect(notFlat).toEqual([]);
  });
});
