import { useEffect, useRef, useState, type ReactNode } from "react";
import { lifecycleLabel, type ToolCallRef, type TranscriptEntry, type TranscriptState } from "../stream";

/**
 * Renders server-provided active-branch entries only. The browser never
 * parses JSONL or re-derives the branch: every entry, tool pairing, and
 * pending/error state below comes from the fields `/api/transcript` and
 * `transcript.delta` already carry.
 */

export interface TranscriptProps {
  entries: TranscriptEntry[];
  lifecycle?: TranscriptState["lifecycle"];
  follow?: boolean;
  onFollowChange?: (follow: boolean) => void;
  error?: string | null;
  onRetry?: () => void;
  compaction?: number;
  beforeWindow?: boolean;
}

const FOLLOW_THRESHOLD_PX = 40;

// ---------------------------------------------------------------------------
// Small render helpers (client mirrors of the legacy view-model shapes)
// ---------------------------------------------------------------------------

function formatDuration(ms: unknown): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 59_950) {
    const s = (ms / 1000).toFixed(1);
    return `${s.endsWith(".0") ? s.slice(0, -2) : s} s`;
  }
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m ${String(Math.floor((ms % 60_000) / 1000)).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function shortTime(ts: string | undefined): string {
  if (!ts) return "";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return ts;
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return "[unserialisable]";
  }
}

function toolCallPreview(name: string, args: unknown): string {
  const rec = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : null;
  if (!rec) return "";
  const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  let value: string | undefined;
  if (name === "bash") value = str(rec.command);
  else if (name === "read" || name === "write" || name === "edit") {
    const first = Array.isArray(rec.files) && rec.files[0] && typeof rec.files[0] === "object"
      ? str((rec.files[0] as Record<string, unknown>).file)
      : undefined;
    value = str(rec.file) ?? first ?? str(rec.path);
  } else if (name === "grep" || name === "find") value = str(rec.pattern);
  else if (name === "questionnaire") {
    const q0 = Array.isArray(rec.questions) && rec.questions[0] && typeof rec.questions[0] === "object"
      ? (rec.questions[0] as Record<string, unknown>)
      : undefined;
    value = q0 ? str(q0.label) : undefined;
  }
  if (value === undefined) {
    for (const v of Object.values(rec)) {
      if (typeof v === "string" && v.trim()) { value = v.trim(); break; }
      if (typeof v === "number" && Number.isFinite(v)) { value = String(v); break; }
    }
  }
  if (value === undefined) return "";
  const flat = value.replace(/\s+/g, " ");
  return flat.length > 120 ? `${flat.slice(0, 120)}…` : flat;
}

/** First result wins; only results whose call appears in `entries` pair. */
function pairToolResults(entries: TranscriptEntry[]): Map<string, Extract<TranscriptEntry, { kind: "tool_result" }>> {
  const callIds = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "message" && Array.isArray(entry.toolCalls)) {
      for (const c of entry.toolCalls) if (c.id) callIds.add(c.id);
    }
  }
  const paired = new Map<string, Extract<TranscriptEntry, { kind: "tool_result" }>>();
  for (const entry of entries) {
    if (entry.kind !== "tool_result") continue;
    const id = entry.toolCallId ?? "";
    if (!id || !callIds.has(id) || paired.has(id)) continue;
    paired.set(id, entry);
  }
  return paired;
}

// ---------------------------------------------------------------------------
// Safe markdown (no raw HTML, no <img>, only http/https/mailto hrefs)
// ---------------------------------------------------------------------------

