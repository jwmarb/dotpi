import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Transcript } from "./Transcript";
import type { TranscriptEntry } from "../stream";

const userMsg = (id: string, text: string): TranscriptEntry => ({ kind: "message", ts: "2026-12-23T00:00:00.000Z", id, role: "user", text });
const assistantMsg = (id: string, text: string, extra: Partial<Extract<TranscriptEntry, { kind: "message" }>> = {}): TranscriptEntry => ({
  kind: "message", ts: "2026-12-23T00:00:00.000Z", id, role: "assistant", text, ...extra,
});
const toolCall = (id: string, name: string, args: unknown): TranscriptEntry => ({
  kind: "message", ts: "2026-12-23T00:00:00.000Z", id, role: "assistant", toolCalls: [{ id, name, arguments: args }],
});
const toolResult = (id: string, toolCallId: string, extra: Partial<Extract<TranscriptEntry, { kind: "tool_result" }>> = {}): TranscriptEntry => ({
  kind: "tool_result", ts: "2026-12-23T00:00:01.000Z", id, toolCallId, ...extra,
});

function setScroll(el: HTMLElement, scrollTop: number, scrollHeight: number, clientHeight: number) {
  Object.defineProperty(el, "scrollTop", { value: scrollTop, configurable: true, writable: true });
  Object.defineProperty(el, "scrollHeight", { value: scrollHeight, configurable: true });
  Object.defineProperty(el, "clientHeight", { value: clientHeight, configurable: true });
}
afterEach(() => cleanup());

