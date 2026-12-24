/**
 * completion-catalog — slash-command and skill completion for the browser.
 *
 * Commands come only from the approved `fixtures/completion-spike.json`
 * (pi's own `BUILTIN_SLASH_COMMANDS`, transcribed by the Task 0 spike gate);
 * no hand-maintained divergent command list exists here. Skills come from the
 * existing `discoverSkills` grammar over the agent skills root, and insert as
 * `/skill:<name> ` — pi expands the form at submit time, so the UI never
 * re-implements the expansion. Runtime-only sources pi owns (prompt
 * templates, extension commands, the resolved skill set) are invisible to
 * the daemon over herdr and are deliberately absent.
 *
 * Items are whitelisted by construction: no parser/source code, no file
 * paths, no `SkillEntry` internals reach the browser. Malformed source
 * entries are skipped; a throwing source degrades to an empty list.
 *
 * @module scripts/pi-web/completion-catalog
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { skillsDir } from "../../agent/extensions/lib/layout.js";
import { discoverSkills } from "../../agent/extensions/subagent-herdr/lib.js";

export interface CompletionItem {
	kind: "command" | "skill";
	name: string;
	description: string;
	parameterHint?: string;
	insertText: string;
}

export interface CompletionCatalogResponse {
	commands: CompletionItem[];
	skills: CompletionItem[];
}

export interface CompletionSources {
	commands(): Promise<readonly CompletionItem[]>;
	skills(): Promise<readonly CompletionItem[]>;
}

function expectedInsertText(kind: "command" | "skill", name: string): string {
	return kind === "command" ? `/${name} ` : `/skill:${name} `;
}

function isCompletionItem(value: unknown, kind: "command" | "skill"): value is CompletionItem {
	if (!value || typeof value !== "object") return false;
	const item = value as Record<string, unknown>;
	if (item.kind !== kind) return false;
	if (typeof item.name !== "string" || !item.name) return false;
	if (typeof item.description !== "string") return false;
	if (item.insertText !== expectedInsertText(kind, item.name)) return false;
	if (item.parameterHint !== undefined && typeof item.parameterHint !== "string") return false;
	return true;
}

async function safeList(source: () => Promise<readonly CompletionItem[]>, kind: "command" | "skill"): Promise<CompletionItem[]> {
	let raw: readonly CompletionItem[];
	try {
		raw = await source();
	} catch {
		return [];
	}
	const out: CompletionItem[] = [];
	for (const entry of raw ?? []) {
		if (isCompletionItem(entry, kind)) {
			out.push({
				kind,
				name: entry.name,
				description: entry.description,
				...(entry.parameterHint ? { parameterHint: entry.parameterHint } : {}),
				insertText: expectedInsertText(kind, entry.name),
			});
		}
	}
	return out;
}

export async function readCompletionCatalog(sources: CompletionSources): Promise<CompletionCatalogResponse> {
	const [commands, skills] = await Promise.all([
		safeList(() => sources.commands(), "command"),
		safeList(() => sources.skills(), "skill"),
	]);
	return { commands, skills };
}

/**
 * The approved spike fixture's command metadata, validated per entry.
 * Each raw entry is validated independently: a non-object entry, a bad
 * `name`/`description`, or a present non-string `argumentHint` skips only
 * that entry, and `insertText` is reconstructed from `name` as `/<name> `.
 */
export function parseApprovedCommands(raw: unknown): CompletionItem[] {
	if (!raw || typeof raw !== "object") return [];
	const source = (raw as Record<string, unknown>).commandMetadataSource;
	if (!source || typeof source !== "object") return [];
	const commands = (source as Record<string, unknown>).commands;
	if (!Array.isArray(commands)) return [];
	const out: CompletionItem[] = [];
	for (const entry of commands) {
		if (!entry || typeof entry !== "object") continue;
		const e = entry as Record<string, unknown>;
		if (typeof e.name !== "string" || !e.name || typeof e.description !== "string") continue;
		if (e.argumentHint !== undefined && typeof e.argumentHint !== "string") continue;
		out.push({
			kind: "command",
			name: e.name,
			description: e.description,
			...(typeof e.argumentHint === "string" && e.argumentHint ? { parameterHint: e.argumentHint } : {}),
			insertText: `/${e.name} `,
		});
	}
	return out;
}

function approvedCommands(): readonly CompletionItem[] {
	return parseApprovedCommands(JSON.parse(readFileSync(fileURLToPath(new URL("fixtures/completion-spike.json", import.meta.url)), "utf8")));
}

/**
 * The real sources: the approved spike fixture for commands, and the
 * existing `discoverSkills` grammar for skills. Only `name` and
 * `description` leave the skill reader — `dir`/`path` stay server-side.
 */
export function createCompletionSources(): CompletionSources {
	return {
		commands: async () => approvedCommands(),
		skills: async () => {
			const entries = await discoverSkills(skillsDir());
			const seen = new Set<string>();
			const out: CompletionItem[] = [];
			for (const entry of entries) {
				if (!entry.name || seen.has(entry.name)) continue;
				seen.add(entry.name);
				out.push({ kind: "skill", name: entry.name, description: entry.description, insertText: `/skill:${entry.name} ` });
			}
			return out;
		},
	};
}
