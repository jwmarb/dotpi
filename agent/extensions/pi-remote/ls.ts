/**
 * Pure `ls` result formatting (planner step 5).
 *
 * `formatLsEntries` is the remote counterpart of pi's successful-metadata
 * path in `dist/core/tools/ls.js`: it sorts a copy of the entries
 * case-insensitively, suffixes directories with `/` from the supplied
 * `isDir`, includes dotfiles, caps the entry count, and byte-truncates the
 * joined output with pi's notices. It performs no I/O and never stats an
 * entry — the entries already carry the metadata — and it imports no
 * operations adapter. The entry cap follows pi 1.10/1.11: floor the
 * requested limit and clamp it to at least one entry.
 *
 * @module extensions/pi-remote/ls
 */
import {
	DEFAULT_MAX_BYTES,
	formatSize,
	truncateHead,
	type AgentToolResult,
	type LsToolDetails,
} from "@earendil-works/pi-coding-agent";

import type { ReaddirEntry } from "../lib/remote-protocol.js";

const DEFAULT_LIMIT = 500;

/**
 * Format already-read directory entries exactly as pi's `ls` does.
 *
 * The input array is copied before sorting, so it is never mutated, and
 * every entry is kept: a metadata miss cannot drop an entry here because
 * `isDir` travels with it. `entryLimitReached` is set only when an entry
 * beyond `limit` (default {@link DEFAULT_LIMIT}) was seen, so a listing
 * with exactly `limit` entries carries no notice.
 */
export function formatLsEntries(
	entries: readonly ReaddirEntry[],
	limit: number | undefined,
): AgentToolResult<LsToolDetails | undefined> {
	// A non-finite limit (NaN, ±Infinity) is not a cap: treat it as no
	// limit requested, i.e. the default, then floor and clamp finite
	// values to at least one entry (a NaN would otherwise slip past
	// `results.length >= effectiveLimit` and disable the cap entirely).
	const effectiveLimit = Math.max(1, Math.floor(limit !== undefined && Number.isFinite(limit) ? limit : DEFAULT_LIMIT));
	// Sort alphabetically, case-insensitive — on a copy, never the input.
	const sorted = [...entries].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
	const results: string[] = [];
	let entryLimitReached = false;
	for (const entry of sorted) {
		if (results.length >= effectiveLimit) {
			entryLimitReached = true;
			break;
		}
		results.push(entry.name + (entry.isDir ? "/" : ""));
	}
	if (results.length === 0) {
		return { content: [{ type: "text", text: "(empty directory)" }], details: undefined };
	}
	const rawOutput = results.join("\n");
	// Apply byte truncation. There is no separate line limit because entry count is already capped.
	const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
	let output = truncation.content;
	const details: LsToolDetails = {};
	// Build actionable notices for truncation and entry limits.
	const notices: string[] = [];
	if (entryLimitReached) {
		notices.push(`${effectiveLimit} entries limit reached. Use limit=${effectiveLimit * 2} for more`);
		details.entryLimitReached = effectiveLimit;
	}
	if (truncation.truncated) {
		notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
		details.truncation = truncation;
	}
	if (notices.length > 0) {
		output += `\n\n[${notices.join(". ")}]`;
	}
	return {
		content: [{ type: "text", text: output }],
		details: Object.keys(details).length > 0 ? details : undefined,
	};
}
