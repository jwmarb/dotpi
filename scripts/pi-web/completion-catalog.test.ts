/**
 * Tests for scripts/pi-web/completion-catalog.ts — slash/skill completion.
 *
 * Commands come only from the approved `fixtures/completion-spike.json`
 * (pi's own `BUILTIN_SLASH_COMMANDS`); skills come from the existing
 * `discoverSkills` grammar and insert as `/skill:<name> `. Malformed source
 * entries are skipped, and the browser receives no parser/source code.
 *
 * Run from the repo root: `bun test scripts/pi-web/completion-catalog.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createCompletionSources, parseApprovedCommands, readCompletionCatalog, type CompletionItem, type CompletionSources } from "./completion-catalog.js";

const spike = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "completion-spike.json"), "utf8")) as {
	commandMetadataSource: { commands: Array<{ name: string; description: string; argumentHint?: string }> };
};

function fixtureSources(): CompletionSources {
	return {
		commands: async () =>
			spike.commandMetadataSource.commands.map(
				(c): CompletionItem => ({
					kind: "command",
					name: c.name,
					description: c.description,
					...(c.argumentHint ? { parameterHint: c.argumentHint } : {}),
					insertText: `/${c.name} `,
				}),
			),
		skills: async () => [
			{ kind: "skill", name: "test-driven-development", description: "Use when implementing any feature or bugfix", insertText: "/skill:test-driven-development " },
			{ kind: "skill", name: "brainstorming", description: "You MUST use this before any creative work", insertText: "/skill:brainstorming " },
		],
	};
}

describe("readCompletionCatalog", () => {
	test("the approved fixture returns commands and skills with exact insertText and descriptions", async () => {
		const res = await readCompletionCatalog(fixtureSources());
		expect(res.commands).toHaveLength(24);
		expect(res.commands[0]).toEqual({ kind: "command", name: "settings", description: "Open settings menu", insertText: "/settings " });
		expect(res.commands[1]).toEqual({ kind: "command", name: "model", description: "Select model (opens selector UI)", parameterHint: "<provider/model>", insertText: "/model " });
		expect(res.commands.at(-1)).toEqual({ kind: "command", name: "quit", description: "Quit pi", insertText: "/quit " });
		expect(res.skills).toEqual([
			{ kind: "skill", name: "test-driven-development", description: "Use when implementing any feature or bugfix", insertText: "/skill:test-driven-development " },
			{ kind: "skill", name: "brainstorming", description: "You MUST use this before any creative work", insertText: "/skill:brainstorming " },
		]);
	});

	test("malformed source entries are skipped, valid ones survive", async () => {
		const res = await readCompletionCatalog({
			commands: async () =>
				[
					{ kind: "command", name: "model", description: "Select model", insertText: "/model " },
					{ kind: "skill", name: "wrong-kind", description: "x", insertText: "/skill:wrong-kind " },
					{ kind: "command", name: "", description: "empty name", insertText: "/ " },
					{ kind: "command", name: "no-insert", description: "missing insertText" },
					{ kind: "command", name: 42, description: "bad name", insertText: "/42 " },
					{ kind: "command", name: "no-desc", description: 7, insertText: "/no-desc " },
					null,
					"junk",
				] as never,
			skills: async () =>
				[
					{ kind: "skill", name: "ok", description: "fine", insertText: "/skill:ok " },
					{ kind: "command", name: "wrong-kind", description: "x", insertText: "/wrong-kind " },
				] as never,
		});
		expect(res.commands).toEqual([{ kind: "command", name: "model", description: "Select model", insertText: "/model " }]);
		expect(res.skills).toEqual([{ kind: "skill", name: "ok", description: "fine", insertText: "/skill:ok " }]);
	});

	test("mismatched insertText grammar is skipped, valid siblings survive", async () => {
		const res = await readCompletionCatalog({
			commands: async () =>
				[
					{ kind: "command", name: "model", description: "Select model", insertText: "/skill:model " },
					{ kind: "command", name: "model", description: "Select model", insertText: "/model " },
					{ kind: "command", name: "tree", description: "Navigate", insertText: "/tree" },
					{ kind: "command", name: "thinking", description: "Set level", insertText: "/other " },
					{ kind: "command", name: "no-hint", description: "x", parameterHint: 42, insertText: "/no-hint " },
				] as never,
			skills: async () =>
				[
					{ kind: "skill", name: "foo", description: "command form", insertText: "/foo " },
					{ kind: "skill", name: "foo", description: "ok", insertText: "/skill:foo " },
					{ kind: "skill", name: "bar", description: "no trailing space", insertText: "/skill:bar" },
					{ kind: "skill", name: "baz", description: "wrong name", insertText: "/skill:other " },
				] as never,
		});
		expect(res.commands).toEqual([{ kind: "command", name: "model", description: "Select model", insertText: "/model " }]);
		expect(res.skills).toEqual([{ kind: "skill", name: "foo", description: "ok", insertText: "/skill:foo " }]);
	});

	test("a throwing source degrades to an empty list, not a crash", async () => {
		const res = await readCompletionCatalog({
			commands: async () => {
				throw new Error("fixture unreadable");
			},
			skills: async () => [{ kind: "skill", name: "ok", description: "fine", insertText: "/skill:ok " }],
		});
		expect(res.commands).toEqual([]);
		expect(res.skills).toHaveLength(1);
	});

	test("the browser receives no parser/source code or file paths", async () => {
		const res = await readCompletionCatalog(fixtureSources());
		const json = JSON.stringify(res);
		for (const forbidden of ["discoverSkills", "frontmatterOf", "SKILL.md", "completion-spike", "import.meta", "filePath", "baseDir"]) {
			expect(json).not.toContain(forbidden);
		}
		// Items carry only the whitelisted keys.
		for (const item of [...res.commands, ...res.skills]) {
			expect(Object.keys(item).sort()).toEqual(["description", "insertText", "kind", "name", ...(item.parameterHint ? ["parameterHint"] : [])].sort());
		}
	});
});

describe("createCompletionSources — approved sources only", () => {
	test("commands() reads the approved spike fixture, not a hardcoded list", async () => {
		const commands = await createCompletionSources().commands();
		expect(commands).toHaveLength(spike.commandMetadataSource.commands.length);
		expect(commands[0]).toEqual({ kind: "command", name: "settings", description: "Open settings menu", insertText: "/settings " });
		expect(commands.find((c) => c.name === "model")).toEqual({
			kind: "command",
			name: "model",
			description: "Select model (opens selector UI)",
			parameterHint: "<provider/model>",
			insertText: "/model ",
		});
		expect(commands.every((c) => c.kind === "command" && c.insertText === `/${c.name} `)).toBe(true);
	});

	test("skills() uses the discoverSkills grammar and inserts /skill:<name> ", async () => {
		// An agent dir with no skills root yields an empty, well-formed list.
		const saved = process.env.PI_CODING_AGENT_DIR;
		const { mkdtempSync, rmSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const dir = mkdtempSync(join(tmpdir(), "pi-web-completion-"));
		try {
			process.env.PI_CODING_AGENT_DIR = dir;
			expect(await createCompletionSources().skills()).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
			if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = saved;
		}
	});
});

describe("parseApprovedCommands — per-entry raw validation", () => {
	test("null and malformed raw siblings are skipped, valid commands survive", () => {
		const out = parseApprovedCommands({
			commandMetadataSource: {
				commands: [
					null,
					"junk",
					42,
					{ name: "settings", description: "Open settings menu" },
					{ name: 42, description: "bad name" },
					{ name: "", description: "empty name" },
					{ name: "no-desc", description: 7 },
					{ name: "model", description: "Select model", argumentHint: "<provider/model>" },
				],
			},
		});
		expect(out).toEqual([
			{ kind: "command", name: "settings", description: "Open settings menu", insertText: "/settings " },
			{ kind: "command", name: "model", description: "Select model", parameterHint: "<provider/model>", insertText: "/model " },
		]);
	});

	test("a non-string argumentHint rejects only that entry, valid siblings survive", () => {
		const out = parseApprovedCommands({
			commandMetadataSource: {
				commands: [
					{ name: "model", description: "Select model", argumentHint: 42 },
					{ name: "thinking", description: "Set level", argumentHint: null },
					{ name: "tree", description: "Navigate" },
					{ name: "login", description: "Configure provider authentication", argumentHint: "<provider>" },
				],
			},
		});
		expect(out).toEqual([
			{ kind: "command", name: "tree", description: "Navigate", insertText: "/tree " },
			{ kind: "command", name: "login", description: "Configure provider authentication", parameterHint: "<provider>", insertText: "/login " },
		]);
	});

	test("missing or non-array command metadata yields an empty list", () => {
		expect(parseApprovedCommands(null)).toEqual([]);
		expect(parseApprovedCommands({})).toEqual([]);
		expect(parseApprovedCommands({ commandMetadataSource: { commands: "nope" } })).toEqual([]);
	});
});
