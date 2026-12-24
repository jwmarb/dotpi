import type { WorkspacePane } from "../types";
import { ChatPane } from "./ChatPane";

/**
 * Task 9 placeholder stage, with Task 10's pi branch. `kind` is authoritative (the backend classifies
 * it from agentKind/sessionPath): a `terminal` pane gets only a minimal
 * terminal header and canvas, a `pi` pane gets the streaming ChatPane, and an
 * `unknown` pane gets an explicit unknown state — never a guess based on
 * `role`. Tasks 11–12 supply the composer and terminal components.
 */
export function PaneStage({ pane }: { pane?: WorkspacePane }) {
  if (!pane) {
    return (
      <section aria-label="Pane stage">
        <h2>Select a pane</h2>
        <p>No pane is selected.</p>
      </section>
    );
  }
  if (pane.kind === "terminal") {
    return (
      <section aria-label="Terminal pane">
        <header>
          <h2>{pane.label || pane.name || pane.pane}</h2>
          <p>
            <span aria-label={`Status: ${pane.status}`}>{pane.status}</span>
          </p>
        </header>
        <div aria-label="Terminal canvas" className="terminal-canvas" />
      </section>
    );
  }
  if (pane.kind === "pi") {
    return <ChatPane pane={pane} />;
  }
  return (
    <section aria-label="Unknown pane">
      <h2>{pane.label || pane.name || pane.pane}</h2>
      <p>Pane kind is unknown. This pane cannot be shown as chat or terminal yet — pick another pane or reload.</p>
    </section>
  );
}
