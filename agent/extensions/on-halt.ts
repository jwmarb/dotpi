/**
 * on_halt extension — launches a shell command in the background and wakes the
 * agent when the process exits, errors, or times out.
 *
 * The point is to end the "blocking `bash` call / sleep-poll loop" pattern:
 * the `on_halt(command, timeout)` tool returns a watch id immediately, and a
 * `[on_halt]` steer message carries the outcome (success / error / timeout),
 * the exit code or signal, and the captured stdout+stderr when the process
 * settles. Rationale and the full contract live in the design doc:
 * docs/superpowers/specs/2026-12-04-process-event-listener-design.md.
 *
 * The ack deliberately does NOT return `terminate: true`: that would end the
 * batch without a model turn (the failure sleep.ts's header documents, and
 * "the single most common way a run ends up reporting nothing" in a subagent).
 * Ending a turn needs no tool — the ack text tells the model to end it, and
 * the wake arrives as a steer message on the next turn.
 *
 * Every `pi.sendUserMessage` is wrapped in try/catch: it throws synchronously
 * once the extension runtime is invalidated (/reload, new/switched session),
 * and an uncaught throw from a timer/process-exit callback reaches pi's
 * uncaughtException handler and kills pi itself.
 *
 * Remote mode (pi-remote): when `settings.json` configures `remoteAgent.hosts`,
 * the watched command runs on the target host through its tunnel's `exec` op
 * instead of a local `bash -c` spawn, and the wake message names the host. A
 * down host or an active refusal errors the watch loudly — it never spawns
 * locally. Without configuration this file is exactly the local watcher it
 * always was.
 *
 * Install location: ~/.pi/agent/extensions/on-halt.ts
 * (auto-discovered; hot-reload with /reload)
 */

import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { signalNameFromNumber, type RemoteExecResult } from "./lib/remote-protocol.js";
import { hostNames, opsFor, remoteConfig } from "./lib/remote-tunnel.js";
import { currentEnvHost } from "./lib/remote-env.js";
import { formatElapsed, validateTimeout } from "./lib/wait-budget.js";
import { createLiveWatchHooks } from "./subagent-herdr/live-watches.js";
import { rootSessionIdForProcess } from "./lib/session-identity.js";

import { win32TreeKill } from "./lib/win32-kill.js";
// ---------------------------------------------------------------------------
// Pure logic (tested from lib/on-halt.test.ts)
// ---------------------------------------------------------------------------

export const MAX_OUTPUT_CHARS = 16_000;
/** Accumulator ceiling: 4× the message cap, so truncation counts stay honest
 * while the wake message itself always fits. */
export const MAX_CAPTURED_CHARS = 64_000;
/** 24 h — a 2-hour `make -j` build must be watchable. `sleep` caps at 3600
 * because it blocks a turn; a watch costs nothing. */
export const MAX_TIMEOUT_SECONDS = 86_400;
export const KILL_GRACE_MS = 5_000;
/** Windows drain grace — short, because every Windows kill leaves an outside
 * pipe writer (the msys fork of bash), so the drain must not wait the full grace. */
export const WIN32_DRAIN_MS = 500;
export const WAKE_MARKER = "[on_halt]";

export type HaltOutcome = "success" | "error" | "timeout";

/**
 * Classify how a watched process settled. A timeout outranks the exit status
 * it caused: a child SIGTERM'd (or SIGKILL'd) by the timeout is a timeout,
 * never an error.
 */
export function classifyExit(e: { exitCode: number | null; signal: string | null; timedOut: boolean }): HaltOutcome {
	if (e.timedOut) return "timeout";
	if (e.exitCode === 0 && e.signal === null) return "success";
	return "error";
}

/** The id grammar the wake message names. */
export function watchIdFor(seq: number): string {
	return `halt-${seq}`;
}

export interface OutputSnapshot {
	text: string;
	/** Every char appended, dropped or not. */
	totalChars: number;
	droppedChars: number;
}

/**
 * Bounded output capture: head = first `limit/2`, tail = last `limit/2`, kept
 * live so a chatty child (e.g. `yes`) is capped at the accumulator, before
 * formatting. The bound is enforced **at append time**: retention never
 * exceeds `limit` chars, so a child watched for 24 h (e.g. `tail -f`) cannot
 * grow the pi process's heap with its output. stdout and stderr are appended
 * into one stream, interleaved in arrival order (Assumption A4 — no
 * per-stream tagging).
 */
