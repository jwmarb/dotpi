#!/usr/bin/env bun
/**
 * pi-web spike 4 — D6 questionnaire keymap, measured on a live `blocked` pane.
 *
 *     bun scripts/pi-web-probe-keys.ts [--only=C1,C2,...] [--socket-trials N]
 *
 * Drives `agent/extensions/ask-user.ts` (the `questionnaire` tool) through the
 * canonicalisation program D6 proposes (`Up`×opts.length normalise, `Down`×index
 * target, Enter submit), and proves every case from the resulting `toolResult`
 * in the session JSONL — never from a send-keys `ok` (spike §Headline: Enters
 * are dropped stochastically and `ok` is never proof of delivery).
 *
 * Cases (each opens a fresh questionnaire by prompting a throwaway pi):
 *   C1   single-question, option tap          → toolResult "user selected: …"
 *   C1b  DUPLICATE RE-SEND of an answered program (blind retry, gate off)
 *   C2   multi-question (3) + Submit-tab gate; SIMULATED dropped final Enter
 *        (gate timeout, state intact, Enter-only recovery)
 *   C3   allowOther free text via pane.send_text → toolResult "user wrote: …"
 *   C4   cancel: Escape → toolResult "User cancelled…"
 *   C5   key program sent while the pane is NOT blocked (idle composer)
 *   C6   blind extra Enter = "send to the next tab" corruption, proven
 *   C7   deterministic PARTIAL delivery (one Enter omitted mid-program, 2q)
 *   C8   STOCHASTIC partial delivery: the whole program in ONE socket
 *        pane.send_keys call, N trials (§4.7: arrows land, Enter drops)
 *
 * Verification channels, in order of authority:
 *   1. the session JSONL `toolResult` for the pending toolCallId (ground truth);
 *   2. `herdr pane read --source visible --format text` (mid-program TUI oracle:
 *      prompt marker, "> n. Label" selection, "Ready to submit" / "Press Enter");
 *   3. agent_status (blocked → working → idle) via socket `agent.get`.
 *
 * SAFETY: creates exactly one tab labelled `pi-web-keys` (cwd = TEMP, so the
 * launch never touches the repo tree) and closes it in `finally`; touches only
 * that pane; md5-compares agent/trust.json before/after the `--approve` launch;
 * never writes to any session JSONL.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";

// ---------------------------------------------------------------------------
// Frozen pacing constants (candidates — this probe exists to confirm them)
// ---------------------------------------------------------------------------
const SETTLE_MS = 8_000; // stage → first Enter (spike §Headline: launch race)
const ENTER_ATTEMPTS = 4; // CLI Enters per prompt, verify-and-stop
const ENTER_SPACING_MS = 2_000;
const KEY_GAP_MS = 350; // between single-key CLI taps inside one program
const GATE_MS = 30_000; // toolResult proof window after a completing Enter
const OPEN_MS = 180_000; // prompt → pending questionnaire toolCall in the JSONL
const IDLE_MS = 150_000; // cleanup: case end → agent idle again
const LATE_CONFIRM_MS = 20_000; // after the last Enter: window for a LATE turn start (C1/C2/C7: Enter #4 landed, the turn started seconds later)

const pipeName = `\\\\.\\pipe\\${process.env.HERDR_SOCKET_PATH ?? ""}`;
const ONLY = (process.argv.find((a) => a.startsWith("--only="))?.split("=")[1] ?? "")
	.split(",")
	.map((s) => s.trim().toLowerCase())
	.filter(Boolean);
const SOCKET_TRIALS = Number(process.argv.find((a) => a.startsWith("--socket-trials="))?.split("=")[1] ?? 4);
const TRUST_PATH = "C:\\Users\\diept\\.pi\\agent\\trust.json";

const T0 = Date.now();
const ms = (): number => Date.now() - T0;
const sleep = (w: number): Promise<void> => new Promise((r) => setTimeout(r, w));
const log = (s: string): void => console.log(`[t+${Math.round(ms() / 1000)}s] ${s}`);

function pick(name: string): boolean {
	return ONLY.length === 0 || ONLY.includes(name.toLowerCase());
}

// ---------------------------------------------------------------------------
// herdr plumbing (socket one-shot RPC + CLI), same shapes as probe-stop.ts
// ---------------------------------------------------------------------------
function cli(args: string[], timeoutMs = 30_000): string {
	try {
		return execFileSync("herdr", args, { encoding: "utf8", timeout: timeoutMs });
	} catch (e) {
		return (e as { stdout?: string }).stdout ?? "";
	}
}

function call(method: string, params: Record<string, unknown>, timeoutMs = 25_000): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const sock = net.connect(pipeName);
		let buf = "";
		const timer = setTimeout(() => {
			sock.destroy();
			reject(new Error(`${method} TIMEOUT`));
		}, timeoutMs);
		sock.once("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		sock.on("data", (chunk: Buffer) => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl < 0) return;
			clearTimeout(timer);
			sock.destroy();
			try {
				const parsed = JSON.parse(buf.slice(0, nl)) as { result?: Record<string, unknown>; error?: { code?: string } };
				if (parsed.error) reject(new Error(`${method}: ${parsed.error.code}`));
				else resolve(parsed.result ?? {});
			} catch (e) {
				reject(e as Error);
			}
		});
		sock.once("connect", () => sock.write(JSON.stringify({ id: "k-1", method, params }) + "\n"));
	});
}

/** Reply code of a CLI call: "ok", an error code, or "parse?". */
function replyCode(out: string): string {
	try {
		const p = JSON.parse(out.trim()) as { result?: { type?: string }; error?: { code?: string } };
		return p.result?.type ?? p.error?.code ?? "parse?";
	} catch {
		return "parse?";
	}
}

