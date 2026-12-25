/**
 * The footer-cwd override seam: pi-remote publishes the cwd the footer should
 * show, model-fallback's footer reads it.
 *
 * **Why `globalThis` + `Symbol.for`:** pi loads each extension through its
 * OWN jiti instance with `moduleCache: false`, so module-level state is NOT
 * shared between extensions — two imports of this module in different
 * extensions are two independent copies. The house carrier for cross-extension
 * state is therefore `globalThis` keyed by a registered symbol (precedents:
 * `lib/on-halt-watches.ts`, `model-fallback/served.ts`). A plain `Symbol()`
 * would be per-module-copy and share nothing; `Symbol.for` is process-wide.
 *
 * The seam is a provider, not a stored value: pi-remote registers a function
 * that reads the live remote cwd at call time, so the footer never shows a
 * stale snapshot taken at registration. `undefined` (no provider, or a
 * provider returning `undefined`) means "no override — fall back to the
 * local cwd"; a throwing provider reads as the literal placeholder
 * `"(cwd unavailable)"`, never as `undefined` (which the footer would treat
 * as "use the local cwd"). Every failure is contained: a throwing
 * provider or listener must never crash a pi-remote handler or a footer
 * render.
 *
 * `formatRemoteCwdForFooter` formats a *remote* (POSIX) path, so it uses
 * `node:path`'s `posix` operations only. The client's path semantics — on
 * Windows, `resolve`/`relative` against drive letters and backslashes — would
 * mangle a remote `/home/...` path, so the platform path functions must not
 * be used here.
 *
 * Imports only `node:path` (the `posix` surface). No pi package, no lib
 * module — so no lib-internal import cycle.
 *
 * @module extensions/lib/footer-cwd
 */
import { posix } from "node:path";

const STATE_KEY = Symbol.for("dotpi.footer-cwd");

interface FooterCwdState {
	provider: (() => string | undefined) | undefined;
	listeners: Set<() => void>;
}

function state(): FooterCwdState {
	const g = globalThis as Record<symbol, FooterCwdState | undefined>;
	return (g[STATE_KEY] ??= { provider: undefined, listeners: new Set() });
}

/** Register (or, with `undefined`, clear) the provider of the footer-cwd override. */
export function setFooterCwdOverrideProvider(
	provider: (() => string | undefined) | undefined,
): void {
	state().provider = provider;
}

/**
 * The current footer-cwd override, or `undefined` when there is none.
 * A throwing provider is contained: it reads as the placeholder
 * `"(cwd unavailable)"`, never as `undefined` (which the footer would
 * treat as "use the local cwd") and never as a throw.
 */
export function footerCwdOverride(): string | undefined {
	const provider = state().provider;
	if (!provider) return undefined;
	try {
		const value = provider();
		return typeof value === "string" ? value : undefined;
	} catch {
		return "(cwd unavailable)";
	}
}

/**
 * Register a listener for override changes. Returns an idempotent
 * unsubscribe function. A listener that throws is contained by
 * {@link notifyFooterCwdOverrideChanged}.
 */
export function onFooterCwdOverrideChange(listener: () => void): () => void {
	const listeners = state().listeners;
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/**
 * Notify every registered listener that the override may have changed.
 * Never throws into its callers: a throwing listener is contained and the
 * remaining listeners still run.
 */
export function notifyFooterCwdOverrideChanged(): void {
	try {
		for (const listener of [...state().listeners]) {
			try {
				listener();
			} catch {
				// Contained: one bad listener must not block the rest.
			}
		}
	} catch {
		// Contained: notify must never throw into pi-remote handlers.
	}
}

/**
 * Format a remote (POSIX) cwd for the footer, mirroring pi's
 * `formatCwdForFooter` but on `posix` semantics: home itself becomes `~`,
 * descendants become `~/…`, and anything outside home is returned unchanged.
 * A sibling-prefix path (`/home/u-other` against home `/home/u`) is outside
 * home — the `..` relative result keeps it unchanged.
 */
export function formatRemoteCwdForFooter(cwd: string, home: string | undefined): string {
	if (!home) return cwd;
	const relativeToHome = posix.relative(posix.normalize(home), posix.normalize(cwd));
	if (relativeToHome === "") return "~";
	if (
		relativeToHome === ".." ||
		relativeToHome.startsWith(`../`) ||
		posix.isAbsolute(relativeToHome)
	) {
		return cwd;
	}
	return `~/${relativeToHome}`;
}

/** @internal — test seam: clear the provider and every listener between tests. */
export function resetFooterCwdOverrideForTesting(): void {
	const s = state();
	s.provider = undefined;
	s.listeners.clear();
}
