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

  test("chooses a nonce when the payload already contains the delimiter", () => {
    const hash = sha256("diff");
    const delimiter = `--- WORKER DIFF DATA BEGIN ${runId} ${hash} ---`;
    const diff = Buffer.from(`${delimiter}\nraw\n`, "utf8");
    const rendered = renderWorkerDiffEnvelope({ runId, diff, sha256: hash }).toString("utf8");
    expect(rendered).toContain(`--- WORKER DIFF DATA BEGIN ${runId} ${hash}_ ---`);
  });

  test("rejects invalid identity values", () => {
    expect(() => renderWorkerDiffEnvelope({ runId: "bad", diff: Buffer.from("x"), sha256: "bad" })).toThrow(TypeError);
  });
});
