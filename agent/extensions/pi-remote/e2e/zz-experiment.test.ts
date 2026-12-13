/** Decisive: does the child's own bash tool work (child's tunnel up), and what does the driver see? */
import { writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn as nodeSpawn } from "node:child_process";

const live = process.env.PI_REMOTE_E2E === "1" ? describe : describe.skip;

const DRIVER = `import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writeFile } from "node:fs/promises";
import { Type } from "typebox";
import * as RT from "/home/joseph/.pi/agent/extensions/lib/remote-tunnel.js";

const OUT = process.env.E2E_DRIVER_OUT!;
const lines: string[] = [];
const flush = () => writeFile(OUT, lines.join("\\n") + "\\n").catch(() => {});

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async () => {
    const push = (s: string) => { lines.push(s); void flush(); };
    push("boot-states:" + JSON.stringify(RT.tunnelStates().map((s) => [s.name, s.state])));
    for (let i = 0; i < 16; i++) {
      const states = RT.tunnelStates();
      if (states.length > 0 && states.every((s) => s.state === "ready")) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    push("after-poll:" + JSON.stringify(RT.tunnelStates().map((s) => [s.name, s.state])));
  });
  pi.registerTool(defineTool({
    name: "probe-states",
    description: "print the driver's tunnel states",
    parameters: Type.Object({}),
    async execute() {
      const states = RT.tunnelStates().map((s) => [s.name, s.state, s.detail ?? ""]);
      return { content: [{ type: "text", text: JSON.stringify(states) }] };
    },
  }));
}
`;

live("decisive: child bash + driver states", () => {
	test("the child's bash works; the driver's states", async () => {
		const project = process.env.PI_REMOTE_E2E_PROJECT!;
		const sshConfig = process.env.PI_REMOTE_E2E_SSH_CONFIG!;
		const { setTunnelDepsForTesting, startAll, tunnelStates } = await import(
			"../../lib/remote-tunnel.ts"
		);
		setTunnelDepsForTesting({
			cwd: project,
			spawn: (cmd: string, args: string[], opts: any) =>
				cmd === "ssh" ? nodeSpawn("ssh", ["-F", sshConfig, ...args], opts) : nodeSpawn(cmd, args, opts),
		});
		await startAll(() => {});
		const bad = tunnelStates().filter((s) => s.state !== "ready");
		if (bad.length) throw new Error(`tunnels not ready: ${bad.map((s) => s.name).join(",")}`);

		const shimDir = path.join(project, ".pi", "bin");
		const extDir = path.join(project, ".pi", "extensions");
		mkdirSync(shimDir, { recursive: true });
		mkdirSync(extDir, { recursive: true });
		writeFileSync(
			path.join(shimDir, "ssh"),
			[
				"#!/usr/bin/env bash",
				"# e2e shim: prepend -F (the harness ssh config) and strip the `-n <file>` pair",
				'args=(); skip=0',
				'for a in "$@"; do',
				"  if [ $skip -eq 1 ]; then skip=0; continue; fi",
				'  if [ "$a" = "-n" ]; then skip=1; continue; fi',
				'  args+=("$a")',
				"done",
				'exec /usr/bin/ssh -F "$PI_REMOTE_E2E_SSH_CONFIG" "${args[@]}"',
				"",
			].join("\n"),
		);
		chmodSync(path.join(shimDir, "ssh"), 0o755);
		writeFileSync(path.join(extDir, "zz-driver.ts"), DRIVER);

		const out = path.join(tmpdir(), `e2e-driver-out-${Date.now()}.txt`);
		const child = nodeSpawn(
			"/home/joseph/.bun/bin/pi",
			["--mode", "rpc", "--no-session", "--offline", "-e", path.join(extDir, "zz-driver.ts")],
			{
				cwd: project,
				env: {
					...process.env,
					PATH: `${shimDir}:${process.env.PATH}`,
					PI_REMOTE_E2E_SSH_CONFIG: sshConfig,
					E2E_DRIVER_OUT: out,
				},
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		let resp = "";
		child.stdout?.on("data", (b) => {
			resp += b.toString();
		});
		child.stderr?.on("data", (b) => process.stderr.write(`[child] ${b}`));
		// Give the child time to boot, then call its bash tool + the driver's probe.
		await new Promise((r) => setTimeout(r, 3000));
		const send = (id: number, type: string, payload: Record<string, unknown>): void => {
			child.stdin?.write(JSON.stringify({ id, type, ...payload }) + "\n");
		};
		send(1, "bash", { command: "echo CHILD-BAHS-OK" });
		await new Promise((r) => setTimeout(r, 2500));
		send(2, "tool_call", { name: "probe-states", arguments: {} });
		await new Promise((r) => setTimeout(r, 1500));
		child.kill("SIGTERM");
		await new Promise((r) => setTimeout(r, 500));
		console.log("=== CHILD RESP ===");
		console.log(resp.slice(0, 2000));
		if (existsSync(out)) {
			console.log("=== DRIVER OUT ===");
			console.log(readFileSync(out, "utf8"));
		} else {
			console.log("=== NO DRIVER OUT ===");
		}
	}, 90_000);
});