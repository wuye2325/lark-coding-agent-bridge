import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_USAGE_CACHE_TTL_MS,
  clearAntigravityUsageCacheForTests,
  formatAntigravityUsageReport,
  formatAntigravityUsageSummary,
  getCachedAntigravityUsage,
  parseAntigravityUsageOutput,
  setCachedAntigravityUsageForTests,
} from '../../../src/agent/antigravity-usage';
import { isAntigravityQuotaError } from '../../../src/agent/antigravity/acp-protocol';

const REAL_AGY_USAGE_JSON = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response:
    'Gemini Models\tWeekly Limit Remaining\t96%\t2027-01-01T08:09:44Z\n' +
    'Gemini Models\tFive Hour Limit Remaining\t96%\t2026-12-26T12:08:53Z\n' +
    'Claude and GPT models\tWeekly Limit Remaining\t47%\t2026-12-28T14:43:51Z\n' +
    'Claude and GPT models\tFive Hour Limit Remaining\t100%\t\n',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.9648945927619934,
              reset_time: '2027-01-01T08:09:44Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.9564313888549805,
              reset_time: '2026-12-26T12:08:53Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.47273877263069153,
              reset_time: '2026-12-28T14:43:51Z',
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
});

beforeEach(() => {
  clearAntigravityUsageCacheForTests();
});

describe('parseAntigravityUsageOutput', () => {
  it('parses real agy usage --json structured groups and buckets', () => {
    const snap = parseAntigravityUsageOutput(REAL_AGY_USAGE_JSON, 1000);
    expect(snap).toEqual({
      fetchedAt: 1000,
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remainingPercent: 96,
              resetTime: '2027-01-01T08:09:44Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remainingPercent: 96,
              resetTime: '2026-12-26T12:08:53Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remainingPercent: 47,
              resetTime: '2026-12-28T14:43:51Z',
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remainingPercent: 100,
            },
          ],
        },
      ],
    });
  });

  it('falls back to TSV parsing when JSON groups are absent', () => {
    const tsv =
      'Gemini Models\tWeekly Limit Remaining\t88%\t2027-01-01T08:09:44Z\n' +
      'Gemini Models\tFive Hour Limit Remaining\t75%\t\n';
    const snap = parseAntigravityUsageOutput(tsv, 2000);
    expect(snap?.groups).toEqual([
      {
        name: 'Gemini Models',
        buckets: [
          {
            name: 'Weekly Limit Remaining',
            window: 'weekly',
            remainingPercent: 88,
            resetTime: '2027-01-01T08:09:44Z',
          },
          {
            name: 'Five Hour Limit Remaining',
            window: '5h',
            remainingPercent: 75,
          },
        ],
      },
    ]);
  });

  it('returns undefined for empty or unrecognized output', () => {
    expect(parseAntigravityUsageOutput('')).toBeUndefined();
    expect(parseAntigravityUsageOutput('random error text')).toBeUndefined();
  });
});

describe('antigravity usage cache and formatters', () => {
  it('expires cached snapshot after 5 minutes TTL', () => {
    const snap = parseAntigravityUsageOutput(REAL_AGY_USAGE_JSON, 10_000)!;
    setCachedAntigravityUsageForTests(snap, 'default');
    expect(getCachedAntigravityUsage('default', 10_000 + DEFAULT_USAGE_CACHE_TTL_MS - 1)).toEqual(snap);
    expect(getCachedAntigravityUsage('default', 10_000 + DEFAULT_USAGE_CACHE_TTL_MS)).toBeUndefined();
  });

  it('formats compact summary and detailed report in Chinese', () => {
    const snap = parseAntigravityUsageOutput(REAL_AGY_USAGE_JSON, Date.parse('2026-12-26T11:00:00Z'))!;
    expect(formatAntigravityUsageSummary(snap)).toBe('Gemini 5h 96% / 周 96%；Claude/GPT 5h 100% / 周 47%');

    const report = formatAntigravityUsageReport(snap, Date.parse('2026-12-26T11:00:00Z'));
    expect(report).toContain('账号配额');
    expect(report).toContain('Gemini Models');
    expect(report).toContain('Claude and GPT models');
    expect(report).toContain('96%');
    expect(report).toContain('47%');
  });
});

describe('isAntigravityQuotaError', () => {
  it('matches quota/rate-limit errors while excluding auth and missing session errors', () => {
    expect(isAntigravityQuotaError(429, 'Too many requests')).toBe(true);
    expect(isAntigravityQuotaError(-32603, 'RESOURCE_EXHAUSTED: quota exceeded')).toBe(true);
    expect(isAntigravityQuotaError(undefined, 'rate limit exceeded')).toBe(true);
    expect(isAntigravityQuotaError(-32000, 'quota')).toBe(false);
    expect(isAntigravityQuotaError(-32603, 'Failed to read session abc')).toBe(false);
  });
});
