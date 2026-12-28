/**
 * Task 7 (k25 / remote-resource-view): real-tunnel proof of the virtual
 * remote-resource view through a real `PI_TEST_BIN` child.
 *
 * The child is a real `pi --mode rpc --no-session --offline --approve`
 * process whose `ssh` is shadowed by a shim that prepends
 * `-F "$PI_REMOTE_E2E_SSH_CONFIG"` and strips the legacy `-n <file>` pair
 * (the same shim shape as multi-host.test.ts). The child's project seeds
 * local-A markers (A_SKILL / A_CONTEXT / a collision file) and the dev
 * container seeds remote-B markers (B_SKILL / B_CONTEXT / ancestor
 * context+skill / collision + B-only files). Probes are model-free:
 * `get_commands` mirrors `resourceLoader.getSkills()`, `get_messages`
 * shows the expanded prompt, and RPC `bash` rides the child's tunnel.
 * TUI-only autocomplete has no RPC surface, so the `/` autocomplete data
 * source is covered here through `get_commands` and its refresh through
 * the unit suites (`remote-autocomplete.test.ts`).
 *
 * Self-skips without `PI_REMOTE_E2E=1` and `PI_TEST_BIN`; run through:
 *   PI_TEST_BIN=/home/joseph/.bun/bin/pi bash agent/extensions/pi-remote/e2e/run.sh
 *   PI_TEST_BIN=<candidate-pi> bash agent/extensions/pi-remote/e2e/run.sh
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn as nodeSpawn, execSync, type ChildProcess } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

if (process.env.PI_REMOTE_E2E === "1" && !process.env.PI_TEST_BIN) {
	throw new Error("PI_TEST_BIN is required when PI_REMOTE_E2E=1");
}
const live = process.env.PI_REMOTE_E2E === "1" && process.env.PI_TEST_BIN ? describe : describe.skip;
const PI_TEST_BIN = process.env.PI_TEST_BIN ?? "";
const DEV = "dev";
const FIXTURE = "/srv/e2e-dev/rv-root/rv-fixture";
const e2eTest = (name: string, fn: () => Promise<void>, timeout = 120_000): void => {
	test(name, fn, timeout);
};

const EXT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

const SSH_SHIM = [
	"#!/usr/bin/env bash",
	"# e2e shim: prepend -F (the harness ssh config) and strip the `-n <file>` pair",
	"args=(); skip=0",
	'for a in "$@"; do',
	"  if [ $skip -eq 1 ]; then skip=0; continue; fi",
	'  if [ "$a" = "-n" ]; then skip=1; continue; fi',
	'  args+=("$a")',
	"done",
	'exec /usr/bin/ssh -F "$PI_REMOTE_E2E_SSH_CONFIG" "${args[@]}"',
	"",
].join("\n");

function skillMd(name: string, description: string, body: string): string {
	return `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
}

function sshConfig(): string {
	const config = process.env.PI_REMOTE_E2E_SSH_CONFIG;
	if (!config) throw new Error("PI_REMOTE_E2E_SSH_CONFIG is unset — run the suite through agent/extensions/pi-remote/e2e/run.sh");
	return config;
}

/** Seed one remote-B file over ssh (stdin), creating parent dirs first. */
function seedRemote(remotePath: string, content: string): void {
	const dir = remotePath.slice(0, remotePath.lastIndexOf("/"));
	execSync(`ssh -F ${JSON.stringify(sshConfig())} -o BatchMode=yes agent@${DEV} ${JSON.stringify(`mkdir -p ${dir}`)}`, { stdio: "ignore" });
	execSync(`ssh -F ${JSON.stringify(sshConfig())} -o BatchMode=yes agent@${DEV} ${JSON.stringify(`cat > ${remotePath}`)}`, { input: content, stdio: ["pipe", "ignore", "ignore"] });
}

