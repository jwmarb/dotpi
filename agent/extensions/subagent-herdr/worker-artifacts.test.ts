import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { renderWorkerDiffEnvelope } from "./worker-artifacts.js";

const runId = "sub-ab12";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

describe("renderWorkerDiffEnvelope", () => {
  test("preserves raw diff bytes and result-like content", () => {
    const diff = Buffer.from("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-<result>\n+&lt;result&gt;\n", "utf8");
    const hash = sha256(diff.toString("utf8"));
    const rendered = renderWorkerDiffEnvelope({ runId, diff, sha256: hash, metadata: { files: ["x"] } });
    expect(rendered.includes(diff)).toBe(true);
    const text = rendered.toString("utf8");
    expect(text).toContain("<result>");
    expect(text).toContain("&lt;result&gt;");
    expect(text).toContain(`--- WORKER DIFF DATA BEGIN ${runId} ${hash} ---`);
  });

  test("rejects a delimiter with a stale hash instead of silently framing it", () => {
    const staleHash = sha256("diff");
    const delimiter = `--- WORKER DIFF DATA BEGIN ${runId} ${staleHash} ---`;
    const diff = Buffer.from(`${delimiter}\nraw\n`, "utf8");
    expect(() => renderWorkerDiffEnvelope({ runId, diff, sha256: staleHash })).toThrow(/sha256/);
  });

  test("rejects invalid identity values", () => {
    expect(() => renderWorkerDiffEnvelope({ runId: "bad", diff: Buffer.from("x"), sha256: "bad" })).toThrow(TypeError);
  });
  test("rejects a sha256 that is not the diff hash", () => {
    expect(() =>
      renderWorkerDiffEnvelope({ runId, diff: Buffer.from("diff"), sha256: "0".repeat(64) }),
    ).toThrow(/sha256/);
  });

  test("ends at the END line without an extra trailing newline", () => {
    const diff = Buffer.from("diff", "utf8");
    const hash = createHash("sha256").update(diff).digest("hex");
    const rendered = renderWorkerDiffEnvelope({ runId, diff, sha256: hash });
    const begin = `--- WORKER DIFF DATA BEGIN ${runId} ${hash} ---`;
    const end = `--- WORKER DIFF DATA END ${runId} ${hash} ---`;
    const expected = Buffer.concat([
      Buffer.from(`${begin}\n`, "utf8"),
      diff,
      Buffer.from("\n{}\n", "utf8"),
      Buffer.from(end, "utf8"),
    ]);
    expect(rendered.equals(expected)).toBe(true);
    expect(rendered.at(-1)).not.toBe(0x0a);
  });

  test("preserves non-UTF8 diff bytes verbatim", () => {
    const diff = Buffer.from([0xff, 0xfe, 0x0a]);
    const hash = createHash("sha256").update(diff).digest("hex");
    const rendered = renderWorkerDiffEnvelope({ runId, diff, sha256: hash });
    expect(rendered.includes(diff)).toBe(true);
  });

});
