/**
 * Context compaction for multi-round agent steps. Every tool round resends the whole step history to the model, so a
 * large tool result read in round 1 is paid for again in every later round. Once the history passes a token budget,
 * tool results older than the most recent rounds are cut to a head excerpt with a note (the agent can call the tool
 * again if it needs the detail). Only tool_result contents change: tool_use / tool_result pairing and the latest
 * results stay intact. A `thinking` block's signature is bound to every earlier message, so truncating an older
 * tool_result invalidates the signature of any thinking block still later in the history; those blocks are stripped
 * (Anthropic documents dropping thinking blocks when continuing without them as safe — see stripThinkingFrom).
 */
import type Anthropic from "@anthropic-ai/sdk";
import { estimateTokens } from "../ai/models";
import type { ChatMessage } from "../ai/llm";

export const COMPACT_THRESHOLD_TOKENS = 12_000;
export const KEEP_RECENT_USER_TURNS = 2;
export const KEEP_CHARS = 1_200;
const MIN_CHARS_TO_COMPACT = 2_000;
const MARK = "[compacted by runtime";

type ResultBlock = Anthropic.Beta.BetaToolResultBlockParam;

function textOf(b: ResultBlock): string {
  if (typeof b.content === "string") return b.content;
  return (b.content ?? []).map((x) => ("text" in x ? x.text : "")).join("\n");
}

export function historyTokens(messages: ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + estimateTokens(typeof m.content === "string" ? m.content : JSON.stringify(m.content)), 0);
}

/**
 * Strips `thinking` / `redacted_thinking` blocks from every assistant message after `afterIndex` (exclusive),
 * leaving its other content (text, tool_use) intact. Call this whenever an earlier message's content changes: a
 * thinking block's signature is a function of everything that preceded it, so once that prefix no longer matches
 * what the model saw, resending the signature unchanged gets "Invalid signature in thinking block" from the API.
 * Dropping the block instead is the documented-safe recovery (no signature is sent for it to be checked against).
 */
export function stripThinkingFrom(messages: ChatMessage[], afterIndex: number): void {
  for (let i = afterIndex + 1; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "assistant" || typeof m.content === "string") continue;
    m.content = (m.content as Anthropic.Beta.BetaContentBlockParam[]).filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking");
  }
}

/**
 * Compacts in place. Returns the estimated number of tokens removed from the history (0 when nothing changed).
 * Idempotent: already-compacted results are left alone.
 */
export function compactHistory(messages: ChatMessage[], threshold = COMPACT_THRESHOLD_TOKENS): number {
  if (historyTokens(messages) <= threshold) return 0;
  const userIdx = messages.map((m, i) => (m.role === "user" ? i : -1)).filter((i) => i >= 0);
  const protectedFrom = userIdx.length > KEEP_RECENT_USER_TURNS ? userIdx[userIdx.length - KEEP_RECENT_USER_TURNS] : Infinity;
  let removed = 0;
  let truncatedAt = -1;
  messages.forEach((m, i) => {
    if (i === 0 || i >= protectedFrom || m.role !== "user" || typeof m.content === "string") return; // keep the assignment and recent rounds
    for (const block of m.content as Anthropic.Beta.BetaContentBlockParam[]) {
      if (block.type !== "tool_result") continue;
      const b = block as ResultBlock;
      const text = textOf(b);
      if (text.length < MIN_CHARS_TO_COMPACT || text.includes(MARK)) continue;
      const kept = text.slice(0, KEEP_CHARS);
      const note = `\n${MARK}: ${text.length - KEEP_CHARS} characters of this older tool result were removed to save context; call the tool again if you need them]`;
      removed += estimateTokens(text) - estimateTokens(kept + note);
      b.content = kept + note;
      if (truncatedAt === -1 || i < truncatedAt) truncatedAt = i;
    }
  });
  if (truncatedAt !== -1) stripThinkingFrom(messages, truncatedAt);
  return Math.max(0, removed);
}
