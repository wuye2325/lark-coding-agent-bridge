export interface EnrichedCodexError {
  message: string;
  rawError?: string;
  retryable: boolean;
}

export interface EnrichCodexErrorInput {
  message: string;
  stderr: string;
  nonTerminalErrors?: readonly string[];
  isExitFallback?: boolean;
}

const ANSI_ESCAPE_RE = /\x1B\[[0-9;]*[A-Za-z]/g;
const TRACING_LINE_RE =
  /^\d{4}-\d{2}-\d{2}T[\d:.]+Z?\s+(ERROR|WARN|INFO|DEBUG|TRACE)\s+[\w:.-]+:\s*/;
const BENIGN_WARNING_RE = /Model metadata for [`']?[^`'\s]+[`']? not found/i;
const RECONNECT_WRAPPER_RE =
  /^Reconnecting\.\.\.\s+(?:\d+\/\d+|waiting for network)\s*\((.+)\)$/i;
const WS_FALLBACK_WRAPPER_RE =
  /^Falling back from WebSockets to HTTPS transport\.\s*(.+)$/i;

const CONCRETE_ERROR_LINE_RE =
  /connection failed|error sending request|connection refused|connection reset|stream disconnected|timed?\s*out|deadline exceeded|\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ECONNABORTED|EPIPE)\b|\b(?:502|503|504|520|521|522|523|524)\b|\b(?:401|403)\b|unauthorized|forbidden|invalid[_ ]api[_ ]key|authentication failed|login required|token expired|invalid[_ ]grant/i;

const SPECIFIC_TRANSPORT_LINE_RE =
  /connection failed|error sending request|connection refused|connection reset|stream disconnected|timed?\s*out|deadline exceeded|\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ECONNABORTED|EPIPE)\b|\b(?:502|503|504|520|521|522|523|524)\b|\b(?:401|403)\b|unauthorized|forbidden/i;

const GENERIC_WS_ERROR_RE = /failed to connect to Responses WebSocket/i;

const NON_RETRYABLE_RE =
  /\b(?:400|401|403|404|422|429)\b|unauthorized|forbidden|invalid[_ ]api[_ ]key|authentication failed|login required|token expired|invalid[_ ]grant|insufficient[_ ]quota|usage limit|rate limit|billing|account suspended|context[_ ]length[_ ]exceeded|model[_ ]not[_ ]found/i;

const AUTH_ERROR_RE =
  /\b(?:401|403)\b|unauthorized|forbidden|invalid[_ ]api[_ ]key|authentication failed|login required|token expired|invalid[_ ]grant/i;

const RETRYABLE_TRANSPORT_PATTERNS: readonly RegExp[] = [
  /workspace routing discovery failed/i,
  /connection failed/i,
  /error sending request/i,
  /connection refused|\bECONNREFUSED\b/i,
  /connection reset|\bECONNRESET\b|broken pipe|\bEPIPE\b|socket hang up/i,
  /stream disconnected before completion|unexpected eof|early eof/i,
  /failed to connect to responses websocket/i,
  /\b(?:ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ECONNABORTED)\b/i,
  /\b(?:timed?\s*out|request timeout|connect timeout|gateway timeout|deadline exceeded)\b/i,
  /\b(?:502|503|504|520|521|522|523|524)\b|\b(?:bad gateway|service unavailable|internal server error)\b|status(?:\s+code)?\s*[:=]?\s*5\d\d/i,
  /network\s+(?:error|unreachable|disconnected|failure)|dns\s+(?:error|lookup|resolution)/i,
  /server overloaded/i,
];

const MAX_CAUSE_CHARS = 240;

const RETRYABLE_NETWORK_MESSAGE =
  '模型服务网络连接失败（并非任务本身问题）。\n处理建议：请稍后重新发送刚才的消息；如连续失败，请检查本机网络或代理设置。';
const AUTH_ROUTING_MESSAGE =
  '模型服务鉴权失败，无法连接。\n处理建议：请检查 Codex 登录状态或凭证配置后重试。';
const NON_RETRYABLE_ROUTING_MESSAGE =
  '模型服务连接失败（并非任务本身问题）。\n处理建议：请稍后重新发送刚才的消息；如连续失败，请查看下方诊断记录或联系维护者排查。';

