import type { ReactNode } from "react";
import type { WorkspacePane } from "../types";
import type { TerminalRuntime, TerminalStore } from "../terminal-store";
import { ChatPane } from "./ChatPane";
import { TerminalPane } from "./TerminalPane";

export interface PaneStageTerminalConfig {
  store: TerminalStore;
  runtime: TerminalRuntime;
  active?: boolean;
  evicted?: boolean;
  onEscape: () => void;
  onToast?: (text: string) => void;
}

export interface PaneStageProps {
  pane?: WorkspacePane;
  terminal?: PaneStageTerminalConfig;
  utility?: ReactNode;
}

/**
 * Task 9 placeholder stage, with Task 10's pi branch and Task 12's
 * terminal composition. `kind` is authoritative (the backend classifies
 * it from agentKind/sessionPath): a `terminal` pane gets only a minimal
 * terminal header and canvas (real xterm when terminal config is
 * supplied), a `pi` pane gets the streaming ChatPane plus any supplied
 * utility composition, and an `unknown` pane gets an explicit unknown
 * state — never a guess based on `role`.
 */
export function PaneStage({ pane, terminal, utility }: PaneStageProps) {
  if (!pane) {
    return (
      <section aria-label="Pane stage">
        <h2>Select a pane</h2>
        <p>No pane is selected.</p>
      </section>
    );
  }
  if (pane.kind === "terminal") {
    if (terminal) {
      return (
        <TerminalPane
          pane={pane}
          store={terminal.store}
          runtime={terminal.runtime}
          active={terminal.active}
          evicted={terminal.evicted}
          onEscape={terminal.onEscape}
          onToast={terminal.onToast}
        />
      );
    }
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
    return (
      <>
        <ChatPane pane={pane} />
        {utility}
      </>
    );
  }
  return (
    <section aria-label="Unknown pane">
      <h2>{pane.label || pane.name || pane.pane}</h2>
      <p>Pane kind is unknown. This pane cannot be shown as chat or terminal yet — pick another pane or reload.</p>
    </section>
  );
}