function safeUrl(raw: string): string | null {
  const s = raw.trim();
  if (!s || s.startsWith("//") || !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return null;
  try {
    const url = new URL(s);
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:" ? url.href : null;
  } catch {
    return null;
  }
}

type InlineToken = { type: "text" | "code" | "bold" | "em" | "link"; text: string; href?: string };

function inlineTokens(line: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  const push = (type: InlineToken["type"], text: string, href?: string) => {
    const last = tokens[tokens.length - 1];
    if (type === "text" && last?.type === "text" && href === undefined) last.text += text;
    else tokens.push(href === undefined ? { type, text } : { type, text, href });
  };
  const INLINE_CODE = /(`+)([^`]+)\1(?!`)/y;
  const INLINE_IMAGE = /!\[([^\]]*)\]\(\s*((?:[^()\s]|\([^()\s]*\))*)(?:\s+"[^"]*")?\s*\)/y;
  const INLINE_LINK = /\[([^\]]*)\]\(\s*((?:[^()\s]|\([^()\s]*\))*)(?:\s+"[^"]*")?\s*\)/y;
  const INLINE_BOLD = /(\*\*|__)(?=\S)([\s\S]*?\S)\1/y;
  const INLINE_EM_STAR = /\*(?=\S)([^*]*?\S)\*/y;
  const INLINE_EM_UNDER = /_(?=\S)([^_]*?\S)_(?!\w)/y;
  let i = 0;
  let buf = "";
  const flush = () => { if (buf) { push("text", buf); buf = ""; } };
  const at = (re: RegExp) => { re.lastIndex = i; return re.exec(line); };
  while (i < line.length) {
    const c = line[i]!;
    let m: RegExpExecArray | null = null;
    if (c === "`" && (m = at(INLINE_CODE))) { flush(); push("code", m[2]!); i += m[0].length; }
    else if (c === "!" && (m = at(INLINE_IMAGE))) { flush(); push("link", m[1] || m[2]!, safeUrl(m[2]!) ?? undefined); i += m[0].length; }
    else if (c === "[" && (m = at(INLINE_LINK))) { flush(); push("link", m[1]!, safeUrl(m[2]!) ?? undefined); i += m[0].length; }
    else if ((c === "*" || c === "_") && (m = at(INLINE_BOLD))) { flush(); push("bold", m[2]!); i += m[0].length; }
    else if (c === "*" && (m = at(INLINE_EM_STAR))) { flush(); push("em", m[1]!); i += m[0].length; }
    else if (c === "_" && (i === 0 || !/\w/.test(line[i - 1]!)) && (m = at(INLINE_EM_UNDER))) { flush(); push("em", m[1]!); i += m[0].length; }
    else { buf += c; i += 1; }
  }
  flush();
  return tokens;
}

function inlineNodes(line: string): ReactNode[] {
  return inlineTokens(line).map((tok, idx) => {
    if (tok.type === "code") return <code key={idx} className="md-inline-code">{tok.text}</code>;
    if (tok.type === "bold") return <strong key={idx}>{tok.text}</strong>;
    if (tok.type === "em") return <em key={idx}>{tok.text}</em>;
    if (tok.type === "link" && tok.href) return <a key={idx} href={tok.href} target="_blank" rel="noopener noreferrer">{tok.text}</a>;
    return <span key={idx}>{tok.text}</span>; // plain text, and unsafe links: inert label, no anchor
  });
}

function splitFences(text: string): Array<{ kind: "prose"; text: string } | { kind: "code"; lang: string; text: string }> {
  if (!text) return [];
  const parts: Array<{ kind: "prose"; text: string } | { kind: "code"; lang: string; text: string }> = [];
  let prose: string[] = [];
  let code: { char: string; minLen: number; lang: string; lines: string[] } | null = null;
  const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;
  for (const line of text.split("\n")) {
    const m = FENCE.exec(line);
    if (!code && m) {
      if (prose.length) { parts.push({ kind: "prose", text: prose.join("\n") }); prose = []; }
      code = { char: m[1]![0]!, minLen: m[1]!.length, lang: m[2]!.trim(), lines: [] };
    } else if (code && m && m[1]![0] === code.char && m[1]!.length >= code.minLen && m[2]!.trim() === "") {
      parts.push({ kind: "code", lang: code.lang, text: code.lines.join("\n") });
      code = null;
    } else if (code) code.lines.push(line);
    else prose.push(line);
  }
  if (prose.length) parts.push({ kind: "prose", text: prose.join("\n") });
  if (code) parts.push({ kind: "code", lang: code.lang, text: code.lines.join("\n") });
  return parts;
}

const KEYWORDS = new Set(["const", "let", "var", "function", "return", "if", "else", "for", "while", "import", "export", "from", "class", "new", "async", "await", "try", "catch", "throw", "typeof", "in", "of", "true", "false", "null", "undefined", "this"]);