function seedRemoteFixture(): void {
	seedRemote(`${FIXTURE}/AGENTS.md`, "B_CONTEXT_MARKER\n");
	seedRemote(`${FIXTURE}/.pi/skills/b-skill/SKILL.md`, skillMd("b-skill", "B_SKILL_DESC", "B_SKILL_MARKER body"));
	seedRemote(`${FIXTURE}/.pi/skills/collision-skill/SKILL.md`, skillMd("collision-skill", "B_COLLISION_DESC", "B_COLLISION_MARKER body"));
	seedRemote(`${FIXTURE}/collision.txt`, "B_COLLISION_BYTES\n");
	seedRemote(`${FIXTURE}/b-only.txt`, "B_ONLY_MARKER\n");
	// Ancestor of the fixture cwd: /srv/e2e-dev/rv-root (writable by the remote agent).
	seedRemote("/srv/e2e-dev/rv-root/AGENTS.md", "B_ANCESTOR_CONTEXT_MARKER\n");
	seedRemote("/srv/e2e-dev/rv-root/.agents/skills/ancestor-skill/SKILL.md", skillMd("ancestor-skill", "B_ANCESTOR_DESC", "B_ANCESTOR_MARKER body"));
}

function cleanupRemoteFixture(): void {
	try {
		execSync(`ssh -F ${JSON.stringify(sshConfig())} -o BatchMode=yes agent@${DEV} ${JSON.stringify(`rm -rf /srv/e2e-dev/rv-root`)}`, { stdio: "ignore", timeout: 15_000 });
	} catch {
		// Best effort: a down tunnel must not mask a test result.
	}
}

interface Child {
	proc: ChildProcess;
	stdout: string;
	stderr: string;
	out: string;
	project: string;
}

const DRIVER_SOURCE = `import { writeFileSync } from "node:fs";
import { getRemoteResourceProvider, isRemoteResourceMode } from "${EXT_DIR}/lib/remote-resource-view.js";
const OUT = process.env.E2E_DRIVER_OUT!;
export default function (pi) {
  pi.on("session_start", async () => {
    const provider = getRemoteResourceProvider();
    const current = provider?.current();
    writeFileSync(OUT, JSON.stringify({
      mode: isRemoteResourceMode(),
      registered: Boolean(provider),
      key: current?.key ?? null,
      host: current?.host ?? null,
      cwd: current?.cwd ?? null,
      error: current?.error ?? null,
      skills: current?.skills.map((s) => s.name) ?? null,
      contextFiles: current?.contextFiles.map((f) => ({ path: f.path, content: f.content })) ?? null,
    }) + "\\n");
  });
}
`;

