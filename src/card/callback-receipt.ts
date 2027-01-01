import { cardBody, calloutBox, standardIcon } from './cardkit-primitives';
import type { CallbackReceiptSpec } from './callback-registry';
import { maskEmails } from './mask-email';
import { stripLocalImageMarkdown } from './sanitize-markdown';

const INTERNAL_KEYS = new Set(['__bridge_cb', 'callback_id', 'bridge_token', 'cmd']);
const SENSITIVE_KEY_RE = /secret|token|password|key/i;
const SUMMARY_MAX_CODE_POINTS = 300;

function truncateTailCodePoints(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

function redactSensitiveValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSensitiveValue);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY_RE.test(k) ? '***' : redactSensitiveValue(v);
  }
  return out;
}

function formatReceiptSummary(data: Record<string, unknown>): string {
  const entries: Array<{ key: string; value: string; scalar: boolean }> = [];
  const pushEntry = (key: string, raw: unknown, allowScalarShorthand: boolean): void => {
    const scalar = allowScalarShorthand && (raw === null || ['string', 'number', 'boolean'].includes(typeof raw));
    const value = SENSITIVE_KEY_RE.test(key) ? '***' : formatValue(raw);
    entries.push({ key, value, scalar });
  };
  for (const [key, raw] of Object.entries(data)) {
    if (INTERNAL_KEYS.has(key)) continue;
    if (key === 'form_value' && raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [formKey, formVal] of Object.entries(raw as Record<string, unknown>)) {
        pushEntry(formKey, formVal, false);
      }
      continue;
    }
    pushEntry(key, raw, true);
  }
  if (entries.length === 0) return '已确认';
  const rawSummary =
    entries.length === 1 && entries[0]!.scalar
      ? entries[0]!.value
      : entries.map(({ key, value }) => `${key}: ${value}`).join(' · ');
  return truncateTailCodePoints(maskEmails(rawSummary), SUMMARY_MAX_CODE_POINTS);
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(redactSensitiveValue(value));
}

/** 构造回调消费后的无按钮「已处理」原地回执卡片（保留原题正文并脱敏敏感字段与邮箱）。 */
export function buildCallbackReceiptCard(
  receipt: CallbackReceiptSpec,
  data: Record<string, unknown>,
): object {
  const title = maskEmails(receipt.title?.trim() || '已完成选择');
  const elements: object[] = [];
  const body = receipt.body?.trim();
  if (body) {
    elements.push({
      tag: 'markdown',
      content: maskEmails(stripLocalImageMarkdown(body)),
    });
  }
  elements.push(
    calloutBox('grey', [
      {
        tag: 'markdown',
        content: `✅ **已选择**：${formatReceiptSummary(data)}`,
        text_size: 'notation',
      },
    ]),
  );

  return {
    schema: '2.0',
    config: { summary: { content: `${title}（已处理）` } },
    header: {
      template: 'green',
      title: { tag: 'plain_text', content: title },
      icon: standardIcon('done_outlined', 'green'),
      text_tag_list: [
        {
          tag: 'text_tag',
          text: { tag: 'plain_text', content: '已处理' },
          color: 'green',
        },
      ],
    },
    body: cardBody(elements),
  };
}