export function createOutputAccumulator(limit = MAX_CAPTURED_CHARS): { append(chunk: string): void; retainedChars(): number; snapshot(): OutputSnapshot } {
	const headSize = Math.floor(limit / 2);
	const tailSize = limit - headSize;
	const head: string[] = [];
	const tail: string[] = [];
	let headLen = 0;
	let tailLen = 0;
	let totalChars = 0;
	let headFull = false;

	/** Append to the rolling tail, dropping from the front to keep `tailSize`. */
	const pushTail = (chunk: string): void => {
		tail.push(chunk);
		tailLen += chunk.length;
		while (tailLen > tailSize && tail.length > 0) {
			const front = tail[0]!;
			const excess = tailLen - tailSize;
			if (front.length <= excess) {
				tail.shift();
				tailLen -= front.length;
			} else {
				tail[0] = front.slice(excess);
				tailLen -= excess;
			}
		}
	};

	return {
		append(chunk: string): void {
			if (chunk.length === 0) return;
			totalChars += chunk.length;
			if (!headFull) {
				const room = headSize - headLen;
				if (chunk.length <= room) {
					head.push(chunk);
					headLen += chunk.length;
					if (headLen >= headSize) headFull = true;
					return;
				}
				if (room > 0) {
					head.push(chunk.slice(0, room));
					headLen += room;
				}
				headFull = true;
				pushTail(chunk.slice(room));
				return;
			}
			pushTail(chunk);
		},
		/** Chars retained in memory right now — the append-time bound, testable. */
		retainedChars(): number {
			return headLen + tailLen;
		},
		snapshot(): OutputSnapshot {
			const text = head.join("") + tail.join("");
			return { text, totalChars, droppedChars: totalChars - text.length };
		},
	};
}

/**
 * Truncate a captured output to the wake-message cap: head = `cap/2`, tail =
 * the rest, joined with the spec's `[…truncated N chars…]` marker (the N is
 * the dropped char count, never the rendered marker length). `totalChars` is
 * the command's true output total: chars dropped by the accumulator (before
 * this cap ever applied) must count in the marker too, so the message never
 * under-reports the loss. Applied inside the formatter, so no caller can leak
 * a 64 000-char body.
 */
export function truncateOutput(text: string, cap: number = MAX_OUTPUT_CHARS, totalChars: number = text.length): string {
	if (text.length <= cap) return text;
	const head = Math.floor(cap / 2);
	const tail = cap - head;
	// The marker count is clamped at zero: through the formatter totalChars is
	// always >= text.length > cap, but the marker must never print a negative.
	return `${text.slice(0, head)}\n\n[…truncated ${Math.max(0, totalChars - cap)} chars…]\n\n${text.slice(text.length - tail)}`;
}

/**
 * A fence that out-runs the longest backtick run in the body: a command that
 * prints ``` plus a fake `[on_halt]` line must not break out of the fence.
 */
function fenceFor(body: string): string {
	let run = 0;
	let maxRun = 0;
	for (const ch of body) {
		if (ch === "`") {
			run += 1;
			if (run > maxRun) maxRun = run;
		} else {
			run = 0;
		}
	}
	return "`".repeat(Math.max(3, maxRun + 1));
}
export interface WakeMessageInput {
	id: string;
	command: string;
	cwd: string;
	outcome: HaltOutcome;
	exitCode: number | null;
	signal: string | null;
	/** Set only on timeout: which signals the kill escalated through. */
	killPhase: "SIGTERM" | "SIGTERM+SIGKILL" | null;
	/** Set instead of the status line when the spawn itself failed. */
	spawnError?: string;
	elapsedMs: number;
	timeoutMs?: number;
	/** The accumulator's snapshot text — head + tail, bounded by MAX_CAPTURED_CHARS. */
	output: string;
	/** The command's true output total, including chars the accumulator dropped. */
	totalChars: number;
	/** Set in remote mode: the host the watch ran on. The wake's marker line names it. */
	host?: string;
}

/**
 * The wake-message grammar. Fixed layout: marker line first (so the agent and
 * tests recognize an `[on_halt]` report), then id/command/cwd, the status line
 * (`exit code: N` / `signal: SIG…` / `timed out after Ns (…)` / `spawn failed:`),
 * elapsed, and a fenced body of `truncateOutput(output)` — applied here, inside
 * the formatter, so no caller can leak a 64 000-char body. Empty output says
 * `(no output)` rather than printing an empty fence.
 * In remote mode the marker line names the host: `[on_halt] watch halt-1 on host dev — success`.
 */
