/**
 * analytics-gate — the two-split acceptance gate over the fixture suite: the
 * improvement loop's acceptance mechanism.
 *
 * The loop: trace → diagnose → patch → validate against a held-out split →
 * The loop: trace → diagnose → patch → validate against a held-out split →
 * accept or roll back; the provenance is the record. A candidate config is
 * ACCEPTED only when the held-in fixtures resolve — every held-in fixture's
 * candidate metric matches its recorded baseline (the recorded outcome
 * reproduced; distance 0 on the suite's metric — a candidate that merely
 * beats the recorded failure distance still miscounts) — AND the held-out
 * fixtures show no regression: no held-out fixture gets worse — a non-finite
 * metric counts as worse. A rejected candidate is logged and the baseline is
 * never touched: the gate is pure — it reads the fixtures' recorded baselines
 * and calls each fixture's {@link Fixture.evaluate} exactly once, with the
 * candidate. An unrecognized split throws — the gate fails closed.
 * The config is opaque: each fixture's {@link Fixture.evaluate} interprets it
 * (the replay driver's job). The verdict is the metric — the resolved ids feed
 * the provenance, and a fixture that improves without reporting ids still
 * resolves, its own id keying the record.
 *
 * @module lib/analytics-gate
 */

/** The candidate config the gate replays the fixtures under: opaque to the gate — each fixture's {@link Fixture.evaluate} interprets it. */
export interface Config {
	readonly [key: string]: unknown;
}

/** Which split a fixture belongs to: `held-in` — the weaknesses the loop targets; `held-out` — the regression guard. */
export type Split = "held-in" | "held-out";

/** One fixture's outcome under one config: the gate's comparison quantity, plus the ids the replay reports resolved. */
export interface FixtureOutcome {
	/** The gate's comparison quantity — lower is better (time-to-complete-task is the headline): a held-in fixture resolves when the candidate's metric equals its baseline, a held-out fixture regresses when it exceeds it. */
	metric: number;
	/** The opportunity ids (task 4) this replay reports resolved — the provenance's id source; `[]` when the replay reports none. */
	resolvedIds: readonly string[];
}

/** One fixture: a task spec with its recorded baseline outcome and the replay that produces the candidate outcome. */
export interface Fixture {
	/** The split it belongs to: {@link Split}. */
	split: Split;
	/** The stable id — the fixture's key (the opportunity-id shape, task 4): the provenance's fallback id. */
	id: string;
	/** What fired: the provenance's `trigger` — the finding that put this fixture in the loop. */
	trigger: string;
	/** The recorded outcome under the baseline config — the reference the candidate is compared against; a held-in fixture resolves when the candidate reproduces it. Never mutated. */
	baseline: FixtureOutcome;
	/** Replays the fixture under a config: the candidate outcome the gate compares against {@link Fixture.baseline}. Called exactly once per fixture. */
	evaluate(config: Config): FixtureOutcome;
}

/** One provenance record: an improvement's stable id, what fired, the measured effect, and the rollback. */
export interface ProvenanceEntry {
	/** The stable id — the rollback key: a resolved opportunity's id (task 4) where the replay reports one, the fixture's own id otherwise. */
	id: string;
	/** What fired: the fixture's {@link Fixture.trigger}. */
	trigger: string;
	/** The measured effect: `"baseline <b> → candidate <c>"` — the numbers the gate compared. */
	effect: string;
	/** The rollback: the baseline value to restore, keyed by the fixture's id. */
	rollback: string;
}

/** The gate's verdict: `accepted` only when held-in resolves AND held-out does not regress; the provenance is the record. */
export interface GateResult {
	/** `accepted = heldInResolved && !heldOutRegressed`. */
	accepted: boolean;
	/** Every held-in fixture's candidate metric is finite and matches its baseline — the recorded outcome reproduced (distance 0); vacuously true with no held-in fixtures. */
	heldInResolved: boolean;
	/** Some held-out fixture's candidate metric is non-finite or strictly worse than its baseline; false with no held-out fixtures. */
	heldOutRegressed: boolean;
	/** One record per resolved id of each held-in fixture that resolves (its candidate metric matches its baseline), in fixture order — the record of what the candidate did, accepted or rejected. */
	provenance: ProvenanceEntry[];
}

/**
 * The two-split acceptance gate: a candidate config is accepted only when the
 * The two-split acceptance gate: a candidate config is accepted only when the
 * held-in fixtures resolve — every held-in fixture's candidate metric matches
 * its recorded baseline (the recorded outcome reproduced) — AND the held-out
 * fixtures show no regression.
 * A rejected candidate is logged (when a `log` is given); the baseline is
 * never touched. Each fixture's {@link Fixture.evaluate} is called exactly
 * once, with the candidate; the verdict is the metric — the resolved ids feed
 * the provenance, and a fixture that resolves without reporting ids still
 * resolves (its own id keys the record). An unrecognized split throws — the
 * gate fails closed.
 *
 * @param fixtures — the fixture suite: the held-in weaknesses and the held-out regression guards, each with its recorded baseline.
 * @param candidate — the candidate config to replay the suite under; each fixture's `evaluate` interprets it.
 * @param log — where the rejection is written when the candidate is rejected; nothing on acceptance.
 */
export function gate(fixtures: readonly Fixture[], candidate: Config, log?: (line: string) => void): GateResult {
	const evaluated = fixtures.map((fixture) => {
		if (fixture.split !== "held-in" && fixture.split !== "held-out") {
			throw new Error(`gate: unrecognized split "${String(fixture.split)}" on fixture "${fixture.id}" — the gate fails closed`);
		}
		return { fixture, outcome: fixture.evaluate(candidate) };
	});
	const heldIn = evaluated.filter(({ fixture }) => fixture.split === "held-in");
	const heldOut = evaluated.filter(({ fixture }) => fixture.split === "held-out");
	const resolved = (entry: { fixture: Fixture; outcome: FixtureOutcome }): boolean => Number.isFinite(entry.outcome.metric) && entry.outcome.metric === entry.fixture.baseline.metric;
	const heldInResolved = heldIn.every(resolved);
	const heldOutRegressed = heldOut.some((entry) => !Number.isFinite(entry.outcome.metric) || entry.outcome.metric > entry.fixture.baseline.metric);
	const provenance: ProvenanceEntry[] = [];
	for (const entry of heldIn.filter(resolved)) {
		const ids = entry.outcome.resolvedIds.length > 0 ? entry.outcome.resolvedIds : [entry.fixture.id];
		for (const id of ids) {
			provenance.push({
				id,
				trigger: entry.fixture.trigger,
				effect: `baseline ${entry.fixture.baseline.metric} → candidate ${entry.outcome.metric}`,
				rollback: `restore baseline ${entry.fixture.baseline.metric} (${entry.fixture.id})`,
			});
		}
	}
	const accepted = heldInResolved && !heldOutRegressed;
	if (!accepted) {
		log?.(`gate: rejected — held-in ${heldInResolved ? "resolved" : "unresolved"}${heldOutRegressed ? ", held-out regressed" : ""}`);
	}
	return { accepted, heldInResolved, heldOutRegressed, provenance };
}