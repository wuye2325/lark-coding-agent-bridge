import { describe, expect, it } from 'vitest';
import {
  enrichCodexError,
  extractCodexStderrCause,
  isRetryableCodexTransportError,
} from '../../../src/agent/codex/error-diagnostics.js';

describe('Codex error diagnostics', () => {
  it('maps Issue #24 routing discovery failure with stderr connection error to actionable retryable guidance', () => {
    const result = enrichCodexError({
      message: 'workspace routing discovery failed',
      stderr:
        '2026-12-23T03:06:12.123456Z ERROR codex_models_manager::manager: failed to refresh available models: Connection failed: error sending request\n',
      nonTerminalErrors: [
        'Reconnecting... 2/5 (workspace routing discovery failed)',
        'workspace routing discovery failed',
      ],
    });

    expect(result.retryable).toBe(true);
    expect(result.message).toContain('模型服务网络连接失败');
    expect(result.message).toContain('并非任务本身问题');
    expect(result.message).toContain('处理建议');
    expect(result.rawError).toContain('workspace routing discovery failed');
    expect(result.rawError).toContain('stderr: failed to refresh available models: Connection failed: error sending request');
  });

  it('extracts unwrapped WebSocket fallback causes from nonTerminalErrors when stderr is sparse', () => {
    const result = enrichCodexError({
      message: 'workspace routing discovery failed',
      stderr: '',
      nonTerminalErrors: [
        'Model metadata for `gpt-6.3-astra` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.',
        'Falling back from WebSockets to HTTPS transport. stream disconnected before completion: Connection refused (os error 61)',
      ],
    });

    expect(result.retryable).toBe(true);
    expect(result.rawError).toContain('detail: stream disconnected before completion: Connection refused (os error 61)');
    expect(result.rawError).not.toContain('Model metadata');
  });

  it('prefers concrete transport ERROR lines over generic WebSocket stage=Unknown lines', () => {
    const cause = extractCodexStderrCause([
      '2026-12-23T05:49:23.868229Z WARN codex_core::models: Model metadata for `gpt-6.3-astra` not found',
      '2026-12-23T05:49:24.100000Z ERROR codex_models_manager::manager: failed to refresh available models: Connection failed: error sending request',
      '2026-12-23T05:49:30.699453Z ERROR codex_api::endpoint::responses_websocket: failed to connect to Responses WebSocket stage=Unknown',
    ].join('\n'));

    expect(cause).toBe('failed to refresh available models: Connection failed: error sending request');
  });

  it.each([
    '502 Bad Gateway',
    '503 Service Unavailable',
    '504 Gateway Timeout',
    'request timed out after 30s',
    'ETIMEDOUT connecting to upstream',
  ])('marks transient transport/5xx error as retryable: %s', (message) => {
    expect(isRetryableCodexTransportError([message])).toBe(true);
    const enriched = enrichCodexError({ message, stderr: '' });
    expect(enriched.retryable).toBe(true);
    expect(enriched.message).toContain('处理建议');
  });

  it.each([
    '401 Unauthorized',
    '403 Forbidden',
    '429 rate limit exceeded',
    'insufficient_quota',
    'invalid_api_key',
    'authentication failed',
  ])('never marks auth/quota/rate-limit errors as retryable: %s', (stderrLine) => {
    expect(isRetryableCodexTransportError(['workspace routing discovery failed', stderrLine])).toBe(false);
    const enriched = enrichCodexError({
      message: 'workspace routing discovery failed',
      stderr: `2026-12-23T03:06:12.123456Z ERROR codex_api::client: ${stderrLine}\n`,
    });
    expect(enriched.retryable).toBe(false);
    expect(enriched.rawError).toContain(stderrLine);
  });

  it('gives auth guidance instead of blind retry when routing fails due to 401', () => {
    const enriched = enrichCodexError({
      message: 'workspace routing discovery failed',
      stderr: '2026-12-23T03:06:12.123456Z ERROR codex_api::client: 401 Unauthorized\n',
    });

    expect(enriched.retryable).toBe(false);
    expect(enriched.message).toContain('鉴权失败');
    expect(enriched.message).toContain('检查 Codex 登录状态');
    expect(enriched.message).not.toContain('请稍后重新发送');
  });

  it('redacts inline credentials from extracted stderr causes', () => {
    const cause = extractCodexStderrCause(
      '2026-12-23T03:06:12Z ERROR codex_api::client: Connection failed Authorization: Bearer sk-secret-123 access_token=tok_abc api_key=key_xyz',
    );

    expect(cause).toBeDefined();
    expect(cause).not.toContain('sk-secret-123');
    expect(cause).not.toContain('tok_abc');
    expect(cause).not.toContain('key_xyz');
    expect(cause).toContain('Bearer [REDACTED]');
    expect(cause).toContain('access_token=[REDACTED]');
    expect(cause).toContain('api_key=[REDACTED]');
  });

  it('leaves benign WARN/INFO stderr and non-transport failures untouched', () => {
    const denied = enrichCodexError({
      message: 'command denied',
      stderr: '2026-12-23T03:06:12Z WARN codex_core: Model metadata for `gpt-6.3-astra` not found\n',
    });
    expect(denied).toEqual({ message: 'command denied', retryable: false });

    const exitFallback = enrichCodexError({
      message: 'codex exited with code 42: boom',
      stderr: 'boom\n',
      isExitFallback: true,
    });
    expect(exitFallback).toEqual({ message: 'codex exited with code 42: boom', retryable: false });
  });
});