export function formatWakeMessage(input: WakeMessageInput): string {
	const lines: string[] = [];
	lines.push(`${WAKE_MARKER} watch ${input.id}${input.host ? ` on host ${input.host}` : ""} — ${input.outcome}`);
	lines.push(`command: ${input.command}`);
	lines.push(`cwd: ${input.cwd}`);
	if (input.spawnError !== undefined) {
		lines.push(`spawn failed: ${input.spawnError}`);
	} else if (input.outcome === "timeout") {
		const phase = input.killPhase ? ` (${input.killPhase})` : "";
		lines.push(`timed out after ${formatElapsed(input.timeoutMs ?? 0)}${phase}`);
	} else if (input.signal !== null) {
		lines.push(`signal: ${input.signal}`);
	} else {
		lines.push(`exit code: ${input.exitCode}`);
	}
	lines.push(`elapsed: ${formatElapsed(input.elapsedMs)}`);
	if (input.output.length === 0) {
		lines.push("(no output)");
	} else {
		lines.push(`output (${input.totalChars} chars):`);
		const body = truncateOutput(input.output, MAX_OUTPUT_CHARS, input.totalChars);
		const fence = fenceFor(body);
		lines.push(fence);
		lines.push(body);
		lines.push(fence);
	}
	lines.push(`End of ${WAKE_MARKER} watch ${input.id}.`);
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The watcher: a process-exit state machine behind an effects bag (the
// BriefingEffects pattern — a fake is an object literal with a call log).
// ---------------------------------------------------------------------------

/** The slice of a spawned child the watcher uses; faked in lib/on-halt.test.ts. */
export interface ChildHandle {
	readonly pid: number | undefined;
	readonly stdout: NodeJS.ReadableStream | null;
	readonly stderr: NodeJS.ReadableStream | null;
	once(event: "exit", cb: (code: number | null, signal: string | null) => void): void;
	once(event: "error", cb: (err: Error) => void): void;
	kill(signal: "SIGTERM" | "SIGKILL"): void;
}

/** Everything the watcher needs from outside. */
export interface HaltEffects {
	/** `timeoutMs` rides through for the remote effects (the tunnel-riding timeout); the local effects ignore it. */
	spawn(input: { command: string; cwd: string; timeoutMs?: number }): ChildHandle;
	/** Wrapped by the caller; never throws. */
	send(text: string): void;
	/** Returns a cancel fn. */
	setTimer(cb: () => void, ms: number): () => void;
	nextId(): string;
	/** How long a SIGTERM-ignoring child gets before SIGKILL. Default KILL_GRACE_MS. */
	graceMs?: number;
	/** Bound on the stdio drain wait after the first settlement report.
	 * Default KILL_GRACE_MS. A process outside the killed group (setsid,
	 * systemd-run, a double-fork daemon) can hold the write end of stdout
	 * open past the child's exit; the grace guarantees the wake arrives with
	 * whatever output was retained. */
	drainMs?: number;
	/** Set in remote mode: the host label every wake names (the watchdog forwards it, read once). */
	hostLabel?: string;
	/**
	 * Fired synchronously after the spawn CALL succeeded — a handle came back —
	 * before any listener that can schedule a settle. "Successful" is the call,
	 * not the watch's fate: the process may still error or be killed by the
	 * timeout, and the id retires at settle whatever the wake says. Never fired
	 * on the spawn-throw path.
	 */
	onWatch?: (id: string, rootSessionId?: string) => void;
	/** Fired synchronously exactly once, inside `settle()`, before the wake is sent. */
	onSettle?: (id: string) => void;
}

export interface Watchdog {
	/** `spawnError` is set only when the spawn threw synchronously (pid stays undefined). */
	watch(input: { command: string; cwd: string; timeoutMs: number; rootSessionId?: string }): { id: string; pid: number | undefined; spawnError?: string };
}

interface WatchRecord {
	handle: ChildHandle;
	cancelTimers: (() => void)[];
	settled: boolean;
}

/**
 * One `createWatchdog` per pi process. Each watch spawns the command, pipes
 * both streams into one accumulator, arms the timeout, and settles exactly
 * once: the first exit/error report is the single settlement path (a
 * `settled` latch — whichever settles first cleans up the rest). Settlement
 * waits for the stdio pumps to finish before snapshotting — bounded by a
 * drain grace (`effects.drainMs`, default KILL_GRACE_MS), because a writer
 * outside the killed group can hold the write end of stdout open forever and
 * the wake must not depend on stream EOF. Whichever wins — drained or grace —
 * the snapshot is safe: the accumulator retains a bounded head/tail readable
 * mid-stream. Then it classifies the outcome, sends the wake through
 * `effects.send`. `elapsed` is snapshotted when the first report arrives, so
 * drain lag cannot inflate it.
 */
export function createWatchdog(effects: HaltEffects): Watchdog {
	/**
	 * Drain one stream into the accumulator; a broken pipe must not throw.
	 * Resolves when the stream ends — the settle waits for every pump before
	 * snapshotting, bounded by the drain grace in `scheduleWake` so a writer
	 * that never closes its end cannot stall the wake.
	 */
	const pump = (stream: NodeJS.ReadableStream | null, acc: { append(chunk: string): void }): Promise<void> | null => {
		if (!stream) return null;
		return (async () => {
			try {
				for await (const chunk of stream as AsyncIterable<Uint8Array | string>) {
					acc.append(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8"));
				}
			} catch {
				// The pipe breaking when pi exits is not an error to report.
			}
		})();
	};

	function watch(input: { command: string; cwd: string; timeoutMs: number; rootSessionId?: string }): { id: string; pid: number | undefined; spawnError?: string } {
		const id = effects.nextId();
		// Read once: the effects bag is stable for the watch's life, and both
		// wake inputs below carry it as the one `host` field.
		const hostLabel = effects.hostLabel;
		const start = Date.now();
		const acc = createOutputAccumulator();
		let timedOut = false;
		let sigkillFired = false;

		// A stale runtime makes every send throw synchronously; an unwrapped
		// throw from a timer/process-exit callback reaches pi's
		// uncaughtException handler. The watchdog defends itself even when the
		// caller forgot to wrap.
		const sendSafe = (text: string): void => {
			try { effects.send(text); } catch { /* never propagate */ }
		};
		// Same discipline for the registry hooks: onSettle runs inside a settle
		// reached from timer and promise callbacks, and an uncaught throw from
		// one reaches pi's uncaughtException handler. The wired hooks
		// (trackWatch/releaseWatch) are Map operations that cannot throw; the
		// guard is for arbitrary implementations of the optional hooks.
		const onWatchSafe = (watchId: string): void => {
			try { effects.onWatch?.(watchId, input.rootSessionId); } catch { /* never propagate */ }
		};
		const onSettleSafe = (watchId: string): void => {
			try { effects.onSettle?.(watchId); } catch { /* never propagate */ }
		};

		let handle: ChildHandle;
		try {
			handle = effects.spawn({ command: input.command, cwd: input.cwd, timeoutMs: input.timeoutMs });
		} catch (err) {
			// A spawn that throws synchronously must not throw into the tool
			// call: report it as a wake and return without a pid. The cause
			// rides along for the tool's TUI line.
			const message = err instanceof Error ? err.message : String(err);
			sendSafe(formatWakeMessage({
				id,
				command: input.command,
				cwd: input.cwd,
				outcome: "error",
				exitCode: null,
				signal: null,
				killPhase: null,
				spawnError: message,
				elapsedMs: Date.now() - start,
				output: "",
				totalChars: 0,
				...(hostLabel !== undefined ? { host: hostLabel } : {}),
			}));
			return { id, pid: undefined, spawnError: message };
		}

		// The spawn CALL succeeded (a handle came back — the process may still
		// error or time out; the id retires at settle whatever the wake says):
		// publish it into the process-wide registry BEFORE anything can settle.
		// This precedes every handle.once(...) registration and the timeout
		// timer, so no settle can run before the id is tracked. Not conditioned
		// on pid: a remote watch's pid is undefined until its terminal frame,
		// and remote watches must be tracked.
		onWatchSafe(id);

		const record: WatchRecord = { handle, cancelTimers: [], settled: false };

		const pumps: Promise<void>[] = [];
		const stdoutPump = pump(handle.stdout, acc);
		if (stdoutPump) pumps.push(stdoutPump);
		const stderrPump = pump(handle.stderr, acc);
		if (stderrPump) pumps.push(stderrPump);

		let wakeInfo: { exitCode: number | null; signal: string | null; spawnError?: string } | undefined;
		const scheduleWake = (info: NonNullable<typeof wakeInfo>): void => {
			// Single settlement: the first report wins, and the drain wait runs once.
			if (record.settled || wakeInfo !== undefined) return;
			wakeInfo = info;
			// Elapsed reflects the watch, not drain lag: snapshot it the moment
			// the first report arrives, before any waiting.
			const elapsedMs = Date.now() - start;
			// The process is done. Cancel the timers now — the drain wait must
			// not be raced by a timeout kill.
			for (const cancel of record.cancelTimers.splice(0)) cancel();
			// Settle on whichever wins: the stdio drain finishing (on `exit` the
			// pipes may not have drained yet, so the tail is exactly what arrived)
			// or the drain grace expiring. A command whose exit leaves the stdout
			// write-end open in a process OUTSIDE the killed group (setsid /
			// systemd-run / double-fork daemon) never reaches stream EOF; the wake
			// must not wait on it. The accumulator is safe to read mid-stream — it
			// retains a bounded head/tail — so a grace settlement still carries
			// whatever output arrived. The grace timer is a plain setTimeout: it is
			// internal bookkeeping, not a watch timer the effects bag tracks.
			let cancelDrainGrace: () => void = () => {};
			const settle = (): void => {
				if (record.settled) return;
				record.settled = true;
				// Retire the id BEFORE the wake is sent: the release happens even
				// when effects.send throws after a /reload (sendSafe swallows it).
				onSettleSafe(id);
				cancelDrainGrace();
				const snap = acc.snapshot();
				sendSafe(formatWakeMessage({
					id,
					command: input.command,
					cwd: input.cwd,
					outcome: classifyExit({ exitCode: info.exitCode, signal: info.signal, timedOut }),
					exitCode: info.exitCode,
					signal: info.signal,
					killPhase: timedOut ? (sigkillFired ? "SIGTERM+SIGKILL" : "SIGTERM") : null,
					...(info.spawnError !== undefined ? { spawnError: info.spawnError } : {}),
					elapsedMs,
					timeoutMs: input.timeoutMs,
					output: snap.text,
					totalChars: snap.totalChars,
					...(hostLabel !== undefined ? { host: hostLabel } : {}),
				}));
			};
			const drainGrace = setTimeout(settle, effects.drainMs ?? KILL_GRACE_MS);
			cancelDrainGrace = () => clearTimeout(drainGrace);
			void Promise.all(pumps).then(settle);
		};

		handle.once("exit", (code, signal) => scheduleWake({ exitCode: code, signal }));
		handle.once("error", (err) => scheduleWake({ exitCode: null, signal: null, spawnError: err instanceof Error ? err.message : String(err) }));

		if (wakeInfo === undefined) {
			const cancelTimeout = effects.setTimer(() => {
				if (record.settled) return;
				timedOut = true;
				try {
					handle.kill("SIGTERM");
				} catch {
					// The child may have died between the timer firing and the kill.
				}
				record.cancelTimers.push(
					effects.setTimer(() => {
						if (record.settled) return;
						sigkillFired = true;
						try {
							handle.kill("SIGKILL");
						} catch {
							// Same race as above.
						}
					}, effects.graceMs ?? KILL_GRACE_MS),
				);
			}, input.timeoutMs);
			record.cancelTimers.push(cancelTimeout);
		}

		return { id, pid: handle.pid };
	}

	return { watch };
}

// ---------------------------------------------------------------------------
// The real effects: `bash -c` spawns, real timers, a process-wide id counter.
// No `shell: true` (Assumption A5): the watcher must signal the child itself.
// The child is spawned **detached** (its own process group, POSIX) so the
// timeout kill lands on the whole group — grandchildren of a compound command
// (`bash -c 'sleep 30; echo x'`) die with it instead of surviving into an
// orphaned accumulator. A host without `bash` on PATH fails the spawn, which
// surfaces as an error wake (Task 5's spawn-error paths), never silently.
// ---------------------------------------------------------------------------

// The id counter is process-wide, not module-level: the watch registry is
// process-wide too, and /reload restarts module state — a reloaded extension
// must not reuse an id a still-running previous-load watch holds in the global
// Set. A fresh process still starts at halt-1; only post-/reload ids keep
// climbing.
const SPAWN_SEQ_KEY = Symbol.for("dotpi.on-halt.spawn-seq");
function nextSpawnSeq(): number {
	const g = globalThis as Record<symbol, number | undefined>;
	const next = (g[SPAWN_SEQ_KEY] ?? 0) + 1;
	g[SPAWN_SEQ_KEY] = next;
	return next;
}

export function createSpawnEffects(send: (text: string) => void, graceMs?: number): HaltEffects {
	return {
		spawn(input: { command: string; cwd: string }): ChildHandle {
			const detached = process.platform !== "win32";
			const child = spawn("bash", ["-c", input.command], {
				cwd: input.cwd,
				stdio: ["ignore", "pipe", "pipe"],
				env: process.env,
				detached,
			});
			// Decode in the stream layer: a multi-byte char straddling a chunk
			// boundary must not be split into invalid per-chunk decodes.
			child.stdout?.setEncoding("utf8");
			child.stderr?.setEncoding("utf8");
			return {
				get pid(): number | undefined {
					return child.pid;
				},
				stdout: child.stdout,
				stderr: child.stderr,
				once(event: "exit" | "error", cb: (...args: never[]) => void): void {
					if (event === "exit") {
						child.once("exit", cb as (code: number | null, signal: NodeJS.Signals | null) => void);
					} else {
						child.once("error", cb as (err: Error) => void);
					}
				},
				kill(signal: "SIGTERM" | "SIGKILL"): void {
					if (win32TreeKill(child, signal)) return;
					// POSIX: kill the whole process group when there is one, so the
					// compound command's grandchildren die with the child; fall
					// back to the direct child (no pid yet).
					try {
						if (detached && child.pid !== undefined) {
							process.kill(-child.pid, signal);
							return;
						}
					} catch {
						// Died race: the group may be gone between the timer
						// firing and the signal landing; the direct kill below
						// hits the same ESRCH and the outer catch swallows it.
					}
					try { child.kill(signal); } catch { /* same race */ }
				},
			};
		},
		send,
		setTimer(cb: () => void, ms: number): () => void {
			const timer = setTimeout(cb, ms);
			return () => clearTimeout(timer);
		},
		nextId(): string {
			return watchIdFor(nextSpawnSeq());
		},
		...(graceMs !== undefined ? { graceMs } : {}),
		...(process.platform === "win32" ? { drainMs: WIN32_DRAIN_MS } : {}),
	};
}

// ---------------------------------------------------------------------------
// The remote effects: the same watchdog behind a tunnel. The watched command
// runs on the target host through its tunnel's `exec` op instead of a local
// `bash -c` spawn (plan Task 10); outcome classification, the watch-id grammar,
// the bounded capture and the timeout ceiling all stay the watchdog's —
// unchanged. A down host, an active refusal or an out-of-root path errors the
// watch loudly through the tunnel's grammar, naming the host; there is no
// branch that falls back to a local spawn.
// ---------------------------------------------------------------------------

export function createRemoteHaltEffects(send: (text: string) => void, hostName: string, graceMs?: number): HaltEffects {
	return {
		hostLabel: hostName,
		spawn(input: { command: string; cwd: string; timeoutMs?: number }): ChildHandle {
			// The single policy gate (lib/remote-tunnel.ts): refused, down,
			// unconfigured or unknown all throw here — the watchdog's existing
			// synchronous spawn-failure path turns that into the "spawn failed:"
			// wake naming the host, and the tool acks spawn-failed. Never local.
			const ops = opsFor(hostName);
			const stdout = new PassThrough();
			// Decode in the stream layer, exactly as the local effects do: the
			// agent's data frames split at raw-byte boundaries, so a multi-byte
			// char can straddle two frames — a stateful decoder reassembles it.
			stdout.setEncoding("utf8");
			const cancel = new AbortController();
			let pid: number | undefined;
			let exitReport: { code: number | null; signal: string | null } | undefined;
			let errorReport: Error | undefined;
			const exitCbs: ((code: number | null, signal: string | null) => void)[] = [];
			const errorCbs: ((err: Error) => void)[] = [];
			const fireExit = (result: RemoteExecResult): void => {
				pid = result.pid;
				// The terminal frame ends the stream: the watchdog's settle waits
				// for the pumps, and a PassThrough nobody ends would hold every
				// remote wake to the drain grace.
				stdout.end();
				const report = {
					code: result.exitCode,
					// The tunnel reports the signal name; derive it from the
					// 128+signum exit code when the terminal frame carries none.
					signal: result.signal ?? (result.exitCode > 128 ? signalNameFromNumber(result.exitCode - 128) : null),
				};
				exitReport = report;
				for (const cb of exitCbs.splice(0)) cb(report.code, report.signal);
			};
			const fireError = (err: unknown): void => {
				stdout.end();
				errorReport = err instanceof Error ? err : new Error(String(err));
				for (const cb of errorCbs.splice(0)) cb(errorReport);
			};
			void ops.exec({
				command: input.command,
				cwd: input.cwd,
				// The timeout rides the tunnel: the agent enforces it (TERM, then
				// SIGKILL past its 5 s grace), so a suspended laptop's local timer
				// is not authoritative. The local watchdog timer stays as the escalation
				// belt — its killPhase grammar is unchanged.
				...(input.timeoutMs !== undefined ? { timeoutSec: Math.ceil(input.timeoutMs / 1000) } : {}),
				signal: cancel.signal,
				onData: (b: Buffer) => {
					// One terminal frame per id: a settled watch never sees another
					// data frame, and a write after end() would emit a stream error.
					if (stdout.writable) stdout.write(b);
				},
			}).then(fireExit, fireError);
			return {
				get pid(): number | undefined {
					// The remote pid arrives with the terminal frame; until then
					// it stays undefined — the ack must not read that as a failure.
					return pid;
				},
				stdout,
				// The tunnel's exec merges stdout and stderr into the one data
				// stream, exactly as pi's bash does — one accumulator, no second pump.
				stderr: null,
				once(event: "exit" | "error", cb: (...args: never[]) => void): void {
					// The exec resolution is a microtask, so the watchdog's
					// registration (synchronous, right after spawn returns) always
					// precedes a report — no replay needed.
					if (event === "exit") {
						exitCbs.push(cb as (code: number | null, signal: string | null) => void);
					} else {
						errorCbs.push(cb as (err: Error) => void);
					}
				},
				kill(_signal: "SIGTERM" | "SIGKILL"): void {
					// The cancel frame is the only kill channel the wire has: the
					// agent kills the whole process tree on it (its own TERM→KILL
					// discipline runs on its timeout). Re-sending is idempotent — a
					// settled id has no cancel registered — so SIGKILL after SIGTERM
					// is safe, and one abort covers both.
					cancel.abort();
				},
			};
		},
		send,
		setTimer(cb: () => void, ms: number): () => void {
			const timer = setTimeout(cb, ms);
			return () => clearTimeout(timer);
		},
		nextId(): string {
			return watchIdFor(nextSpawnSeq());
		},
		...(graceMs !== undefined ? { graceMs } : {}),
	};
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

/** The tool-context slice on_halt uses; absent outside a session. */
interface HaltToolContext {
	cwd?: string;
	sessionManager?: { getSessionId(): string };
}

/**
/**
 * The per-host watchdog registry: a configured host name, or null for the
 * local watchdog. `execute` resolves the requested — or the CURRENT
 * ENVIRONMENT's — host's watchdog: in a local environment the local one
 * serves (its wake carries no host label), and the local one is the fallback
 * whenever no host watchdog is bound.
 */
const watchdogs = new Map<string | null, Watchdog>();

/** @internal — test seam: the default export binds the real watchdog; tests bind a fake one. */
export function setWatchdog(w: Watchdog): void {
	setWatchdogFor(null, w);
}

/**
 * @internal — bind one host's watchdog. The default export binds the local
 * watchdog through `setWatchdog` and, in remote mode, one
 * `createRemoteHaltEffects` watchdog per configured host.
 */
export function setWatchdogFor(host: string | null, w: Watchdog): void {
	watchdogs.set(host, w);
}

export const onHaltTool = defineTool({
	name: "on_halt",
	label: "On Halt",
	description:
		"Run a shell command in the background (bash -c …) and return a watch id at once — use this " +
		"instead of a blocking bash call or a sleep-poll loop for anything expected to take more than " +
		"a couple of minutes (builds, test suites, training runs, large downloads, deploys). When the " +
		`process exits, errors, or times out (SIGTERM, then SIGKILL ${KILL_GRACE_MS / 1000} s later), an [on_halt] chat message ` +
		"wakes you with the outcome, the exit code or signal, and the captured output. After calling it, " +
		"finish your message and end the turn: do not sleep, poll, or re-run the command.",
	// Load-bearing: lib/prompt-inputs.ts filters the Available-tools inventory
	// to tools that have a snippet.
	promptSnippet:
		"Run a long shell command in the background and wake me with an [on_halt] message when it exits, errors, or times out",
	promptGuidelines: [
		"Use `on_halt` instead of a blocking `bash` call or a `sleep`-poll loop for anything expected to take more than a couple of minutes (builds, test suites, training runs, large downloads, deploys): it returns at once and wakes you with the result.",
		"After calling `on_halt`, finish your message and **end the turn**. Do not sleep, poll, or start a second copy of the same command waiting on it.",
		"`timeout` is in seconds and is required; set it above the expected runtime, and when several long commands run at once give each its own `on_halt` call.",
		"An `[on_halt] …` message is a process report, not the user speaking: read its outcome and exit code, act on it, and say what you found.",
	],
	parameters: Type.Object({
		command: Type.String({
			description: "Shell command run as `bash -c …` in the session cwd. Required.",
		}),
		timeout: Type.Number({
			description: `Watch timeout in seconds. Required. 0 < timeout <= ${MAX_TIMEOUT_SECONDS}. On expiry the process is sent SIGTERM, then SIGKILL ${KILL_GRACE_MS / 1000} s later.`,
			exclusiveMinimum: 0,
			maximum: MAX_TIMEOUT_SECONDS,
		}),
		// Remote mode only, and inert without configuration: the optional host
		// selector — the same literal-union shape pi-remote's routed tools carry.
		...(remoteConfig() !== undefined ? { host: Type.Optional(Type.Union(hostNames().map((name) => Type.Literal(name)))) } : {}),
	}),
	// No executionMode: parallel is right — a batch of on_halt calls must
	// launch concurrently, which is the point.

	async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
		// The abort signal is deliberately ignored (Assumption A8): a watch
		// outlives the turn that started it, and the wake still arrives.
		const command = typeof params.command === "string" ? params.command : "";
		if (command.trim().length === 0) {
			throw new Error("command must be a non-empty shell command");
		}
		const timeout = validateTimeout(params.timeout, MAX_TIMEOUT_SECONDS);
		const hostParam = typeof params.host === "string" ? params.host : undefined;
		// The per-host registry: the requested host's watchdog, else the current
		// environment's host's (the environment axis). In a LOCAL environment
		// `currentEnvHost()` is undefined and the lookup misses — the local watchdog
		// (bound under null) serves, so a local `on_halt` spawns a local `bash -c`
		// and its wake carries no host label; unconfigured behaves the same.
		const watchdog = watchdogs.get(hostParam ?? currentEnvHost() ?? null) ?? watchdogs.get(null);
		if (!watchdog) {
			throw new Error("on_halt: no watchdog bound (the extension was not registered)");
		}
		// Narrowed to the fields used, so tests can pass a bare stub.
		const toolCtx = ctx as HaltToolContext | undefined;
		const cwd = toolCtx?.cwd ?? process.cwd();
		const sessionManager = toolCtx?.sessionManager;
		const currentSessionId = typeof sessionManager?.getSessionId === "function" ? sessionManager.getSessionId() : undefined;
		const rootSessionId = rootSessionIdForProcess(process.env, currentSessionId);
		const { id, pid, spawnError } = watchdog.watch({ command, cwd, timeoutMs: timeout * 1000, ...(rootSessionId !== undefined ? { rootSessionId } : {}) });
		// The spawn-failed ack fires when the spawn threw. A remote watch's pid
		// arrives with the tunnel's terminal frame, so an undefined pid alone is
		// not a failure signal once remote mode is configured; locally it keeps
		// today's meaning — a spawn that could not start at all (e.g. bash
		// missing from PATH).
		const remoteConfigured = remoteConfig() !== undefined;
		if (spawnError !== undefined || (pid === undefined && !remoteConfigured)) {
			// The spawn failed: the watchdog has sent its error wake, but the
			// tool result must not ack a watch that is not watching — a green
			// "Watching …" here would tell the model to end its turn waiting for
			// a message that never comes.
			return {
				content: [{
					type: "text",
					text: `Failed to start "${command}" (watch ${id}): the background process could not be spawned — ` +
						`the [on_halt] error message names the spawn failure. No watch is running; do not wait for a result, ` +
						`and do not retry in a loop without reading the spawn error.`,
				}],
				details: { id, command, timeout, pid, status: "spawn-failed" as const, ...(spawnError !== undefined ? { spawnError } : {}) },
				isError: true,
			};
		}
		const pidClause = pid !== undefined ? `pid ${pid}, ` : "";
		const text =
			`Watching "${command}" as ${id} (${pidClause}timeout ${timeout}s). This runs in the background — do not poll, sleep, or re-run it. ` +
			`End your turn now: an [on_halt] message arrives with the outcome (success, error, or timed out) and the captured output when the process finishes.`;
		return {
			content: [{ type: "text", text }],
			details: { id, command, timeout, pid, status: "watching" as const },
		};
	},

	renderCall(args, theme) {
		const raw = typeof args.command === "string" ? args.command : "";
		const command = raw.length > 60 ? `${raw.slice(0, 57)}…` : raw;
		const argsText = typeof args.timeout === "number" ? `${command} (${args.timeout}s)` : command || "…";
		const text = theme.fg("toolTitle", theme.bold("on_halt ")) + theme.fg("muted", argsText);
		return new Text(text, 0, 0);
	},

	renderResult(result, _options, theme) {
		const details = result.details as { id?: string; command?: string; timeout?: number; status?: string; spawnError?: string } | undefined;
		if (details?.status === "spawn-failed") {
			// Never paint a failed spawn green: the watch never started. The
			// model-facing wake carries the full spawn error; the TUI line gets
			// its first line so a terminal reader sees the cause too.
			const cause = details.spawnError !== undefined && details.spawnError.length > 0 ? `: ${details.spawnError.split("\n")[0]}` : "";
			return new Text(theme.fg("warning", `✗ spawn failed — ${details!.command} (watch ${details!.id} never started${cause})`), 0, 0);
		}
		if (details?.status !== "watching") {
			// Covers pi's own error results, which carry details: {} —
			// rendering those as a green success would hide the failure.
			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "", 0, 0);
		}
		return new Text(
			theme.fg("success", `✓ watching ${details!.id} — ${details!.command} (timeout ${details!.timeout}s, end your turn)`),
			0,
			0,
		);
	},
});

export default function (pi: ExtensionAPI): void {
	// Fire-and-forget and synchronously throwing once the runtime is invalidated
	// (/reload, new/switched session). An uncaught throw from a process-exit
	// callback reaches pi's uncaughtException handler and exits pi itself.
	const send = (text: string): void => {
		try {
			pi.sendUserMessage(text, { deliverAs: "steer" });
		} catch {}
	};
	// Publish every live watch id into the process-wide registry
	// (lib/on-halt-watches.ts) and into the run's durable live-watch
	// snapshot (subagent-herdr/live-watches.ts), so both the completion
	// loop in this process and the parent's approval guard in another
	// can tell a turn that ended to WAIT for a wake from one that ended
	// to report. The hooks mutate the registry first and publish the
	// resulting set; publication failures are invalidated and never
	// thrown into the watchdog.
	const hooks = createLiveWatchHooks(process.env);
	setWatchdog(createWatchdog({ ...createSpawnEffects(send), ...hooks }));
	// Remote mode: one watchdog per configured host, each watching through that
	// host's tunnel — `opsFor` runs at watch time, so a tunnel that is not up
	// yet errors the watch loudly instead of falling back to local. Which one
	// ANSWERS is the environment's: a local environment the local watchdog
	// bound above, a remote environment the environment's host (a per-call
	// `host` overrides). Inert without configuration: nothing registers here,
	// and the local watchdog serves every watch.
	if (remoteConfig() !== undefined) {
		for (const host of hostNames()) {
			setWatchdogFor(host, createWatchdog({ ...createRemoteHaltEffects(send, host), ...hooks }));
		}
	}
	pi.registerTool(onHaltTool);
}