async function status(pane: string): Promise<string> {
	try {
		const res = await call("agent.get", { target: pane }, 10_000);
		return String((res.agent as Record<string, unknown> | undefined)?.agent_status ?? "?");
	} catch {
		return "not_found";
	}
}

async function waitStatus(pane: string, want: string[], timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (want.includes(await status(pane))) return true;
		await sleep(500);
	}
	return false;
}

function paneRead(pane: string): string {
	return cli(["pane", "read", pane, "--source", "visible", "--format", "text"]).replace(/\r/g, "");
}

/** One keystroke per CLI call — the channel §4.7 proved lands for Enter. */
async function taps(pane: string, keys: string[], gapMs = KEY_GAP_MS): Promise<string> {
	const codes: string[] = [];
	for (const k of keys) {
		codes.push(`${k}:${replyCode(cli(["agent", "send-keys", pane, k]))}`);
		await sleep(gapMs);
	}
	return codes.join(" ");
}

// ---------------------------------------------------------------------------
// Session JSONL: the D6 ground truth (pending toolCall / matching toolResult)
// ---------------------------------------------------------------------------
interface QOption {
	value: string;
	label: string;
}
interface QQuestion {
	id: string;
	label?: string;
	prompt: string;
	options: QOption[];
	allowOther?: boolean;
}
interface Pending {
	toolCallId: string;
	questions: QQuestion[];
}

let sessionPath = "";
let sessionTriedAt = 0;

/** `agent_session.value` names a file pi creates LAZILY — resolve it on demand, cache once it exists. */
async function resolveSession(): Promise<string> {
	if (sessionPath && existsSync(sessionPath)) return sessionPath;
	if (Date.now() - sessionTriedAt < 2_000) return sessionPath;
	sessionTriedAt = Date.now();
	try {
		const a = asRecord(asRecord(await call("agent.get", { target: pane }, 8_000)).agent);
		const v = String(asRecord(a.agent_session).value ?? "");
		if (v) sessionPath = v;
	} catch {
		/* pane gone mid-run */
	}
	return sessionPath;
}
function asRecord(x: unknown): Record<string, unknown> {
	return (typeof x === "object" && x !== null ? x : {}) as Record<string, unknown>;
}

function textOf(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.map((c) => {
			const r = asRecord(c);
			return r.type === "text" ? String(r.text ?? "") : "";
		})
		.join("\n");
}

function entries(): Record<string, unknown>[] {
	if (!sessionPath || !existsSync(sessionPath)) return [];
	const out: Record<string, unknown>[] = [];
	for (const line of readFileSync(sessionPath, "utf8").split("\n")) {
		const t = line.trim();
		if (!t) continue;
		try {
			out.push(asRecord(JSON.parse(t)));
		} catch {
			/* malformed tail — skip (design: pi appends per completed message) */
		}
	}
	return out;
}

/** The newest `questionnaire` toolCall with no matching toolResult (active branch not modelled; spike panes have none). */
function findPending(): Pending | null {
	const es = entries();
	const results = new Set<string>();
	for (const e of es) {
		const m = asRecord(e.message);
		if (m.role === "toolResult" && m.toolName === "questionnaire") results.add(String(m.toolCallId ?? ""));
	}
	for (let i = es.length - 1; i >= 0; i--) {
		const m = asRecord(es[i].message);
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const part of m.content) {
			const p = asRecord(part);
			if (p.type !== "toolCall" || p.name !== "questionnaire") continue;
			const id = String(p.id ?? "");
			if (results.has(id)) continue;
			const questions = asRecord(p.arguments).questions;
			return { toolCallId: id, questions: Array.isArray(questions) ? (questions as QQuestion[]) : [] };
		}
	}
	return null;
}

