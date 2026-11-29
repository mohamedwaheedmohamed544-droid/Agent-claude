import { anthropicAdapter } from "./anthropic";
import { openaiAdapter } from "./openai";
import { googleAdapter } from "./google";
import type { ProviderAdapter, ProviderId } from "./types";

export const ADAPTERS: Record<ProviderId, ProviderAdapter> = { anthropic: anthropicAdapter, openai: openaiAdapter, google: googleAdapter };
export const adapter = (id: ProviderId): ProviderAdapter => ADAPTERS[id];
export * from "./types";
