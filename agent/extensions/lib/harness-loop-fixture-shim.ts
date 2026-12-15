/**
 * harness-loop-fixture-shim — the deterministic fixture's CHILD process: the
 * loop's own process runs the gate with a scrubbed env (no provider keys, no
 * agent env), and the candidate's module loads HERE — its top-level side
 * effects land in this child, never in the loop's. Spawned synchronously by
 * `harness-loop-fixtures.ts` (`spawnSync(process.execPath, [this file,
 * candidateDir, payloadJson])`); argv[2] is the candidate dir, argv[3] the
 * JSON payload: `{ kind: "wake", scope }` (the candidate's `segmentTasks`
 * over the reused spec, the distance to the recorded expected count) or
 * `{ kind: "corpus", rule }` (the candidate's guard decision over the
 * recorded corpus, the decisionDistance to the recorded baseline). The
 * metric is ONE JSON line on stdout: `{"metric":N}` or `{"metric":null}` — a
 * load/shape failure is null, the parent reads NaN, and the gate's
 * worse-is-larger rule fires.
 *
 * @module lib/harness-loop-fixture-shim
 */
import { FIXTURE_SPECS } from "./analytics-fixtures.js";
import {
	CORPUS_BASELINES,
	CORPUS_DECISIONS,
	GUARD_MODULES,
	type CandidateAnalytics,
	decisionDistance,
	loadCandidateModule,
} from "./harness-loop-fixtures.js";

if (import.meta.main) {
	const [candidateDir, payloadText] = process.argv.slice(2);
	let metric: number = Number.NaN;
	try {
		const payload = JSON.parse(payloadText ?? "") as { kind?: string; scope?: string; rule?: string };
		if (payload.kind === "wake" && typeof payload.scope === "string") {
			const spec = FIXTURE_SPECS.find((candidate) => candidate.scope === payload.scope);
			const mod = spec === undefined ? null : loadCandidateModule<CandidateAnalytics>(candidateDir, "extensions/lib/analytics.ts");
			if (spec !== undefined && mod !== null && typeof mod.segmentTasks === "function") {
				metric = Math.abs(mod.segmentTasks(spec.spec).length - spec.expected);
			}
		} else if (payload.kind === "corpus" && typeof payload.rule === "string") {
			const moduleName = GUARD_MODULES[payload.rule];
			const decisions = moduleName === undefined ? undefined : CORPUS_DECISIONS[payload.rule];
			const baseline = moduleName === undefined ? undefined : CORPUS_BASELINES[payload.rule];
			const mod = moduleName === undefined ? null : loadCandidateModule<unknown>(candidateDir, `extensions/lib/${moduleName}.ts`);
			if (decisions !== undefined && baseline !== undefined && mod !== null) {
				metric = decisionDistance(decisions(mod), baseline);
			}
		}
	} catch {
		metric = Number.NaN;
	}
	process.stdout.write(`${JSON.stringify({ metric: Number.isFinite(metric) ? metric : null })}\n`);
}