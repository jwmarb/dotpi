import type { WorkspacePane } from "../types";

/**
 * Task 9 placeholder stage. Pi panes and non-Pi panes are kept distinct
 * from day one: a non-Pi pane gets only a minimal terminal header and
 * canvas — never chat chrome, a model picker, a thinking control, or a
 * Pi composer (Tasks 10–12 supply the real components).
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
  if (pane.kind === "terminal" || pane.role === "none") {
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
  return (
    <section aria-label="Chat pane">
      <h2>{pane.label || pane.name || pane.pane}</h2>
      <p>Chat placeholder for {pane.label || pane.name || pane.pane}.</p>
    </section>
  );
}