function toolResultFor(toolCallId: string): string | null {
	for (const e of entries()) {
		const m = asRecord(e.message);
		if (m.role === "toolResult" && m.toolName === "questionnaire" && String(m.toolCallId ?? "") === toolCallId) {
			return textOf(m.content);
		}
	}
	return null;
}

function userSawText(marker: string): boolean {
	for (const e of entries()) {
		const m = asRecord(e.message);
		if (m.role === "user" && textOf(m.content).includes(marker)) return true;
	}
	return false;
}

/** D6 delivery proof: poll the JSONL for the matching toolResult. */
async function gate(toolCallId: string, timeoutMs = GATE_MS): Promise<{ text: string; ms: number } | null> {
	const t = Date.now();
	const deadline = t + timeoutMs;
	while (Date.now() < deadline) {
		await resolveSession();
		const text = toolResultFor(toolCallId);
		if (text !== null) return { text: text.replace(/\s+/g, " ").trim(), ms: Date.now() - t };
		await sleep(500);
	}
	return null;
}

// ---------------------------------------------------------------------------
// Prompt delivery — the §7 measured recipe, verify-and-stop
// ---------------------------------------------------------------------------
async function promptAgent(pane: string, marker: string, text: string): Promise<string> {
	// A `working` status only confirms THIS prompt if the pane was not already mid-turn
	// when it was staged. Measured (chunk 1, C2): the previous case left the pane
	// `working` with an open questionnaire, the loop confirmed on enter #1 with
	// `JSONL marker: false`, and the prompt text was never submitted — a stale status
	// is not proof. The JSONL marker is the gold standard; status is a transition.
	const pre = await status(pane);
	await call("pane.send_text", { pane_id: pane, text });
	await sleep(SETTLE_MS);
	const fresh = pre !== "working" && pre !== "blocked";
	for (let i = 1; i <= ENTER_ATTEMPTS; i++) {
		cli(["agent", "send-keys", pane, "enter"]);
		await sleep(ENTER_SPACING_MS);
		await resolveSession();
		const st = await status(pane);
		if (userSawText(marker)) return `delivered via CLI enter #${i} (JSONL marker: true, status: ${st})`;
		if (fresh && (st === "working" || st === "blocked")) return `delivered via CLI enter #${i} (status transition ${pre}→${st}; JSONL marker not yet visible)`;
		// turn start lags the landing Enter by seconds-to-tens-of-seconds — confirm before sending another
		if (fresh && (await waitStatus(pane, ["working", "blocked"], 4_000))) return `delivered via CLI enter #${i} (confirmed in 4 s late-poll, stop-on-confirm)`;
	}
	// Longer confirm window, NO re-send: a turn start that lands after the last Enter is
	// success. Re-sending here is the D6 anti-goal (a blind Enter into an answered pane
	// re-submits the prompt from composer history — measured in C1b).
	const lateDeadline = Date.now() + LATE_CONFIRM_MS;
	while (Date.now() < lateDeadline) {
		await resolveSession();
		if (userSawText(marker)) return `delivered LATE after ${ENTER_ATTEMPTS} Enters (JSONL marker appeared in the ${LATE_CONFIRM_MS / 1000} s post-loop window, nothing re-sent)`;
		if (fresh && (await waitStatus(pane, ["working", "blocked"], 1_000))) return `delivered LATE after ${ENTER_ATTEMPTS} Enters (turn start ${pre}→working landed late, in the post-loop window, nothing re-sent)`;
		await sleep(1_000);
	}
	return `NOT DELIVERED after ${ENTER_ATTEMPTS} Enters + ${LATE_CONFIRM_MS / 1000} s late-confirm (pre-status ${pre})`;
}

const QSIG = "Esc cancel"; // questionnaire help line; idle pi footer says "esc interrupt" — no collision

async function waitForQuestionnaire(pane: string, timeoutMs: number): Promise<{ via: string; screen: string } | null> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const st = await status(pane);
		const screen = paneRead(pane);
		if (st === "blocked") return { via: "agent_status=blocked", screen };
		if (screen.includes(QSIG)) return { via: `TUI text (agent_status=${st})`, screen };
		await sleep(1_000);
	}
	return null;
}

