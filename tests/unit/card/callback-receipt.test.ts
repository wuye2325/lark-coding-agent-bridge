import { describe, expect, it } from 'vitest';
import { buildCallbackReceiptCard } from '../../../src/card/callback-receipt.js';

describe('buildCallbackReceiptCard', () => {
  it('返回绿头无按钮的已处理回执卡，保留原题正文并清洗本地图片与邮箱', () => {
    const card = buildCallbackReceiptCard(
      {
        title: '确认方案',
        body: '请选择执行路径 ![示例图](/tmp/local.png) 联系 ops@example.com',
      },
      { choice: '方案 A' },
    ) as {
      schema?: string;
      header?: {
        template?: string;
        title?: { content?: string };
        text_tag_list?: Array<{ text?: { content?: string }; color?: string }>;
      };
      body?: { elements?: Array<Record<string, unknown>> };
    };

    expect(card.schema).toBe('2.0');
    expect(card.header?.template).toBe('green');
    expect(card.header?.title?.content).toBe('确认方案');
    expect(card.header?.text_tag_list?.[0]).toEqual({
      tag: 'text_tag',
      text: { tag: 'plain_text', content: '已处理' },
      color: 'green',
    });

    const json = JSON.stringify(card);
    expect(json).not.toContain('"tag":"button"');
    expect(json).not.toContain('![示例图](/tmp/local.png)');
    expect(json).toContain('示例图');
    expect(json).not.toContain('ops@example.com');
    expect(json).toContain('ops[at]example.com');
    expect(json).toContain('✅ **已选择**：方案 A');
  });

  it('多字段与 form_value 格式化展示，脱敏敏感键与邮箱并控制长度', () => {
    const card = buildCallbackReceiptCard(
      { body: '请填写审批信息' },
      {
        decision: 'approve',
        form_value: {
          owner: 'alice@example.com',
          api_token: 'super-secret-token',
          accessKey: 'sk-12345',
          password: 'pw',
          secret: 'sec',
          note: '长备注'.repeat(200),
        },
      },
    );
    const json = JSON.stringify(card);
    expect(json).toContain('已完成选择');
    expect(json).toContain('✅ **已选择**：');
    expect(json).toContain('decision: approve');
    expect(json).toContain('owner: alice[at]example.com');
    expect(json).not.toContain('alice@example.com');
    expect(json).not.toContain('super-secret-token');
    expect(json).not.toContain('sk-12345');
    expect(json).toContain('api_token: ***');
    expect(json).toContain('accessKey: ***');
    expect(json).toContain('password: ***');
    expect(json).toContain('secret: ***');
    const summaryMatch = /✅ \*\*已选择\*\*：([^"]+)/.exec(json);
    expect(summaryMatch).not.toBeNull();
    expect(Array.from(summaryMatch![1]!).length).toBeLessThanOrEqual(301);
  });

  it('递归脱敏嵌套对象与数组中的敏感键', () => {
    const card = buildCallbackReceiptCard(
      { title: '凭据确认' },
      {
        form_value: {
          config: { nestedToken: 'secret-nested-val', label: 'prod' },
          items: [{ apiKey: 'secret-arr-val', name: 'k1' }],
        },
      },
    );
    const json = JSON.stringify(card);
    expect(json).not.toContain('secret-nested-val');
    expect(json).not.toContain('secret-arr-val');
    expect(json).toContain('***');
    expect(json).toContain('prod');
    expect(json).toContain('k1');
  });
});
