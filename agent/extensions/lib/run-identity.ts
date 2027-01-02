/**
 * Run and card identity grammars.
 *
 * New run ids are eight lowercase hex digits. Four-digit ids remain a separate
 * legacy/read compatibility shape for existing run directories, notices,
 * ancestry records, and reviewer markers; they are not valid for new mints.
 * This module has no imports so the lib/ dependency rules remain intact.
 *
 * @module lib/run-identity
 */

/** The shape minted and required for newly allocated run ids. */
export const RUN_ID_PATTERN = /^sub-[0-9a-f]{8}$/;

/** The legacy shape accepted only through the compatible/read paths. */
export const LEGACY_RUN_ID_PATTERN = /^sub-[0-9a-f]{4}$/;

/** The shape accepted for persisted/legacy identities and existing-ID authorization. */
export const COMPATIBLE_RUN_ID_PATTERN = /^sub-(?:[0-9a-f]{4}|[0-9a-f]{8})$/;

/** Regex sources for composing notice and marker grammars without drift. */
export const RUN_ID_SOURCE = "sub-[0-9a-f]{8}";
export const LEGACY_RUN_ID_SOURCE = "sub-[0-9a-f]{4}";
export const COMPATIBLE_RUN_ID_SOURCE = "sub-(?:[0-9a-f]{4}|[0-9a-f]{8})";

/** The kanban card id shape (`k3`): `k` plus a positive integer, no leading zero. */
export const CARD_ID_PATTERN = /^k([1-9][0-9]*)$/;