/** Prompt a fresh questionnaire, return the CALL ARGUMENTS MEASURED FROM JSONL (D6 canonicalisation source). */
async function openQuestionnaire(rec: CaseRecord, tag: string, questions: QQuestion[]): Promise<Pending | null> {
	const prompt =
		`${tag} TEST FIXTURE. Call the questionnaire tool exactly once with exactly these parameters (change nothing; keep every id, label, prompt, and option value verbatim; use no other tool): ` +
		JSON.stringify({ questions }) +
		` When the tool returns, reply with exactly DONE-${tag} and stop.`;
	rec.notes.push(`prompt: ${await promptAgent(pane, tag, prompt)}`);
	const w = await waitForQuestionnaire(pane, OPEN_MS);
	if (!w) {
		rec.notes.push("OPEN FAILED: no blocked status / questionnaire TUI seen");
		return null;
	}
	rec.notes.push(`detected via ${w.via}; status at detection: ${await status(pane)}`);
	const deadline = Date.now() + 30_000;
	for (;;) {
		await resolveSession();
		const p = findPending();
		if (p) return p;
		if (Date.now() > deadline) {
			rec.notes.push("OPEN FAILED: TUI visible but no pending toolCall in JSONL");
			return null;
		}
		await sleep(500);
	}
}

const optsLen = (q: QQuestion): number => q.options.length + (q.allowOther === false ? 0 : 1);
const normalise = (n: number): string[] => Array.from({ length: n }, () => "up");
const target = (i: number): string[] => Array.from({ length: i }, () => "down");