export function extractCodexStderrCause(stderr: string): string | undefined {
  const lines = stderr
    .replace(ANSI_ESCAPE_RE, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  let specificError: string | undefined;
  let concreteTracingError: string | undefined;
  let fallbackTracingError: string | undefined;
  let nonTracingConcreteError: string | undefined;

  for (const rawLine of lines) {
    const tracingMatch = rawLine.match(TRACING_LINE_RE);
    if (tracingMatch) {
      const level = tracingMatch[1];
      if (level !== 'ERROR') continue;
      const body = rawLine.slice(tracingMatch[0].length).trim();
      if (!body || BENIGN_WARNING_RE.test(body)) continue;
      fallbackTracingError = body;
      if (CONCRETE_ERROR_LINE_RE.test(body)) {
        concreteTracingError = body;
        if (SPECIFIC_TRANSPORT_LINE_RE.test(body) && !GENERIC_WS_ERROR_RE.test(body)) {
          specificError = body;
        }
      }
      continue;
    }

    if (BENIGN_WARNING_RE.test(rawLine)) continue;
    if (CONCRETE_ERROR_LINE_RE.test(rawLine)) {
      nonTracingConcreteError = rawLine;
    }
  }

  const chosen =
    specificError ?? concreteTracingError ?? fallbackTracingError ?? nonTracingConcreteError;
  return chosen ? truncateCause(redactSecrets(chosen)) : undefined;
}

function extractNonTerminalCause(
  nonTerminalErrors: readonly string[],
  primaryMessage: string,
): string | undefined {
  const primaryTrimmed = primaryMessage.trim();
  for (let i = nonTerminalErrors.length - 1; i >= 0; i--) {
    const raw = nonTerminalErrors[i]?.trim();
    if (!raw || BENIGN_WARNING_RE.test(raw)) continue;
    const unwrapped = unwrapNonTerminalError(raw);
    if (!unwrapped || BENIGN_WARNING_RE.test(unwrapped)) continue;
    if (unwrapped.toLowerCase() === primaryTrimmed.toLowerCase()) continue;
    if (primaryTrimmed.toLowerCase().includes(unwrapped.toLowerCase())) continue;
    return truncateCause(redactSecrets(unwrapped));
  }
  return undefined;
}

function unwrapNonTerminalError(raw: string): string {
  const reconnectMatch = raw.match(RECONNECT_WRAPPER_RE);
  if (reconnectMatch?.[1]) return reconnectMatch[1].trim();
  const wsMatch = raw.match(WS_FALLBACK_WRAPPER_RE);
  if (wsMatch?.[1]) return wsMatch[1].trim();
  return raw;
}

export function isRetryableCodexTransportError(texts: readonly (string | undefined)[]): boolean {
  const combined = texts
    .map((text) => text?.trim() ?? '')
    .filter(Boolean)
    .join('\n');
  if (!combined) return false;
  if (NON_RETRYABLE_RE.test(combined)) return false;
  return RETRYABLE_TRANSPORT_PATTERNS.some((pattern) => pattern.test(combined));
}

const MISSING_THREAD_NON_SESSION_RE =
  /\b(?:401|403|429)\b|unauthorized|forbidden|invalid[_ ]api[_ ]key|authentication failed|login required|token expired|invalid[_ ]grant|model[_ ]not[_ ]found/i;
const MISSING_THREAD_RE =
  /no rollout found|rollout.*not found|thread.*not found|conversation not found|no saved session|session.*not found|unknown thread|missing thread|invalid thread/i;

export function isMissingCodexThreadError(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  if (isRetryableCodexTransportError([trimmed])) return false;
  if (MISSING_THREAD_NON_SESSION_RE.test(trimmed)) return false;
  return MISSING_THREAD_RE.test(trimmed);
}

export function enrichCodexError(input: EnrichCodexErrorInput): EnrichedCodexError {
  const stderrCause = extractCodexStderrCause(input.stderr);
  const nonTerminalCause = extractNonTerminalCause(input.nonTerminalErrors ?? [], input.message);
  const retryable = isRetryableCodexTransportError([input.message, stderrCause, nonTerminalCause]);
  const combined = [input.message, stderrCause, nonTerminalCause].filter(Boolean).join('\n');
  const isAuthError = AUTH_ERROR_RE.test(combined);
  const isRoutingError = /workspace routing discovery failed/i.test(input.message);

  const rawParts = [input.message];
  if (stderrCause && !input.message.includes(stderrCause)) {
    rawParts.push(`stderr: ${stderrCause}`);
  } else if (!stderrCause && nonTerminalCause && !input.message.includes(nonTerminalCause)) {
    rawParts.push(`detail: ${nonTerminalCause}`);
  }
  const rawError = rawParts.join('\n');

  if (retryable) {
    return {
      message: RETRYABLE_NETWORK_MESSAGE,
      rawError,
      retryable: true,
    };
  }

  if (isRoutingError && isAuthError) {
    return {
      message: AUTH_ROUTING_MESSAGE,
      rawError,
      retryable: false,
    };
  }

  if (isRoutingError) {
    return {
      message: NON_RETRYABLE_ROUTING_MESSAGE,
      rawError,
      retryable: false,
    };
  }

  if (!input.isExitFallback && stderrCause && !input.message.includes(stderrCause)) {
    return {
      message: input.message,
      rawError,
      retryable: false,
    };
  }

  return {
    message: input.message,
    retryable: false,
  };
}

function redactSecrets(text: string): string {
  return text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1[REDACTED]')
    .replace(/\b(Authorization\s*[:=]\s*)(?!Bearer\b)[^\s"',}]+/gi, '$1[REDACTED]')
    .replace(/\b(access_token|api_key|token|secret)=([^&\s"',}]+)/gi, '$1=[REDACTED]');
}

function truncateCause(text: string): string {
  const chars = Array.from(text);
  if (chars.length <= MAX_CAUSE_CHARS) return text;
  return `${chars.slice(0, MAX_CAUSE_CHARS - 1).join('')}…`;
}
