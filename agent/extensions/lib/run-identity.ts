/**
 * The run record's identity grammar — the single mint for both id shapes.
 *
 * `RUN_ID_PATTERN` and `CARD_ID_PATTERN` are declared here, once, and every
 * consumer imports them: `subagent-herdr/rundir.ts` (the run-dir contract,
 * which applies the grammar through `readRunRecordFromDisk` and
 * `listRunCandidates`) and `kanban/lib.ts` (the board, which mints card ids
 * and validates linked run ids). Two mints of one grammar drift; one mint
 * cannot.
 *
 * Zero imports — not even `node:` — so the lib/-imports-no-pi rule holds and
 * this module can never join a lib/ import cycle.
 *
 * @module lib/run-identity
 */

/**
 * The run-id shape `subagent-herdr`'s `makeRunId` mints. Strict: it is joined
 * into a path, so a value outside this shape must never reach a path join or a
 * filesystem read. Shared with the notice grammar (`sub-` + four hex).
 */
export const RUN_ID_PATTERN = /^sub-[0-9a-f]{4}$/;

/**
 * The kanban card id shape (`k3`): `k` plus a positive integer, no leading
 * zero. The shape is part of the run record and the seam: the spawn seam
 * validates a card id against it, and the board mints ids with it.
 */
export const CARD_ID_PATTERN = /^k([1-9][0-9]*)$/;