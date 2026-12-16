/**
 * on-halt's Windows kill ruling, owned once: the win32 branch both kill sites
 * used to carry verbatim (on-halt.ts's kill, harness-loop-replay's killGroup).
 * See {@link win32TreeKill} for the ruling itself.
 *
 * @module lib/win32-kill
 */
import { spawn, type SpawnOptions } from "node:child_process";

/** The slice of a spawned child the kill needs: an optional pid (a child that
 * has not spawned yet has none) and the direct kill as fallback — its signal
 * parameter is widened because `ChildProcess.kill`'s is optional. */
export interface KillableChild {
	readonly pid?: number | undefined;
	kill(signal: string | number | undefined): void;
}

/** The real `spawn`, typed to what the ruling needs — the default the tests
 * override with a recorder. */
const realSpawn: (cmd: string, args: string[], opts: { stdio: string; windowsHide: boolean }) => { on(event: string, cb: (code?: number) => void): void } =
	(cmd, args, opts) => spawn(cmd, args, opts as SpawnOptions);

/** on-halt's win32 kill ruling, owned once: Windows has no process-group kill
 * (process.kill(-pid) ESRCHes even detached), so fire `taskkill /F /T /PID`
 * FIRST — once the child is dead, taskkill /T loses its anchor — then the
 * direct child as fallback. Returns true when handled (the caller's fallback
 * is skipped); false off win32, where the caller's POSIX group-kill owns it.
 * The 'error' listener is mandatory: an EventEmitter 'error' with no listener
 * throws and kills pi. */
export function win32TreeKill(
	child: KillableChild,
	signal: string,
	platform: string = process.platform,
	spawnFn: (cmd: string, args: string[], opts: { stdio: string; windowsHide: boolean }) => { on(event: string, cb: (code?: number) => void): void } = realSpawn,
): boolean {
	if (platform !== "win32") return false;
	if (child.pid === undefined) { try { child.kill(signal); } catch { /* race */ } return true; }
	try {
		const tk = spawnFn("taskkill", ["/F", "/T", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
		const fallback = (): void => { try { child.kill(signal); } catch { /* race */ } };
		tk.on("error", fallback);
		tk.on("exit", (code) => { if (code !== 0) fallback(); });
	} catch { try { child.kill(signal); } catch { /* race */ } }
	return true;
}