/** Cleanup: Esc-cancel any live questionnaire, wait out any turn the case started. */
async function ensureIdle(pane: string, rec: CaseRecord): Promise<void> {
	for (let i = 0; i < 50; i++) {
		const st = await status(pane);
		if (st === "idle" || st === "done" || st === "not_found") return;
		// The cancel arm must key on the TUI, NOT on `blocked`: across C1–C8 the open
		// questionnaire was reported `working` 9/9 times and `blocked` 0/9. Keying the
		// Escape on `blocked` leaves the questionnaire open and poisons the next case
		// (measured: chunk 1 C2, chunk 4 C7 both ended "never reached idle").
		if (st === "blocked" || paneRead(pane).includes(QSIG)) {
			rec.notes.push(`cleanup: Escape (questionnaire left open by case; status=${st})`);
			await taps(pane, ["esc"], 200);
		}
		await sleep(3_000);
	}
	rec.notes.push(`cleanup: never reached idle (last ${await status(pane)})`);
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------
interface CaseRecord {
	case: string;
	program: string;
	detection: string;
	toolResult: string | null;
	gateMs: number;
	notes: string[];
}

const records: CaseRecord[] = [];
let pane = "";

function rec0(name: string, program: string): CaseRecord {
	return { case: name, program, detection: "", toolResult: null, gateMs: -1, notes: [] };
}

function qSingle(tag: string): QQuestion[] {
	return [
		{
			id: "color",
			label: "Q1",
			prompt: `${tag} Pick a colour`,
			options: [
				{ value: "red", label: "Red opt" },
				{ value: "green", label: "Green opt" },
				{ value: "blue", label: "Blue opt" },
			],
			allowOther: true,
		},
	];
}

function qN(tag: string, n: number, nOpts: number): QQuestion[] {
	return Array.from({ length: n }, (_, qi) => ({
		id: `q${qi + 1}`,
		label: `Q${qi + 1}`,
		prompt: `${tag}-Q${qi + 1} pick item`,
		options: Array.from({ length: nOpts }, (_, oi) => ({ value: `q${qi + 1}v${oi + 1}`, label: `Q${qi + 1} opt ${oi + 1}` })),
		allowOther: true,
	}));
}

async function c1(): Promise<CaseRecord> {
	const r = rec0("C1", "Up×opts.length, Down×2, Enter(CLI)");
	records.push(r);
	const pend = await openQuestionnaire(r, "SPIKE-C1", qSingle("SPIKE-C1"));
	if (!pend) return r;
	const q = pend.questions[0];
	const L = optsLen(q);
	const idx = Math.min(2, L - 2); // 2 = "Blue opt", kept clear of the Other row
	r.program = `up×${L} down×${idx} enter  [derived from JSONL args: ${q.options.length} opts +other=${q.allowOther !== false}]`;
	const before = paneRead(pane);
	r.notes.push(`pre-submit screen shows option 1: ${before.includes("1. Red opt")}, selection marker: ${before.includes("> 1. Red opt")}`);
	r.notes.push(`taps: ${await taps(pane, [...normalise(L), ...target(idx)])}`);
	const sel = paneRead(pane);
	r.notes.push(`after normalise+target, selected "${q.options[idx]?.label}": ${sel.includes(`> ${idx + 1}.`)}`);
	await taps(pane, ["enter"], 200);
	const g = await gate(pend.toolCallId);
	r.toolResult = g?.text ?? null;
	r.gateMs = g?.ms ?? -1;
	r.detection = "toolResult";
	r.notes.push(`toolResult matches "user selected: ${idx + 1}. ${q.options[idx]?.label}": ${g !== null && g.text.includes(`user selected: ${idx + 1}. ${q.options[idx]?.label}`)}`);
	await ensureIdle(pane, r);

	// C1b — blind duplicate re-send of the SAME program, gate OFF (the D6 anti-goal, measured).
	if (!pick("C1b")) return r;
	const rb = rec0("C1b", "RE-SEND of C1's program into the answered/idle pane, no gate");
	records.push(rb);
	rb.detection = `pre-status=${await status(pane)}`;
	rb.notes.push(`taps: ${await taps(pane, [...normalise(L), ...target(idx), "enter"])}`);
	const started = await waitStatus(pane, ["working"], 15_000);
	// TUI-keyed, not `blocked`-keyed. Chunk 1 measured the blind re-send leaving a live
	// questionnaire on screen ("4. Type something. … ↑↓ navigate • Enter select • Esc cancel")
	// while a `blocked`-keyed poll reported false — the corruption was UNDER-reported.
	const openedBy = started ? await waitForQuestionnaire(pane, 90_000) : null;
	const blockedAgain = openedBy !== null;
	rb.notes.push(`blind re-send started a NEW turn: ${started}; it opened a NEW questionnaire: ${blockedAgain}${openedBy ? ` (detected via ${openedBy.via}; status at detection: ${await status(pane)})` : ""}`);
	rb.notes.push(`post screen tail: ${paneRead(pane).split("\n").filter(Boolean).slice(-6).join(" ⏎ ").slice(0, 300)}`);
	if (blockedAgain) {
		const pend2 = (await resolveSession(), findPending());
		if (pend2) {
			await taps(pane, ["esc"], 200);
			const g2 = await gate(pend2.toolCallId, 20_000);
			rb.notes.push(`duplicate questionnaire cancelled by cleanup Esc: ${g2?.text?.slice(0, 60) ?? "no toolResult"}`);
		}
	}
	rb.toolResult = blockedAgain
		? "(re-send opened a NEW questionnaire — proven by its own toolResult below, not by send-keys)"
		: "(by design: no toolResult gate existed — the re-send re-submitted the PROMPT via composer history)";
	rb.gateMs = -1;
	await ensureIdle(pane, rb);
	return r;
}

async function c2(): Promise<CaseRecord> {
	const r = rec0("C2", "3 questions: (up×L, down×t, enter)×3 → Submit tab; SIMULATED dropped final Enter; Enter-only recovery");
	records.push(r);
	const pend = await openQuestionnaire(r, "SPIKE-C2", qN("SPIKE-C2", 3, 3));
	if (!pend) return r;
	const targets = [1, 2, 0];
	for (let i = 0; i < pend.questions.length; i++) {
		const L = optsLen(pend.questions[i]);
		await taps(pane, [...normalise(L), ...target(targets[i])]);
		const scr = paneRead(pane);
		r.notes.push(`Q${i + 1}: on-prompt=${scr.includes(`SPIKE-C2-Q${i + 1}`)} selected=${scr.includes(`> ${targets[i] + 1}.`)}`);
		await taps(pane, ["enter"], 200);
		await sleep(800);
	}
	const submit = paneRead(pane);
	r.notes.push(`after last answer: Submit tab=${submit.includes("Ready to submit")}, allAnswered=${submit.includes("Press Enter to submit")}`);
	// Simulate the stochastic drop of the FINAL Enter: never send it; the gate must time out.
	const g1 = await gate(pend.toolCallId, 20_000);
	r.notes.push(`final Enter dropped (simulated): gate 20s → ${g1 === null ? "TIMEOUT (correct — no phantom delivery)" : "PHANTOM RESULT"}`);
	r.notes.push(`state intact after drop: Submit tab still shown=${paneRead(pane).includes("Ready to submit")}, status=${await status(pane)}`);
	// Recovery: resend ONLY the completing Enter — safe because normalisation is stateless.
	await taps(pane, ["enter"], 200);
	const g2 = await gate(pend.toolCallId);
	r.toolResult = g2?.text ?? null;
	r.gateMs = g2?.ms ?? -1;
	r.detection = "toolResult";
	const all = g2 !== null && [1, 2, 0].every((t, i) => g2.text.includes(`user selected: ${t + 1}. Q${i + 1} opt ${t + 1}`));
	r.notes.push(`all 3 answers landed as targeted (2,3,1): ${all}`);
	await ensureIdle(pane, r);
	return r;
}

async function c3(): Promise<CaseRecord> {
	const r = rec0("C3", "Up×L, Down×(L-1) [Other row], Enter → inputMode; pane.send_text; Enter");
	records.push(r);
	const pend = await openQuestionnaire(r, "SPIKE-C3", qSingle("SPIKE-C3"));
	if (!pend) return r;
	const L = optsLen(pend.questions[0]);
	r.program = `up×${L} down×${L - 1} enter send_text"purple-ish spike" enter`;
	r.notes.push(`taps: ${await taps(pane, [...normalise(L), ...target(L - 1)])}`);
	r.notes.push(`Other row selected: ${paneRead(pane).includes(`> ${L}.`)}`);
	await taps(pane, ["enter"], 200);
	await sleep(600);
	r.notes.push(`inputMode entered ("Your answer:"): ${paneRead(pane).includes("Your answer:")}`);
	await call("pane.send_text", { pane_id: pane, text: "purple-ish spike answer" });
	await sleep(500);
	r.notes.push(`free text staged in editor: ${paneRead(pane).includes("purple-ish spike answer")}`);
	await taps(pane, ["enter"], 200);
	const g = await gate(pend.toolCallId);
	r.toolResult = g?.text ?? null;
	r.gateMs = g?.ms ?? -1;
	r.detection = "toolResult";
	r.notes.push(`toolResult says "user wrote: purple-ish spike answer": ${g?.text.includes("user wrote: purple-ish spike answer") ?? false}`);
	await ensureIdle(pane, r);
	return r;
}

async function c4(): Promise<CaseRecord> {
	const r = rec0("C4", "esc (Escape) while blocked");
	records.push(r);
	const pend = await openQuestionnaire(r, "SPIKE-C4", qSingle("SPIKE-C4"));
	if (!pend) return r;
	await taps(pane, ["esc"], 200);
	const g = await gate(pend.toolCallId);
	r.toolResult = g?.text ?? null;
	r.gateMs = g?.ms ?? -1;
	r.detection = "toolResult";
	r.notes.push(`cancelled:true proof (tool text "User cancelled the questionnaire"): ${g?.text.includes("User cancelled the questionnaire") ?? false}`);
	r.notes.push(`status after cancel: ${await status(pane)}`);
	await ensureIdle(pane, r);
	return r;
}

async function c5(): Promise<CaseRecord> {
	const r = rec0("C5", "Up×4, Down×2 (NO Enter) while pane is IDLE (not blocked)");
	records.push(r);
	r.detection = `pre-status=${await status(pane)}`;
	r.notes.push(`taps: ${await taps(pane, [...normalise(4), ...target(2)])}`);
	await sleep(500);
	await resolveSession();
	const scr = paneRead(pane);
	r.notes.push(`composer absorbed keys (history recall visible): ${/Pick a colour|SPIKE-C4/.test(scr)}`);
	r.notes.push(`status after: ${await status(pane)}; questionnaire present: ${scr.includes(QSIG)}`);
	r.notes.push(`pending toolResult appeared: ${findPending() === null ? "none (expected)" : "UNEXPECTED"}`);
	await taps(pane, ["esc"], 200);
	r.notes.push(`post-Esc screen tail: ${paneRead(pane).split("\n").filter(Boolean).slice(-4).join(" ⏎ ").slice(0, 200)}`);
	r.toolResult = "(none — sent to an idle pane; keys land in the composer, not a questionnaire)";
	await ensureIdle(pane, r);
	return r;
}

async function c6(): Promise<CaseRecord> {
	const r = rec0("C6", "2 questions; tap Q1@1, then BLIND extra Enter expecting Submit (user intends only Q1)");
	records.push(r);
	const pend = await openQuestionnaire(r, "SPIKE-C6", qN("SPIKE-C6", 2, 2));
	if (!pend) return r;
	const L = optsLen(pend.questions[0]);
	r.program = `up×${L} down×1 enter enter  (the 2nd enter is the blind one)`;
	await taps(pane, [...normalise(L), ...target(1), "enter"]);
	await sleep(800);
	const mid = paneRead(pane);
	r.notes.push(`after 1st enter: on Q2 prompt=${mid.includes("SPIKE-C6-Q2")} (auto-advance) `);
	await taps(pane, ["enter"], 200); // blind: the user expected Submit; the TUI is on the Q2 tab
	await sleep(800);
	const after = paneRead(pane);
	r.notes.push(`blind Enter SELECTED Q2 option 1 (unintended answer): on Submit tab=${after.includes("Ready to submit")}`);
	const g0 = await gate(pend.toolCallId, 5_000);
	r.notes.push(`no toolResult yet (Submit needs its own Enter): ${g0 === null}`);
	await taps(pane, ["enter"], 200); // the real, intended Submit Enter
	const g = await gate(pend.toolCallId);
	r.toolResult = g?.text ?? null;
	r.gateMs = g?.ms ?? -1;
	r.detection = "toolResult";
	r.notes.push(`toolResult contains an UNCHOSEN Q2 answer ("q1: user selected: 2 …" + "q2: user selected: 1. …"): ${g?.text.includes("user selected: 2") === true && g.text.includes("user selected: 1.") === true}`);
	await ensureIdle(pane, r);
	return r;
}

async function c7(): Promise<CaseRecord> {
	const r = rec0("C7", "2 questions; intended Q1@0,Q2@2 with the Q1 Enter DROPPED (deterministic partial)");
	records.push(r);
	const pend = await openQuestionnaire(r, "SPIKE-C7", qN("SPIKE-C7", 2, 3));
	if (!pend) return r;
	const L = optsLen(pend.questions[0]);
	// Full program would be: up×L (enter) up×L down×2 (enter) enter. Drop the first enter:
	const keys = [...normalise(L), ...normalise(L), ...target(2), "enter"];
	r.program = `up×${L} [enter DROPPED] up×${L} down×2 enter → submit enter`;
	await taps(pane, keys);
	const g0 = await gate(pend.toolCallId, 5_000);
	r.notes.push(`after the shifted program: toolResult present=${g0 !== null}; on Submit tab=${paneRead(pane).includes("Ready to submit")}`);
	// The dropped Q1 Enter leaves the program ONE Enter short: the Enter intended as
	// "Submit" is consumed answering Q2 (option 1), so the TUI lands on the Submit tab
	// and a SECOND Enter is needed to submit. Send both — this is the corruption read
	// from the toolResult, not a guess from send-keys.
	await taps(pane, ["enter"], 200);
	await taps(pane, ["enter"], 200);
	const g = await gate(pend.toolCallId);
	r.toolResult = g?.text ?? null;
	r.gateMs = g?.ms ?? -1;
	r.detection = "toolResult";
		r.notes.push(`INTENDED q1=opt1 q2=opt3; LANDED (q1=opt3 shifted, q2=opt1 selected by the Submit Enter): ${g?.text.includes("Q1: user selected: 3") === true && g.text.includes("Q2: user selected: 1.") === true}`);
	await ensureIdle(pane, r);
	return r;
}

async function c8(): Promise<CaseRecord> {
	const r = rec0("C8", `×${SOCKET_TRIALS} trials: whole program in ONE socket pane.send_keys (arrows land, Enter drops — §4.7)`);
	records.push(r);
	let delivered = 0;
	let partial = 0;
	for (let t = 1; t <= SOCKET_TRIALS; t++) {
		const pend = await openQuestionnaire(r, `SPIKE-C8-${t}`, qSingle("SPIKE-C8"));
		if (!pend) continue;
		const L = optsLen(pend.questions[0]);
		const idx = Math.min(2, L - 2);
		const keys = [...normalise(L), ...target(idx), "enter"];
		const rep = await call("pane.send_keys", { pane_id: pane, keys })
			.then((x) => String(x.type ?? "?"))
			.catch((e: Error) => `ERR ${e.message}`);
		await sleep(1_200);
		const scr = paneRead(pane);
		const arrowsLanded = scr.includes(`> ${idx + 1}.`);
		const g = await gate(pend.toolCallId, 15_000);
		if (g) {
			delivered++;
			r.notes.push(`trial ${t}: socket reply=${rep}; full program DELIVERED (Enter landed); gate ${g.ms}ms; "${g.text.slice(0, 60)}"`);
		} else {
			partial++;
			r.notes.push(`trial ${t}: socket reply=${rep}; arrows landed=${arrowsLanded}; toolResult ABSENT (Enter dropped) → PARTIAL; status=${await status(pane)}`);
			await taps(pane, ["enter"], 200);
			const g2 = await gate(pend.toolCallId);
			r.notes.push(`  recovery: single CLI enter → ${g2 ? `toolResult "${g2.text.slice(0, 60)}" in ${g2.ms}ms` : "STILL NO RESULT"}`);
		}
		await ensureIdle(pane, r);
	}
	r.detection = `${delivered}/${SOCKET_TRIALS} full socket deliveries, ${partial}/${SOCKET_TRIALS} partial (recovered)`;
	r.toolResult = "(per-trial, see notes)";
	return r;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
function trustMd5(): string {
	try {
		return createHash("md5").update(readFileSync(TRUST_PATH)).digest("hex");
	} catch {
		return "unreadable";
	}
}

async function main(): Promise<void> {
	if (!process.env.HERDR_SOCKET_PATH) throw new Error("HERDR_SOCKET_PATH is not set — run this from a herdr pane");
	const trustBefore = trustMd5();
	let tabId = "";
	try {
		const created = await call("tab.create", {
			workspace_id: process.env.HERDR_WORKSPACE_ID,
			label: "pi-web-keys",
			focus: false,
			cwd: process.env.TEMP ?? "C:\\Users\\diept\\AppData\\Local\\Temp",
		});
		tabId = String(asRecord(created.tab).tab_id);
		pane = String(asRecord(created.root_pane).pane_id);
		log(`spike tab ${tabId} pane ${pane} (cwd=TEMP — repo tree untouched)`);

		cli(["agent", "start", "piwebkeys01", "--kind", "pi", "--pane", pane, "--timeout", "60000", "--", "--approve"], 75_000);
		if (!(await waitStatus(pane, ["idle", "working", "done"], 45_000))) throw new Error("pi never became interactive-ready");
		sessionPath = String(asRecord(asRecord(asRecord(await call("agent.get", { target: pane })).agent).agent_session).value ?? "");
		log(`pi ready; session JSONL at launch: ${sessionPath || "(not created yet — lazy, resolved on demand)"}`);

		// Key-token probe on the idle pane: which CLI tokens herdr accepts (step-17 key spellings).
		const tok: string[] = [];
		for (const k of ["up", "down", "left", "right", "tab", "shift+tab", "enter", "esc", "escape"]) {
			tok.push(`${k}=${replyCode(cli(["agent", "send-keys", pane, k]))}`);
			await sleep(250);
		}
		log(`CLI key tokens: ${tok.join(" ")}`);
		const sockTok: string[] = [];
		for (const k of ["up", "down", "tab", "enter", "esc"]) {
			sockTok.push(`${k}=${await call("pane.send_keys", { pane_id: pane, keys: [k] }).then((x) => String(x.type ?? "?")).catch((e: Error) => e.message.split(":").pop()?.trim())}`);
			await sleep(250);
		}
		log(`socket send_keys tokens: ${sockTok.join(" ")}`);
		await taps(pane, ["esc"], 200);

		const cases: [string, () => Promise<CaseRecord>][] = [
			["C1", c1],
			["C2", c2],
			["C3", c3],
			["C4", c4],
			["C5", c5],
			["C6", c6],
			["C7", c7],
			["C8", c8],
		];
		for (const [name, fn] of cases) {
			if (!pick(name)) continue;
			log(`=== ${name} ===`);
			try {
				await fn();
			} catch (e) {
				records.push({ case: name, program: "-", detection: "CRASH", toolResult: null, gateMs: -1, notes: [String(e)] });
				log(`${name} CRASHED: ${String(e).slice(0, 200)}`);
				try {
					await taps(pane, ["esc"], 200);
					await waitStatus(pane, ["idle"], 30_000);
				} catch {
					/* pane already gone */
				}
			}
			for (const rec of records.filter((x) => x.case === name)) {
				log(`  program: ${rec.program}`);
				for (const n of rec.notes) log(`  · ${n}`);
				log(`  toolResult: ${rec.toolResult ?? "(none)"}  gate=${rec.gateMs}ms  detection: ${rec.detection}`);
			}
		}

		console.log("\n===== SUMMARY JSON =====");
		console.log(JSON.stringify(records, null, 1));
	} finally {
		if (tabId) cli(["tab", "close", tabId]);
		const trustAfter = trustMd5();
		log(`cleanup: ${tabId} closed; trust.json md5 ${trustBefore === trustAfter ? "UNCHANGED" : "CHANGED!!"} (${trustBefore} → ${trustAfter}); total ${Math.round(ms() / 1000)}s`);
	}
}

await main();
