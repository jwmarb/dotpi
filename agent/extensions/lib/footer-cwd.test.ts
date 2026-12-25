/**
 * Contract tests for the footer-cwd override seam (lib/footer-cwd.ts).
 *
 * The seam is cross-extension: pi-remote publishes, model-fallback's footer
 * reads. These tests pin the provider/listener semantics the two sides rely
 * on — replacement, notification and unsubscription, failure containment
 * (a throwing provider or listener must never crash a caller), reset, and
 * the POSIX `~` formatting of remote cwds, including sibling-prefix paths
 * that a naive prefix check would misread as inside home.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
	footerCwdOverride,
	formatRemoteCwdForFooter,
	notifyFooterCwdOverrideChanged,
	onFooterCwdOverrideChange,
	resetFooterCwdOverrideForTesting,
	setFooterCwdOverrideProvider,
} from "./footer-cwd.js";

beforeEach(resetFooterCwdOverrideForTesting);

describe("footer-cwd provider", () => {
	test("no provider means no override", () => {
		expect(footerCwdOverride()).toBeUndefined();
	});

	test("the provider's live value is returned, not a snapshot", () => {
		let current = "~/a";
		setFooterCwdOverrideProvider(() => current);
		expect(footerCwdOverride()).toBe("~/a");
		current = "~/b";
		expect(footerCwdOverride()).toBe("~/b");
	});

	test("a later provider replaces the earlier one", () => {
		setFooterCwdOverrideProvider(() => "~/first");
		setFooterCwdOverrideProvider(() => "~/second");
		expect(footerCwdOverride()).toBe("~/second");
	});

	test("setting the provider to undefined clears the override", () => {
		setFooterCwdOverrideProvider(() => "~/x");
		expect(footerCwdOverride()).toBe("~/x");
		setFooterCwdOverrideProvider(undefined);
		expect(footerCwdOverride()).toBeUndefined();
	});

	test("a provider returning undefined means no override", () => {
		setFooterCwdOverrideProvider(() => undefined);
		expect(footerCwdOverride()).toBeUndefined();
	});

	test("a throwing provider is contained: the placeholder, never undefined, no throw", () => {
		setFooterCwdOverrideProvider(() => {
			throw new Error("remote cwd unavailable");
		});
		expect(() => footerCwdOverride()).not.toThrow();
		expect(footerCwdOverride()).toBe("(cwd unavailable)");
		expect(footerCwdOverride()).not.toBeUndefined();
	});
});

describe("footer-cwd listeners", () => {
	test("notify calls every registered listener", () => {
		let first = 0;
		let second = 0;
		onFooterCwdOverrideChange(() => {
			first++;
		});
		onFooterCwdOverrideChange(() => {
			second++;
		});
		notifyFooterCwdOverrideChanged();
		expect(first).toBe(1);
		expect(second).toBe(1);
	});

	test("unsubscription stops that listener only, and is idempotent", () => {
		let kept = 0;
		let dropped = 0;
		const unsubscribe = onFooterCwdOverrideChange(() => {
			dropped++;
		});
		onFooterCwdOverrideChange(() => {
			kept++;
		});
		unsubscribe();
		unsubscribe();
		notifyFooterCwdOverrideChanged();
		expect(dropped).toBe(0);
		expect(kept).toBe(1);
	});

	test("a throwing listener is contained and later listeners still run", () => {
		let after = 0;
		onFooterCwdOverrideChange(() => {
			throw new Error("listener boom");
		});
		onFooterCwdOverrideChange(() => {
			after++;
		});
		expect(() => notifyFooterCwdOverrideChanged()).not.toThrow();
		expect(after).toBe(1);
	});

	test("notify with no listeners does not throw", () => {
		expect(() => notifyFooterCwdOverrideChanged()).not.toThrow();
	});
});

describe("resetFooterCwdOverrideForTesting", () => {
	test("reset clears the provider and every listener", () => {
		let called = 0;
		setFooterCwdOverrideProvider(() => "~/x");
		onFooterCwdOverrideChange(() => {
			called++;
		});
		resetFooterCwdOverrideForTesting();
		expect(footerCwdOverride()).toBeUndefined();
		notifyFooterCwdOverrideChanged();
		expect(called).toBe(0);
	});
});

describe("formatRemoteCwdForFooter", () => {
	const HOME = "/home/u";

	test("~ for the home directory itself", () => {
		expect(formatRemoteCwdForFooter(HOME, HOME)).toBe("~");
	});

	test("~/… for a path inside home, with POSIX separators", () => {
		expect(formatRemoteCwdForFooter("/home/u/agent", HOME)).toBe("~/agent");
		expect(formatRemoteCwdForFooter("/home/u/a/b", HOME)).toBe("~/a/b");
	});

	test("the raw path when outside home", () => {
		expect(formatRemoteCwdForFooter("/etc", HOME)).toBe("/etc");
		expect(formatRemoteCwdForFooter("/home", HOME)).toBe("/home");
	});

	test("a sibling-prefix path is not inside home", () => {
		expect(formatRemoteCwdForFooter("/home/u-other", HOME)).toBe("/home/u-other");
		expect(formatRemoteCwdForFooter("/home/u-other/deep", HOME)).toBe("/home/u-other/deep");
	});

	test("the raw path when home is unknown or empty", () => {
		expect(formatRemoteCwdForFooter("/home/u", undefined)).toBe("/home/u");
		expect(formatRemoteCwdForFooter("/home/u", "")).toBe("/home/u");
	});

	test("trailing slashes do not change the result", () => {
		expect(formatRemoteCwdForFooter("/home/u/", HOME)).toBe("~");
		expect(formatRemoteCwdForFooter("/home/u/agent/", HOME)).toBe("~/agent");
		expect(formatRemoteCwdForFooter("/home/u/agent", `${HOME}/`)).toBe("~/agent");
	});
});