function highlightedCode(source: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const re = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b/g;
  let last = 0;
  let idx = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    if (m.index > last) nodes.push(<span key={idx++}>{source.slice(last, m.index)}</span>);
    const text = m[0];
    let style: React.CSSProperties | undefined;
    if (text.startsWith("//") || text.startsWith("/*")) style = { color: "var(--text-muted)" };
    else if (text[0] === '"' || text[0] === "'" || text[0] === "`") style = { color: "var(--success)" };
    else if (/^\d/.test(text)) style = { color: "var(--warning)" };
    else if (KEYWORDS.has(text)) style = { color: "var(--accent)" };
    nodes.push(<span key={idx++} style={style}>{text}</span>);
    last = m.index + text.length;
  }
  if (last < source.length) nodes.push(<span key={idx++}>{source.slice(last)}</span>);
  return nodes;
}

function CodeBlock({ lang, source }: { lang: string; source: string }) {
  const [highlighted, setHighlighted] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === "function") {
      const observer = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) { setHighlighted(true); observer.disconnect(); }
      });
      observer.observe(el);
      return () => observer.disconnect();
    }
    setHighlighted(true);
  }, []);
  return (
    <div ref={ref} data-highlighting={highlighted ? "ready" : "lazy"} style={{ margin: "0.75rem 0", border: "1px solid var(--border)", borderRadius: "var(--radius)" }}>
      <div style={{ display: "flex", justifyContent: "space-between", padding: "0.25rem 0.5rem", color: "var(--text-muted)", fontSize: "12px" }}>
        <span>{lang || "text"}</span>
      </div>
      <pre style={{ margin: 0, padding: "0.5rem", overflowX: "auto", fontFamily: "var(--font-mono)", fontSize: "13px" }}>
        <code>{highlighted ? highlightedCode(source) : source}</code>
      </pre>
    </div>
  );
}

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((cell) => cell.trim());
}

function isTableRule(line: string): boolean {
  const s = line.trim();
  if (!s) return false;
  const body = s.startsWith("|") ? s.slice(1) : s;
  const cells = (body.endsWith("|") ? body.slice(0, -1) : body).split("|");
  return cells.every((cell) => /^:?-+:?$/.test(cell.trim()));
}