function bootChild(): Child {
	const root = mkdtempSync(path.join(tmpdir(), "pi-remote-rv-"));
	const project = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	const shimDir = path.join(project, ".pi", "bin");
	const driverDir = path.join(agentDir, "driver");
	mkdirSync(driverDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	// The stock CLI may force project trust off while remote mode is active; seed
	// the project as trusted so a later local switch can restore local-A resources.
	writeFileSync(path.join(agentDir, "trust.json"), JSON.stringify({ [project]: true }));
	writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
	// Load only pi-remote plus its lib dependency from the worktree as global
	// extensions. Stock pi's resource pre-pass loads global extensions; a
	// project extension is not registered early enough for the bridge.
	// The driver also lives under the agent dir, not the project: in remote
	// mode, `packageManager.resolveLocalExtensionSource` drops any `-e` path
	// outside agentDir / ~/.agents via `allowLocalResource` (the pre-provider
	// fallback), so a project/.pi driver never loads on either launch path
	// even though pi-remote itself registers the provider. That drop is the
	// fail-closed local-A containment working as designed — not a loader bug.
	mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
	cpSync(path.join(REPO_ROOT, "agent", "extensions", "pi-remote"), path.join(agentDir, "extensions", "pi-remote"), { recursive: true });
	cpSync(path.join(REPO_ROOT, "agent", "extensions", "pi-better-edit"), path.join(agentDir, "extensions", "pi-better-edit"), { recursive: true });
	cpSync(path.join(REPO_ROOT, "agent", "extensions", "lib"), path.join(agentDir, "extensions", "lib"), { recursive: true });
	const globalSkill = path.join(agentDir, "skills", "rv-global", "global-skill");
	mkdirSync(globalSkill, { recursive: true });
	writeFileSync(path.join(globalSkill, "SKILL.md"), skillMd("global-skill", "GLOBAL_SKILL_DESC", "GLOBAL_SKILL_MARKER body"));
	// Local-A markers.
	mkdirSync(path.join(project, ".pi", "skills", "a-skill"), { recursive: true });
	writeFileSync(path.join(project, ".pi", "skills", "a-skill", "SKILL.md"), skillMd("a-skill", "A_SKILL_DESC", "A_SKILL_MARKER body"));
	mkdirSync(path.join(project, ".pi", "skills", "collision-skill"), { recursive: true });
	writeFileSync(path.join(project, ".pi", "skills", "collision-skill", "SKILL.md"), skillMd("collision-skill", "A_COLLISION_DESC", "A_COLLISION_MARKER body"));
	writeFileSync(path.join(project, "AGENTS.md"), "A_CONTEXT_MARKER\n");
	writeFileSync(path.join(project, "collision.txt"), "A_COLLISION_BYTES\n");
	writeFileSync(path.join(project, ".pi", "settings.json"), JSON.stringify({ remoteAgent: [`agent@${DEV}`] }));
	mkdirSync(shimDir, { recursive: true });
	writeFileSync(path.join(shimDir, "ssh"), SSH_SHIM);
	chmodSync(path.join(shimDir, "ssh"), 0o755);
	writeFileSync(path.join(driverDir, "driver.ts"), DRIVER_SOURCE);
	const out = path.join(project, "driver-out.json");
	const proc = nodeSpawn(PI_TEST_BIN, ["--mode", "rpc", "--no-session", "--offline", "--approve", "-e", path.join(driverDir, "driver.ts")], {
		cwd: project,
		env: {
			...process.env,
			PATH: `${shimDir}:${process.env.PATH}`,
			PI_REMOTE_E2E_SSH_CONFIG: sshConfig(),
			PI_REMOTE_ENV: DEV,
			// Seed the tunnel's live cwd at connect (the descendant-inherit seam),
			// so discovery roots at the fixture, not the agent's launch dir.
			PI_REMOTE_CWD: JSON.stringify({ [DEV]: FIXTURE }),
			PI_CODING_AGENT_DIR: agentDir,
			E2E_DRIVER_OUT: out,
			ANTHROPIC_API_KEY: "test"
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	const child: Child = { proc, stdout: "", stderr: "", out, project };
	proc.stdout?.on("data", (b) => void (child.stdout += b.toString()));
	proc.stderr?.on("data", (b) => void (child.stderr += b.toString()));
	return child;
}
function childOutput(child: Child): string {
	return `child stderr: ${child.stderr.slice(0, 10000)}\nchild stdout: ${child.stdout.slice(0, 10000)}`;
}

async function rpcCall(child: Child, id: number, command: Record<string, unknown>): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`rpc ${String(command.type)} timed out\n${childOutput(child)}`)), 30_000);
		const onData = (b: Buffer): void => {
			for (const line of b.toString().split("\n")) {
				if (!line.trim()) continue;
				try {
					const msg = JSON.parse(line) as { id?: number; type?: string };
					if (msg.id === id && msg.type === "response") {
						clearTimeout(timer);
						child.proc.stdout?.off("data", onData);
						resolve(msg);
					}
				} catch {
					// Not JSON (banner) — ignore.
				}
			}
		};
		child.proc.stdout?.on("data", onData);
		child.proc.stdin?.write(JSON.stringify({ id, ...command }) + "\n");
	});
}

async function waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 500));
	}
	throw new Error(`timed out waiting for ${what}`);
}

type CommandEntry = { name: string; description?: string; source?: string };
async function getCommands(child: Child, id: number): Promise<CommandEntry[]> {
	const res = await rpcCall(child, id, { type: "get_commands" });
	if (res.success !== true) throw new Error(`get_commands failed: ${String(res.error)}`);
	return ((res.data as { commands?: CommandEntry[] } | undefined)?.commands ?? []);
}

