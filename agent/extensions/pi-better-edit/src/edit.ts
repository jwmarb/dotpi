/** SAFETY: Edit tool — thin adapter over deep EditTool + TuiPresenter.
 *
 * Clean Architecture: this module is the Interface Adapter seam.
 * It owns the pi ToolDefinition wiring only; Use Case lives in EditTool,
 * Framework (pi TUI) lives in TuiPresenter.
 */

import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { SENTINEL } from "../../lib/remote-protocol.js";
import { hostParamSchema, remoteEnabled, stampEnvLine, withHost } from "./remote-ops.js";
import {
  prepareEditArguments,
  EDIT_DESCRIPTION,
  type NormalizedEditRequest,
  type EditItem,
  editToolSchema,
  editItemSchema,
  anchorFromSchema,
  anchorToSchema,
  editFileSchema,
  editModeSchema,
  assertReq,
} from "./payload-contract.js";
import { withPayloadSubject } from "./domain-errors.js";
import { attributePayloadSubject } from "./error-envelope.js";
import { createEditTool, type PreviewContext } from "./edit-tool.js";
import { createTuiPresenter } from "./tui-presenter.js";
import { loadP, loadGuide } from "./prompts.js";
import type { EditDetails } from "./edit-response.js";
import type { RPreview, RRState } from "./edit-render.js";
import { inStoreScope, scopedTool } from "./store-lifecycle.js";

void EDIT_DESCRIPTION;
/** SAFETY: @deprecated Import from "./payload-contract.js" — payload-contract is the single source (docs/.archive_adrs/0007-merged-edit-payload-hoisted-path.md). */
export { assertReq };
/** SAFETY: @deprecated Import from "./payload-contract.js" — payload-contract is the single source (docs/.archive_adrs/0007-merged-edit-payload-hoisted-path.md). Re-exports retained for compatibility until next MAJOR. `replaceWithSchema` is REMOVED: the ticket-04 wire has no `replace_with` fold. */
export {
  editToolSchema,
  editItemSchema,
  anchorFromSchema,
  anchorToSchema,
  editFileSchema,
  editModeSchema,
};
export { reuseText, reuseMarkdown } from "./tui-presenter.js";

/** The wire item (ticket-04): exactly one payload — `text` or `text_ref` — plus optional `at`. */
export type EditParams = EditItem;


/**
 * Task 11 seam: the `host` routing parameter is chrome, not payload — the EditTool's
 * admission (`analyzeRequest`) refuses unknown fields, so it is lifted out before anything
 * validates. Non-object input passes through untouched (the admission reports it).
 */
function withoutHost(args: unknown): unknown {
  if (args === null || typeof args !== "object") return args;
  const { host: _host, ...rest } = args as Record<string, unknown>;
  return rest;
}
export type EditRequest = NormalizedEditRequest;

export async function compPreview(
  request: unknown,
  cwd: string,
  ctx: PreviewContext,
): Promise<RPreview> {
  const tool = createEditTool();
  return inStoreScope(() => tool.preview(request, cwd, ctx));
}

type ToolDef = ToolDefinition<TSchema, EditDetails, RRState> & {
  renderShell?: "default" | "self";
  /**
   * Cancels the preview this tool armed: a pending debounce timer never fires, and a compute already
   * running is generation-guarded, so it cannot publish after the cancel. Idempotent.
   */
  cancelArmedPreview(): void;
};

export function buildToolDef(
  getSessionManager?: () => { getSessionId(): string } | undefined,
): ToolDef {
  const E_DESC = loadP("../prompts/edit.md");
  const E_SNIPPET = loadP("../prompts/edit-snippet.md");
  const E_GUIDE = loadGuide("../prompts/edit-guidelines.md");
  // Task 11 seam: the `host` routing parameter is declared only in remote mode; the
  // payload shape itself is untouched (additionalProperties stays false).
  const parameters: TSchema = remoteEnabled()
    ? Type.Object(
        {
          ...(editToolSchema as { properties: Record<string, TSchema> }).properties,
          host: hostParamSchema(),
        },
        { additionalProperties: false },
      )
    : editToolSchema;
  const tool = createEditTool();
  const presenter = createTuiPresenter(
    (req, cwd) => {
      const sessionManager = getSessionManager?.();
      const previewCtx = sessionManager === undefined ? {} : { sessionManager };
      return inStoreScope(() => tool.preview(withoutHost(req), cwd, previewCtx));
    },
    () => getSessionManager?.()?.getSessionId(),
  );
  return {
    name: "edit",
    label: "Edit",
  // The sentinel is the identity marker for the routing-capable trio —
  // stamped unconditionally so the ownership check passes in a local
  // environment too (a local-booting session can then switch). The `host`
  // parameter stays env-gated: a local session never offers a host the
  // environment refuses to route to.
  description: `${E_DESC} ${SENTINEL}`,
    parameters,
    promptSnippet: E_SNIPPET,
    promptGuidelines: E_GUIDE,
    prepareArguments: (args: unknown) => {
      try {
        // Task 11 seam: `host` is lifted out before the strict admission and handed back
        // for execute to route with (the EditTool never sees it).
        const host =
          args !== null && typeof args === "object"
            ? (args as { host?: unknown }).host
            : undefined;
        const prepared = prepareEditArguments(withoutHost(args));
        return host === undefined ? prepared : { ...prepared, host };
      } catch (error) {
        throw withPayloadSubject(error, "edit");
      }
    },
    renderShell: "default",
    cancelArmedPreview: () => presenter.preview.cancelArmed(),
    ...presenter.asToolDef(),
    // Task 11 seam: pi renders the raw call args; the preview input is strict about the
    // payload shape, so `host` is lifted out before the presenter sees them.
    renderCall: (args: unknown, theme: unknown, context: unknown) =>
      presenter.renderCall(withoutHost(args), theme, context),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      // Task 11 seam: the whole execute runs under the call's host, so every store key and
      // every byte is keyed/routed for THAT host (Review Focus 6). The EditTool's admission
      // is strict about the payload shape, so `host` is lifted out before it sees params.
      // Decision 4 (environment axis): the result carries the `[env …]` line — the
      // routing is otherwise silent.
      return stampEnvLine(await withHost((params as { host?: string }).host, async () => {
        try {
          const res = await tool.execute(
            withoutHost(params),
            // SAFETY: pi execute boundary is untyped — ctx narrowed via sessionKeyFor, signal is AbortSignal validated by engine
            signal as AbortSignal | undefined,
            // SAFETY: ctx is untyped at the pi boundary — cast validated by pi's runtime shape
            ctx as unknown as {
              cwd: string;
              sessionManager?: { getSessionId(): string };
            },
          );
          // SAFETY: res is validated tool result after tool.execute — cast to pi ToolDef return type for registration
          return res as unknown as ReturnType<ToolDef["execute"]> extends Promise<infer R>
            ? R
            : never;
        } catch (error) {
          throw attributePayloadSubject(error, "edit");
        }
      }));
    },
  };
}

export function regEdit(pi: ExtensionAPI): void {
  let sessionManager: { getSessionId(): string } | undefined;
  pi.on("session_start", (_event, ctx) => {
    sessionManager = ctx.sessionManager;
  });
  const def = buildToolDef(() => sessionManager);
  pi.registerTool(scopedTool(def));
  pi.on("session_shutdown", () => def.cancelArmedPreview());
}
