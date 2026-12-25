/**
 * Slash completion wire type and pure trailing-token projection.
 *
 * Items come from the server catalog (`/api/catalog/completions`); this
 * module owns no command list, skill discovery, `/skill:` expansion, or
 * Pi grammar. Matching is against the server-provided `insertText` only.
 */
export interface CompletionItem {
  kind: "command" | "skill";
  name: string;
  description: string;
  parameterHint?: string;
  insertText: string;
}

function trailingToken(text: string): string | undefined {
  const lastWhitespace = Math.max(text.lastIndexOf(" "), text.lastIndexOf("\t"), text.lastIndexOf("\n"));
  const token = lastWhitespace === -1 ? text : text.slice(lastWhitespace + 1);
  if (!token.startsWith("/")) return undefined;
  return token;
}

export function slashCompletion(
  text: string,
  items: readonly CompletionItem[],
): { items: CompletionItem[]; activeIndex: number } | undefined {
  const token = trailingToken(text);
  if (!token) return undefined;
  const matches = items.filter((item) => typeof item.insertText === "string" && item.insertText.startsWith(token));
  if (matches.length === 0) return undefined;
  return { items: matches, activeIndex: 0 };
}

export function applySlashCompletion(text: string, item: CompletionItem): string {
  const lastWhitespace = Math.max(text.lastIndexOf(" "), text.lastIndexOf("\t"), text.lastIndexOf("\n"));
  const tokenStart = lastWhitespace + 1;
  const token = text.slice(tokenStart);
  if (!token.startsWith("/")) return text;
  return text.slice(0, tokenStart) + item.insertText;
}