async function getMessages(child: Child, id: number): Promise<unknown[]> {
	const res = await rpcCall(child, id, { type: "get_messages" });
	if (res.success !== true) throw new Error(`get_messages failed: ${String(res.error)}`);
	return ((res.data as { messages?: unknown[] } | undefined)?.messages ?? []);
}

function messagesText(messages: unknown[]): string {
	return JSON.stringify(messages);
}

async function waitForCommands(child: Child, predicate: (names: string[]) => boolean, what: string): Promise<CommandEntry[]> {
	const deadline = Date.now() + 60_000;
	let last: CommandEntry[] = [];
	while (Date.now() < deadline) {
		if (child.proc.exitCode !== null || child.proc.signalCode !== null) {
			throw new Error(`child exited (code=${child.proc.exitCode} signal=${child.proc.signalCode}) while waiting for ${what}\n${childOutput(child)}`);
		}
		try {
			last = await getCommands(child, Math.floor(Math.random() * 1_000_000) + 10);
			if (predicate(last.map((c) => c.name))) return last;
		} catch {
			// Session not bound yet — keep polling.
		}
		await new Promise((r) => setTimeout(r, 500));
	}
	throw new Error(`timed out waiting for ${what}; last commands: ${JSON.stringify(last.map((c) => c.name))}\n${childOutput(child)}`);
}