describe("Transcript rendering", () => {
  test("renders user prose as plain text and assistant markdown safely", () => {
    render(<Transcript entries={[userMsg("e1", "# not a heading"), assistantMsg("e2", "**bold** and [ok](https://example.com)")]} />);
    expect(screen.getByRole("article", { name: "User message" })).toHaveTextContent("# not a heading");
    expect(screen.queryByRole("heading", { name: "not a heading" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "ok" })).toHaveAttribute("href", "https://example.com/");
    expect(screen.getByText("bold")).toBeInTheDocument();
  });

  test("safe markdown: no <img> and no javascript: links", () => {
    render(<Transcript entries={[assistantMsg("e1", "![alt](https://x/y.png) and [bad](javascript:alert(1))")]} />);
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(screen.getByText("alt")).toBeInTheDocument();
    expect(screen.getByText("bad")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "bad" })).not.toBeInTheDocument();
  });

  test("fenced code blocks render as <pre><code> with a language label", () => {
    render(<Transcript entries={[assistantMsg("e1", "```ts\nconst a = 1;\n```")]} />);
    const code = document.querySelector("pre code");
    expect(code).not.toBeNull();
    expect(code).toHaveTextContent("const a = 1;");
    expect(screen.getByText("ts")).toBeInTheDocument();
  });

  test("tool card is pending until its result arrives, then done; error results stay error", () => {
    const { rerender } = render(<Transcript entries={[toolCall("c1", "bash", { command: "ls -la" })]} />);
    const card = document.querySelector('[data-state="pending"]');
    expect(card).not.toBeNull();
    expect(screen.getByText("ls -la")).toBeInTheDocument();

    rerender(<Transcript entries={[toolCall("c1", "bash", { command: "ls -la" }), toolResult("r1", "c1", { content: "ok", durationMs: 12 })]} />);
    expect(document.querySelector('[data-state="done"]')).not.toBeNull();
    expect(screen.getByText("ok")).toBeInTheDocument();

    rerender(<Transcript entries={[toolCall("c1", "bash", { command: "ls -la" }), toolResult("r1", "c1", { content: "boom", isError: true })]} />);
    expect(document.querySelector('[data-state="error"]')).not.toBeNull();
  });

  test("consecutive tool-only activity is grouped into one tool activity section", () => {
    render(<Transcript entries={[
      toolCall("c1", "bash", { command: "ls" }),
      toolCall("c2", "read", { file: "a.ts" }),
      toolResult("r1", "c1", { content: "one" }),
      toolResult("r2", "c2", { content: "two" }),
    ]} />);
    const groups = screen.getAllByRole("region", { name: /^Tool activity/ });
    expect(groups).toHaveLength(1);
    expect(within(groups[0]!).getByText("bash")).toBeInTheDocument();
    expect(within(groups[0]!).getByText("read")).toBeInTheDocument();
  });

  test("compaction renders a boundary separator and collapses earlier entries", () => {
    render(<Transcript entries={[
      userMsg("e1", "before"),
      { kind: "compaction", ts: "2026-12-23T00:00:01.000Z", id: "c1" },
      userMsg("e2", "after"),
    ]} />);
    expect(screen.getByRole("separator", { name: /compaction boundary/i })).toBeInTheDocument();
    expect(screen.getByText(/earlier entries/i)).toBeInTheDocument();
    expect(screen.getByText("after")).toBeInTheDocument();
  });

  test("empty entries render an actionable empty state", () => {
    render(<Transcript entries={[]} />);
    expect(screen.getByText(/No transcript entries yet/i)).toBeInTheDocument();
  });

  test("error renders an alert with a retry action", async () => {
    const onRetry = vi.fn();
    render(<Transcript entries={[]} error="Request failed: 500" onRetry={onRetry} />);
    expect(screen.getByRole("alert")).toHaveTextContent(/Request failed: 500/);
    await userEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  test("scrolling up sets follow:false and reveals Jump to latest; clicking re-enables follow", async () => {
    const onFollowChange = vi.fn();
    const { rerender } = render(<Transcript entries={[userMsg("e1", "hi")]} follow onFollowChange={onFollowChange} />);
    const scroller = screen.getByLabelText("Transcript");
    expect(screen.queryByRole("button", { name: /Jump to latest/i })).not.toBeInTheDocument();

    setScroll(scroller as HTMLElement, 0, 1000, 200);
    fireEvent.scroll(scroller);
    expect(onFollowChange).toHaveBeenCalledWith(false);

    // Parent re-renders with follow=false: the button must appear.
    rerender(<Transcript entries={[userMsg("e1", "hi")]} follow={false} onFollowChange={onFollowChange} />);
    expect(screen.getByRole("button", { name: /Jump to latest/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Jump to latest/i }));
    expect(onFollowChange).toHaveBeenCalledWith(true);
  });

  test("live region announces only coarse lifecycle changes, not each entry", () => {
    const { rerender } = render(<Transcript entries={[userMsg("e1", "one")]} lifecycle="idle" />);
    const live = screen.getByTestId("transcript-live-region");
    expect(live).toHaveAttribute("aria-live", "polite");
    expect(live).toHaveTextContent(/idle/i);
    rerender(<Transcript entries={[userMsg("e1", "one"), userMsg("e2", "two"), userMsg("e3", "three")]} lifecycle="idle" />);
    expect(screen.getByTestId("transcript-live-region")).toHaveTextContent(/idle/i);
    rerender(<Transcript entries={[userMsg("e1", "one"), userMsg("e2", "two"), userMsg("e3", "three")]} lifecycle="streaming" />);
    expect(screen.getByTestId("transcript-live-region")).toHaveTextContent(/streaming/i);
  });

  test("before-window compaction shows a notice without slicing by the uncapped index", () => {
    render(<Transcript entries={[userMsg("e1", "before"), userMsg("e2", "after")]} compaction={5} beforeWindow />);
    expect(screen.getByRole("separator", { name: /compaction boundary/i })).toBeInTheDocument();
    expect(screen.getByText(/context compacted/i)).toBeInTheDocument();
    expect(screen.getByText("before")).toBeInTheDocument();
    expect(screen.getByText("after")).toBeInTheDocument();
  });

  test("pending/done/error tool cards use standard toolcard classes, not inline state colors", () => {
    const { rerender } = render(<Transcript entries={[toolCall("c1", "bash", { command: "ls" })]} />);
    let card = document.querySelector('[data-state="pending"]') as HTMLElement;
    expect(card.className).toContain("toolcard");
    expect(card.className).not.toContain("catalog-toolcard");
    expect(card.style.border).toBe("");
    expect((card.querySelector(".toolcard-name") as HTMLElement).style.color).toBe("");
    rerender(<Transcript entries={[toolCall("c1", "bash", { command: "ls" }), toolResult("r1", "c1", { content: "ok" })]} />);
    card = document.querySelector('[data-state="done"]') as HTMLElement;
    expect(card.className).toContain("toolcard");
    expect(card.className).not.toContain("catalog-toolcard");
    rerender(<Transcript entries={[toolCall("c1", "bash", { command: "ls" }), toolResult("r1", "c1", { content: "boom", isError: true })]} />);
    card = document.querySelector('[data-state="error"]') as HTMLElement;
    expect(card.className).toContain("toolcard");
    expect(card.className).not.toContain("catalog-toolcard");
  });

  test("empty state Reload transcript calls onRetry once", async () => {
    const onRetry = vi.fn();
    render(<Transcript entries={[]} onRetry={onRetry} />);
    await userEvent.click(screen.getByRole("button", { name: /reload transcript/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  test("questionnaire tool call without a result stays pending", () => {
    render(<Transcript entries={[toolCall("c1", "questionnaire", { questions: [{ label: "Direction", options: [{ label: "Push" }] }] })]} />);
    expect(document.querySelector('[data-state="pending"]')).not.toBeNull();
    expect(screen.getByText("Direction")).toBeInTheDocument();
  });

  test("tool, result, and thinking summaries render a visible inline SVG chevron (no unicode icon)", () => {
    render(<Transcript entries={[toolCall("c1", "bash", { command: "ls" }), toolResult("r1", "c1", { content: "ok" }), toolResult("r2", "orphan", { content: "orphan" }), assistantMsg("e1", "hi", { thinking: "pondering" })]} />);
    const summaries = Array.from(document.querySelectorAll("summary"));
    expect(summaries.length).toBeGreaterThanOrEqual(3);
    for (const summary of summaries) {
      const svg = summary.querySelector("svg.chevron");
      expect(svg).not.toBeNull();
      expect(svg?.getAttribute("aria-hidden")).toBe("true");
      expect(summary.textContent ?? "").not.toMatch(/[▸▾▶▼]/);
    }
  });
});
