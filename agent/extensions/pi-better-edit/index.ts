import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { regEdit } from "./src/edit.js";
import { regEditUndo } from "./src/edit-undo.js";
import { regRead } from "./src/read.js";
import { registerWriteHook } from "./src/write-hook.js";

import { registerSearchHook } from "./src/search-hook.js";
import { createLifecycleHooks } from "./src/lifecycle-hooks/index.js";
import { registerLensCommand } from "./src/integrations/pi-lens/command.js";
import { attachIOBridgeAdapter } from "./src/integrations/pi-lens/io-bridge-adapter.js";
import { registerJanitorHooks } from "./src/store-janitor.js";
import { createReadSpanProvider } from "./src/read-expansion/read-provider.js";
import { remoteEnabled, remoteOps } from "./src/remote-ops.js";
import type { ReadSpanProviderOptions } from "./src/read-expansion/read-provider.js";
import { createStoreSession } from "./src/store-lifecycle.js";

export { createLifecycleHooks, registerLifecycleHooks } from "./src/lifecycle-hooks/index.js";
export { createStoreSession, releaseHashStore } from "./src/store-lifecycle.js";

/**
 * The extension entry point. The IO-bridge adapter subscribes both seams before any tool can
 * serve or mutate a file, so the session's first read, edit or write is already mirrored
 * whenever a bridge is present.
 *
 * The store claim is registered AHEAD of the lifecycle handler that opens the store, so the handle
 * already has an owner when `session_start` prunes it.
 */
/**
 * The span provider's read seam (W3): the provider's fallback is a LOCAL read,
 * so in remote mode a host-only file's outline/symbols/selection-range notes
 * vanish. The remote-mode read goes through the ambient host's tunnel — the
 * read's withHost wraps the whole execute — and a down tunnel declines, the
 * same decline the local fallback produces. The grammar probe (readdirSync of
 * the local cwd) stays local: it only warms grammars for languages the local
 * tree suggests, and the outline's on-demand load covers a host-only file.
 */
function spanProviderOptions(): ReadSpanProviderOptions {
  if (!remoteEnabled()) return {};
  return {
    readTextFile: async (path: string): Promise<string | undefined> => {
      try {
        const ops = remoteOps();
        if (ops === undefined) return undefined;
        return (await ops.readFile(path)).toString("utf-8");
      } catch {
        return undefined;
      }
    },
  };
}

export default function (pi: ExtensionAPI): void {
  regRead(pi, { spanProvider: createReadSpanProvider(spanProviderOptions()) });

  regEdit(pi);
  regEditUndo(pi);
  registerWriteHook(pi);

  registerSearchHook(pi);
  registerLensCommand(pi);
  attachIOBridgeAdapter();

  const hooks = createLifecycleHooks();

  const session = createStoreSession();
  pi.on("session_start", () => session.attach());

  // SAFETY: pi.on is typed for known lifecycle events only — string key widening needed to register lifecycle hooks whose contract is validated by createLifecycleHooks and matches runtime pi.on behavior.
  (pi as unknown as { on: (e: string, h: unknown) => void }).on(
    "session_start",
    // SAFETY: ExtensionAPI session_start handler type is strict tuple overload — cast to lifecycle hook handler proven by onSessionStart signature in src/lifecycle-hooks.
    hooks.onSessionStart as unknown as never,
  );
  // SAFETY: same as above — tool_result string key widening for lifecycle delegation.
  (pi as unknown as { on: (e: string, h: unknown) => void }).on(
    "tool_result",
    // SAFETY: ExtensionAPI tool_result overload is tuple-specific — cast to lifecycle hook handler validated by onToolResult in src/lifecycle-hooks.
    hooks.onToolResult as unknown as never,
  );

  registerJanitorHooks(pi, { afterShutdownPass: () => session.detach() });
}