function proseBlockNodes(text: string): ReactNode[] {
  const lines = text.split("\n");
  const nodes: ReactNode[] = [];
  let para: string[] = [];
  const flushPara = () => {
    if (!para.length) return;
    nodes.push(<p key={nodes.length} dir="auto">{inlineNodes(para.join("\n"))}</p>);
    para = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { flushPara(); i++; continue; }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushPara();
      const Tag = `h${heading[1]!.length}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
      nodes.push(<Tag key={nodes.length} dir="auto">{inlineNodes(heading[2]!)}</Tag>);
      i++;
      continue;
    }
    if (/^\s{0,3}((?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line)) { flushPara(); nodes.push(<hr key={nodes.length} />); i++; continue; }
    if (line.includes("|") && i + 1 < lines.length && isTableRule(lines[i + 1]!)) {
      flushPara();
      const header = line;
      i += 2;
      const body: string[] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes("|")) { body.push(lines[i]!); i++; }
      nodes.push(
        <div key={nodes.length} style={{ overflowX: "auto" }}>
          <table>
            <thead><tr>{splitRow(header).map((cell, ci) => <th key={ci} dir="auto" scope="col">{inlineNodes(cell)}</th>)}</tr></thead>
            {body.length > 0 && <tbody>{body.map((row, ri) => <tr key={ri}>{splitRow(row).map((cell, ci) => <td key={ci} dir="auto">{inlineNodes(cell)}</td>)}</tr>)}</tbody>}
          </table>
        </div>,
      );
      continue;
    }
    const quote = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (quote) {
      flushPara();
      const inner = [quote[1]!];
      i++;
      while (i < lines.length) {
        const next = /^\s{0,3}>\s?(.*)$/.exec(lines[i]!);
        if (!next) break;
        inner.push(next[1]!);
        i++;
      }
      nodes.push(<blockquote key={nodes.length}><p dir="auto">{inlineNodes(inner.join("\n"))}</p></blockquote>);
      continue;
    }
    const bullet = /^[*+-]\s+(.*)$/.exec(line);
    const ordered = /^\d{1,9}[.)]\s+(.*)$/.exec(line);
    if (bullet || ordered) {
      flushPara();
      const items: ReactNode[] = [];
      while (i < lines.length) {
        const m = (bullet ? /^[*+-]\s+(.*)$/ : /^\d{1,9}[.)]\s+(.*)$/).exec(lines[i]!);
        if (!m) break;
        const task = /^\[([ xX])\]\s+(.*)$/.exec(m[1]!);
        if (task) items.push(<li key={items.length} dir="auto"><span aria-hidden="true">{task[1] !== " " ? "✓" : ""}</span>{inlineNodes(task[2]!)}</li>);
        else items.push(<li key={items.length} dir="auto">{inlineNodes(m[1]!)}</li>);
        i++;
      }
      nodes.push(bullet ? <ul key={nodes.length}>{items}</ul> : <ol key={nodes.length}>{items}</ol>);
      continue;
    }
    para.push(line);
    i++;
  }
  flushPara();
  return nodes;
}

function Markdown({ text }: { text: string }) {
  return (
    <div className="md" style={{ fontSize: "var(--chat-content-font-size, 14px)" }}>
      {splitFences(text).flatMap((part, idx) =>
        part.kind === "code"
          ? [<CodeBlock key={idx} lang={part.lang} source={part.text} />]
          : [<div key={idx}>{proseBlockNodes(part.text)}</div>],
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tool cards
// ---------------------------------------------------------------------------

function diffLines(diff: string): ReactNode[] {
  const lines = diff.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines.map((line, idx) => {
    const mark = line.startsWith("@@") ? "hunk" : line.startsWith("+") && !line.startsWith("+++") ? "added" : line.startsWith("-") && !line.startsWith("---") ? "removed" : "context";
    return (
      <div key={idx} className={`diff-line ${mark}`} style={{
        background: mark === "added" ? "var(--diff-added-bg)" : mark === "removed" ? "var(--diff-removed-bg)" : undefined,
        color: mark === "added" ? "var(--success)" : mark === "removed" ? "var(--danger)" : undefined,
        fontFamily: "var(--font-mono)", fontSize: "13px",
      }}>
        {line || "\u00a0"}
      </div>
    );
  });
}

function ToolCard({ call, result }: { call: ToolCallRef; result?: Extract<TranscriptEntry, { kind: "tool_result" }> }) {
  const state = result ? (result.isError === true ? "error" : "done") : "pending";
  const preview = toolCallPreview(call.name, call.arguments);
  const dur = result ? formatDuration(result.durationMs) : "";
  const stateColor = state === "pending" ? "var(--text-muted)" : state === "error" ? "var(--danger)" : "var(--success)";
  return (
    <details className="toolcard" data-state={state} style={{ margin: "0.5rem 0", border: `1px solid ${stateColor}`, borderRadius: "var(--radius)", padding: "0.5rem" }}>
      <summary aria-label={`tool call ${call.name}${preview ? `: ${preview}` : ""} — ${state === "pending" ? "running" : state === "error" ? "failed" : "completed"}`}>
        <span className="toolcard-name" style={{ fontWeight: 700, color: stateColor }}>{call.name}</span>
        {preview && <span dir="auto"> {preview}</span>}
        {dur && <span> · {dur}</span>}
      </summary>
      {call.arguments !== undefined && <pre style={{ fontFamily: "var(--font-mono)", fontSize: "13px", overflowX: "auto" }}>{safeJson(call.arguments)}</pre>}
      {result?.content && <pre style={{ fontFamily: "var(--font-mono)", fontSize: "13px", overflowX: "auto", whiteSpace: "pre-wrap" }}>{result.content}</pre>}
      {result?.contentTruncated && <p style={{ color: "var(--text-muted)" }}>output truncated</p>}
      {result?.diff && <div>{diffLines(result.diff)}</div>}
    </details>
  );
}

function ToolResultRow({ entry }: { entry: Extract<TranscriptEntry, { kind: "tool_result" }> }) {
  const dur = formatDuration(entry.durationMs);
  return (
    <details style={{ margin: "0.5rem 0", border: "1px solid var(--border)", borderRadius: "var(--radius)", padding: "0.5rem" }}>
      <summary>{`tool result${entry.toolName ? ` · ${entry.toolName}` : ""}${dur ? ` · ${dur}` : ""}${entry.isError === true ? " · error" : ""}`}</summary>
      <div dir="auto" style={{ whiteSpace: "pre-wrap" }}>{[entry.toolName, entry.content].filter((s) => typeof s === "string" && s.length > 0).join(" — ") || entry.toolCallId || ""}</div>
    </details>
  );
}

function metaLine(entry: Extract<TranscriptEntry, { kind: "message" }>): ReactNode {
  const bits: string[] = [];
  if (entry.model) bits.push(entry.model);
  const dur = formatDuration(entry.durationMs);
  if (dur) bits.push(dur);
  const calls = Array.isArray(entry.toolCalls) ? entry.toolCalls.length : 0;
  if (calls > 0) bits.push(`${calls} tool call${calls > 1 ? "s" : ""}`);
  const time = shortTime(entry.ts);
  if (time) bits.push(time);
  if (!bits.length) return null;
  return <p style={{ color: "var(--text-muted)", fontSize: "12px", margin: 0 }}>{bits.join(" · ")}</p>;
}

function ThinkingBlock({ entry }: { entry: Extract<TranscriptEntry, { kind: "message" }> }) {
  const thinking = entry.thinking ?? "";
  const preview = thinking.replace(/\s+/g, " ").trim().slice(0, 80);
  const dur = formatDuration(entry.durationMs);
  return (
    <details style={{ margin: "0.5rem 0" }}>
      <summary aria-label={`thinking: ${preview || "…"}`}>thinking{preview ? ` · ${preview}` : ""}{dur ? ` · ${dur}` : ""}</summary>
      <Markdown text={thinking} />
    </details>
  );
}

function renderEntry(entry: TranscriptEntry, paired: Map<string, Extract<TranscriptEntry, { kind: "tool_result" }>>): ReactNode {
  switch (entry.kind) {
    case "session":
      return <article aria-label="Session"><p dir="auto">session{entry.cwd ? ` · ${entry.cwd}` : ""}</p></article>;
    case "model_change":
      return <article aria-label="Model change"><p>model → {entry.provider}/{entry.modelId}</p></article>;
    case "message": {
      if (entry.role === "user") {
        return (
          <article aria-label="User message">
            <div dir="auto" style={{ whiteSpace: "pre-wrap" }}>{entry.text ?? ""}</div>
            {metaLine(entry)}
          </article>
        );
      }
      if (entry.role === "system") {
        return (
          <details>
            <summary>system</summary>
            <div dir="auto">{entry.text || "system message"}</div>
          </details>
        );
      }
      const calls = Array.isArray(entry.toolCalls) ? entry.toolCalls : [];
      return (
        <article aria-label="Assistant message">
          {metaLine(entry)}
          {entry.thinking ? <ThinkingBlock entry={entry} /> : null}
          {entry.text ? <Markdown text={entry.text} /> : null}
          {calls.map((call) => <ToolCard key={call.id || call.name} call={call} result={paired.get(call.id)} />)}
        </article>
      );
    }
    case "tool_result":
      return <ToolResultRow entry={entry} />;
    case "custom":
      return (
        <details>
          <summary>{`custom: ${entry.customType}`}</summary>
          <div />
        </details>
      );
    case "unknown":
      return (
        <details>
          <summary>record</summary>
          <div dir="auto" style={{ whiteSpace: "pre-wrap" }}>{entry.line}</div>
        </details>
      );
    case "compaction":
      return null;
  }
}

function isToolActivity(entry: TranscriptEntry): boolean {
  if (entry.kind === "tool_result") return true;
  return entry.kind === "message" && entry.role === "assistant" && Array.isArray(entry.toolCalls) && entry.toolCalls.length > 0 && !entry.text && !entry.thinking;
}

function renderBlocks(entries: TranscriptEntry[], paired: Map<string, Extract<TranscriptEntry, { kind: "tool_result" }>>): ReactNode[] {
  const blocks: ReactNode[] = [];
  let toolGroupCount = 0;
  let i = 0;
  while (i < entries.length) {
    const entry = entries[i]!;
    if (isToolActivity(entry)) {
      const run: TranscriptEntry[] = [];
      while (i < entries.length && isToolActivity(entries[i]!)) { run.push(entries[i]!); i++; }
      blocks.push(
        <section key={`tool-${blocks.length}`} role="region" aria-label={`Tool activity ${++toolGroupCount}`}>
          {run.flatMap((e, idx) => {
            if (e.kind === "message") return Array.isArray(e.toolCalls) ? e.toolCalls.map((call) => <ToolCard key={`${idx}-${call.id || call.name}`} call={call} result={paired.get(call.id)} />) : [];
            // Paired results are consumed by their card; only orphans draw a row.
            if (e.kind === "tool_result" && e.toolCallId && paired.has(e.toolCallId)) return [];
            if (e.kind !== "tool_result") return [];
            return [<ToolResultRow key={`${idx}-${e.id ?? idx}`} entry={e} />];
          })}
        </section>,
      );
      continue;
    }
    blocks.push(<div key={`entry-${i}`}>{renderEntry(entry, paired)}</div>);
    i++;
  }
  return blocks;
}

// ---------------------------------------------------------------------------
// Transcript
// ---------------------------------------------------------------------------

export function Transcript({ entries, lifecycle = "idle", follow = true, onFollowChange, error = null, onRetry, compaction, beforeWindow }: TranscriptProps) {
  const scrollerRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el || !follow) return;
    el.scrollTop = el.scrollHeight;
  }, [entries, follow]);

  const handleScroll = () => {
    const el = scrollerRef.current;
    if (!el || !onFollowChange) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_THRESHOLD_PX;
    if (nearBottom !== follow) onFollowChange(nearBottom);
  };

  const jumpToLatest = () => {
    const el = scrollerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    onFollowChange?.(true);
  };

  const paired = pairToolResults(entries);
  const compactionIndex = [...entries].reverse().findIndex((e) => e.kind === "compaction");
  const cut = compactionIndex === -1 ? -1 : entries.length - 1 - compactionIndex;
  // `compaction` is an uncapped-branch index when the marker fell outside
  // the capped slice; never use it as a slice index. A slice-local marker
  // (cut >= 0) takes precedence; otherwise a nonnegative server signal
  // means compaction happened before the loaded window.
  const effectiveBeforeWindow = beforeWindow === true || (beforeWindow === undefined && cut < 0 && Number.isInteger(compaction) && (compaction as number) >= 0);

  return (
    <div>
      <section
        ref={scrollerRef}
        aria-label="Transcript"
        role="region"
        tabIndex={0}
        onScroll={handleScroll}
        style={{ overflowY: "auto" }}
      >
        <p data-testid="transcript-live-region" aria-live="polite" className="sr-only">{lifecycleLabel(lifecycle)}</p>
        {error && (
          <div role="alert" style={{ margin: "1rem", padding: "0.75rem", border: "1px solid var(--danger)", borderRadius: "var(--radius)" }}>
            <p>{error}</p>
            {onRetry && (
              <button type="button" className="btn" onClick={onRetry}>Retry</button>
            )}
          </div>
        )}
        <div style={{ maxWidth: "var(--chat-content-max-width, 820px)", marginInline: "auto", width: "100%", padding: "1rem" }}>
          {entries.length === 0 && !error ? (
            <>
              <p>No transcript entries yet.</p>
              {onRetry && <button type="button" className="btn" onClick={onRetry}>Reload transcript</button>}
            </>
          ) : cut >= 0 ? (
            <>
              {cut > 0 && (
                <details>
                  <summary>{`${cut} earlier entries — before the last compaction`}</summary>
                  <div>{renderBlocks(entries.slice(0, cut), paired)}</div>
                </details>
              )}
              <div role="separator" aria-label="compaction boundary" style={{ margin: "1rem 0", color: "var(--text-muted)", textAlign: "center" }}>context compacted</div>
              {renderBlocks(entries.slice(cut + 1), paired)}
            </>
          ) : effectiveBeforeWindow ? (
            <>
              <div role="separator" aria-label="compaction boundary" style={{ margin: "1rem 0", color: "var(--text-muted)", textAlign: "center" }}>context compacted</div>
              {renderBlocks(entries, paired)}
            </>
          ) : (
            renderBlocks(entries, paired)
          )}
        </div>
      </section>
      {!follow && (
        <button type="button" className="btn" onClick={jumpToLatest}>Jump to latest</button>
      )}
    </div>
  );
}
