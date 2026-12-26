import type { AgentEvent } from '../types';

interface ContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

interface ClaudeUsageRaw {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

interface ClaudeRawEvent {
  type?: string;
  subtype?: string;
  result?: string;
  is_error?: boolean;
  session_id?: string;
  cwd?: string;
  model?: string;
  message?: {
    model?: string;
    content?: ContentBlock[];
    usage?: ClaudeUsageRaw;
  };
  usage?: ClaudeUsageRaw;
  modelUsage?: Record<string, { contextWindow?: number }>;
  total_cost_usd?: number;
}

export interface ClaudeStreamState {
  lastAssistantModel?: string;
  lastRequestContextTokens?: number;
}

export function createClaudeStreamState(): ClaudeStreamState {
  return {};
}

export function* translateEvent(raw: unknown, state?: ClaudeStreamState): Generator<AgentEvent> {
  if (!raw || typeof raw !== 'object') return;
  const evt = raw as ClaudeRawEvent;

  if (evt.type === 'system' && evt.subtype === 'init') {
    yield {
      type: 'system',
      sessionId: evt.session_id,
      cwd: evt.cwd,
      model: evt.model,
    };
    return;
  }

  if (evt.type === 'assistant') {
    if (state && evt.message) {
      if (typeof evt.message.model === 'string' && evt.message.model) {
        state.lastAssistantModel = evt.message.model;
      }
      if (evt.message.usage) {
        const contextTokens = sumContextTokens(evt.message.usage);
        if (contextTokens > 0) {
          state.lastRequestContextTokens = contextTokens;
        }
      }
    }
    if (evt.message?.content) {
      for (const block of evt.message.content) {
        if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          yield { type: 'text', delta: block.text };
        } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
          yield { type: 'thinking', delta: block.thinking };
        } else if (block.type === 'tool_use' && block.id && block.name) {
          yield { type: 'tool_use', id: block.id, name: block.name, input: block.input };
        }
      }
    }
    return;
  }

  if (evt.type === 'user' && evt.message?.content) {
    for (const block of evt.message.content) {
      if (block.type === 'tool_result' && block.tool_use_id) {
        const output =
          typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
        yield {
          type: 'tool_result',
          id: block.tool_use_id,
          output,
          isError: block.is_error === true,
        };
      }
    }
    return;
  }

  if (evt.type === 'result') {
    if (
      evt.subtype === 'success' &&
      evt.is_error !== true &&
      typeof evt.result === 'string' &&
      evt.result.trim()
    ) {
      yield { type: 'final_text', content: evt.result };
    }
    const contextWindowTokens = resolveContextWindow(evt.modelUsage, state?.lastAssistantModel);
    if (evt.usage || state?.lastRequestContextTokens !== undefined) {
      yield {
        type: 'usage',
        inputTokens: evt.usage?.input_tokens,
        outputTokens: evt.usage?.output_tokens,
        cachedInputTokens: evt.usage?.cache_read_input_tokens,
        ...(evt.usage?.cache_creation_input_tokens !== undefined
          ? { cacheCreationInputTokens: evt.usage.cache_creation_input_tokens }
          : {}),
        ...(state?.lastRequestContextTokens !== undefined
          ? { lastRequestContextTokens: state.lastRequestContextTokens }
          : {}),
        ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
        costUsd: evt.total_cost_usd,
      };
    }
    yield { type: 'done', sessionId: evt.session_id, terminationReason: 'normal' };
  }
}

function sumContextTokens(usage: ClaudeUsageRaw): number {
  const input = typeof usage.input_tokens === 'number' && Number.isFinite(usage.input_tokens) ? usage.input_tokens : 0;
  const cacheCreate =
    typeof usage.cache_creation_input_tokens === 'number' && Number.isFinite(usage.cache_creation_input_tokens)
      ? usage.cache_creation_input_tokens
      : 0;
  const cacheRead =
    typeof usage.cache_read_input_tokens === 'number' && Number.isFinite(usage.cache_read_input_tokens)
      ? usage.cache_read_input_tokens
      : 0;
  return input + cacheCreate + cacheRead;
}

function resolveContextWindow(
  modelUsage: Record<string, { contextWindow?: number }> | undefined,
  preferredModel: string | undefined,
): number | undefined {
  if (!modelUsage || typeof modelUsage !== 'object') return undefined;
  if (preferredModel) {
    const preferred = modelUsage[preferredModel]?.contextWindow;
    if (typeof preferred === 'number' && Number.isFinite(preferred) && preferred > 0) {
      return preferred;
    }
  }
  let best: number | undefined;
  for (const entry of Object.values(modelUsage)) {
    const win = entry?.contextWindow;
    if (typeof win === 'number' && Number.isFinite(win) && win > 0) {
      best = best === undefined ? win : Math.max(best, win);
    }
  }
  return best;
}