live("remote-resource-view over a real PI_TEST_BIN tunnel", () => {
	afterAll(() => cleanupRemoteFixture());

	e2eTest("startup before session_start: remote-B view, no local-A skills, global + ancestor skills", async () => {
		seedRemoteFixture();
		const child = bootChild();
		try {
			await waitFor(() => existsSync(child.out), 60_000, "driver session_start record").catch((error) => {
				throw new Error(`${error instanceof Error ? error.message : String(error)}\nchild stderr: ${child.stderr}\nchild stdout: ${child.stdout}`);
			});
			const record = JSON.parse(readFileSync(child.out, "utf8")) as Record<string, unknown>;
			expect(record.mode).toBe(true);
			expect(record.registered).toBe(true);
			expect(record.cwd).toBe(FIXTURE);
			expect(record.error).toBeNull();
			expect(record.skills as string[]).toContain("b-skill");
			expect(record.skills as string[]).toContain("ancestor-skill");
			expect(record.skills as string[]).not.toContain("a-skill");
			const contextFiles = record.contextFiles as Array<{ path: string; content: string }>;
			expect(contextFiles.some((f) => f.path === `${FIXTURE}/AGENTS.md` && f.content.includes("B_CONTEXT_MARKER"))).toBe(true);
			expect(contextFiles.some((f) => f.path === "/srv/e2e-dev/rv-root/AGENTS.md" && f.content.includes("B_ANCESTOR_CONTEXT_MARKER"))).toBe(true);
			expect(contextFiles.some((f) => f.content.includes("A_CONTEXT_MARKER"))).toBe(false);
			const commands = await waitForCommands(child, (names) => names.includes("skill:b-skill"), "skill:b-skill in get_commands");
			const names = commands.map((c) => c.name);
			expect(names).toContain("skill:b-skill");
			expect(names).toContain("skill:collision-skill");
			expect(names).toContain("skill:global-skill");
			expect(names).toContain("skill:ancestor-skill");
			expect(names).not.toContain("skill:a-skill");
			expect(commands.find((c) => c.name === "skill:b-skill")?.description).toBe("B_SKILL_DESC");
			expect(commands.find((c) => c.name === "skill:collision-skill")?.description).toBe("B_COLLISION_DESC");
			const bash = await rpcCall(child, 101, { type: "bash", command: "pwd" });
			expect(String((bash.data as { output?: string } | undefined)?.output ?? "")).toContain(FIXTURE);
			const cat = await rpcCall(child, 102, { type: "bash", command: "cat collision.txt" });
			expect(String((cat.data as { output?: string } | undefined)?.output ?? "")).toContain("B_COLLISION_BYTES");
			expect(readFileSync(path.join(child.project, "collision.txt"), "utf8")).toContain("A_COLLISION_BYTES");
		} finally {
			child.proc.kill("SIGTERM");
		}
	}, 180_000);

	e2eTest("direct and queued /skill: expand from the remote snapshot, never local-A", async () => {
		seedRemoteFixture();
		const child = bootChild();
		try {
			await waitForCommands(child, (names) => names.includes("skill:b-skill"), "skill:b-skill in get_commands");
			const direct = await rpcCall(child, 201, { type: "prompt", message: "/skill:b-skill direct-marker" });
			expect(direct.success).toBe(true);
			const steer = await rpcCall(child, 202, { type: "steer", message: "/skill:b-skill queued-marker" });
			expect(steer.success).toBe(true);
			const deadline = Date.now() + 60_000;
			let expanded = false;
			while (Date.now() < deadline && !expanded) {
				const text = messagesText(await getMessages(child, 203).catch(() => []));
				expanded = text.includes("B_SKILL_MARKER") && text.includes("direct-marker") && text.includes("queued-marker");
				if (!expanded) await new Promise((r) => setTimeout(r, 500));
			}
			const messages = await getMessages(child, 204);
			const text = messagesText(messages);
			expect(text).toContain("B_SKILL_MARKER");
			expect(text).toContain("direct-marker");
			expect(text).toContain("queued-marker");
			expect(text).not.toContain("A_SKILL_MARKER");
		} finally {
			child.proc.kill("SIGTERM");
		}
	}, 180_000);

	e2eTest("/remote-env switch restores local-A and returns to remote-B", async () => {
		seedRemoteFixture();
		const child = bootChild();
		try {
			await waitForCommands(child, (names) => names.includes("skill:b-skill"), "skill:b-skill in get_commands");
			const localSwitch = await rpcCall(child, 301, { type: "prompt", message: "/remote-env local" });
			expect(localSwitch.success).toBe(true);
			await waitForCommands(child, (names) => names.includes("skill:a-skill") && !names.includes("skill:b-skill"), "local-A skills after /remote-env local");
			const remoteSwitch = await rpcCall(child, 302, { type: "prompt", message: `/remote-env agent@${DEV} ${FIXTURE}` });
			expect(remoteSwitch.success).toBe(true);
			await waitForCommands(child, (names) => names.includes("skill:b-skill") && !names.includes("skill:a-skill"), "remote-B skills after switching back");
		} finally {
			child.proc.kill("SIGTERM");
		}
	}, 180_000);

	e2eTest("down tunnel: no local-A fallback; recovery restores remote-B", async () => {
		seedRemoteFixture();
		const child = bootChild();
		try {
			await waitForCommands(child, (names) => names.includes("skill:b-skill"), "skill:b-skill in get_commands");
			execSync("docker stop pi-remote-e2e-dev", { stdio: "ignore" });
			try {
				await new Promise((r) => setTimeout(r, 4_000));
				const commands = await getCommands(child, 401);
				const names = commands.map((c) => c.name);
				expect(names).not.toContain("skill:a-skill");
				expect(names).not.toContain("skill:b-skill");
				const down = await rpcCall(child, 402, { type: "bash", command: "cat collision.txt" }).catch((error) => ({ success: false, error: String(error) }));
				const downOutput = String((down.data as { output?: string } | undefined)?.output ?? down.error ?? "");
				expect(downOutput).not.toContain("A_COLLISION_BYTES");
				expect(downOutput).not.toContain("B_COLLISION_BYTES");
			} finally {
				execSync("docker start pi-remote-e2e-dev", { stdio: "ignore" });
			}
			await waitForCommands(child, (names) => names.includes("skill:b-skill") && !names.includes("skill:a-skill"), "skill:b-skill after dev recovery");
		} finally {
			child.proc.kill("SIGTERM");
		}
	}, 240_000);
});
