import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { TerminalActionAuth } from '../../../src/card/terminal-action-auth.js';

describe('终态快捷动作签名', () => {
  it('同一签名密钥重建后仍能验证动作，并恢复脱敏前的完整 prompt', () => {
    const prompt = '读取 /matter/client@example.com/合同.docx 并提取违约条款';
    const beforeRestart = new TerminalActionAuth({ secret: 'stable-app-secret' });
    const token = beforeRestart.sign({ chatId: 'oc_group', scope: 'oc_group:th_topic', prompt });
    const afterRestart = new TerminalActionAuth({ secret: 'stable-app-secret' });

    expect(token).not.toContain('客户@example.com');
    expect(token).not.toContain('client@example.com');
    expect(afterRestart.verify(token, { chatId: 'oc_group', scope: 'oc_group:th_topic' }))
      .toEqual({ ok: true, prompt });
    expect(afterRestart.verify(token, { chatId: 'oc_group', scope: 'oc_group:th_topic' }))
      .toEqual({ ok: true, prompt });
  });

  it('拒绝被修改的 prompt、chat、scope 与签名', () => {
    const auth = new TerminalActionAuth({ secret: 'stable-app-secret' });
    const token = auth.sign({ chatId: 'oc_group', scope: 'oc_group', prompt: '将对比结果保存到 /matter/result.md' });

    expect(auth.verify(token, {
      chatId: 'oc_other', scope: 'oc_group',
    })).toMatchObject({ ok: false });
    expect(auth.verify(token, {
      chatId: 'oc_group', scope: 'oc_group:th_topic',
    })).toMatchObject({ ok: false });
    expect(auth.verify(`${token.slice(0, -1)}x`, {
      chatId: 'oc_group', scope: 'oc_group',
    })).toMatchObject({ ok: false });
  });

  it('签发并校验可选 label，缺失 label 时不添加 undefined 键，超长或篡改 label 被拒', () => {
    const auth = new TerminalActionAuth({ secret: 'stable-app-secret' });
    const withLabel = auth.sign({
      chatId: 'oc_group',
      scope: 'oc_group',
      prompt: '严格按灰度顺序先通过 uu-ssh duanyu 升级再升 deng',
      label: '串行升段煜+邓',
    });
    expect(auth.verify(withLabel, { chatId: 'oc_group', scope: 'oc_group' })).toEqual({
      ok: true,
      prompt: '严格按灰度顺序先通过 uu-ssh duanyu 升级再升 deng',
      label: '串行升段煜+邓',
    });

    const withoutLabel = auth.sign({
      chatId: 'oc_group',
      scope: 'oc_group',
      prompt: '旧卡片兼容测试',
    });
    const verifiedLegacy = auth.verify(withoutLabel, { chatId: 'oc_group', scope: 'oc_group' });
    expect(verifiedLegacy).toEqual({ ok: true, prompt: '旧卡片兼容测试' });
    expect('label' in verifiedLegacy).toBe(false);

    const forgedTooLong = Buffer.from(JSON.stringify({
      v: 1,
      c: 'oc_group',
      s: 'oc_group',
      p: '合法 prompt',
      l: '超过十二个字符的非法按钮名称',
    }), 'utf8').toString('base64url');
    const forgedSig = createHmac('sha256', 'stable-app-secret')
      .update(`bridge_action.v1.${forgedTooLong}`)
      .digest('base64url');
    expect(auth.verify(`bridge_action.v1.${forgedTooLong}.${forgedSig}`, {
      chatId: 'oc_group',
      scope: 'oc_group',
    })).toEqual({ ok: false, reason: 'malformed' });

    const parts = withLabel.split('.');
    const decoded = JSON.parse(Buffer.from(parts[2]!, 'base64url').toString('utf8')) as Record<string, unknown>;
    decoded.l = '篡改标签';
    const tamperedPayload = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url');
    expect(auth.verify(`${parts[0]}.${parts[1]}.${tamperedPayload}.${parts[3]}`, {
      chatId: 'oc_group',
      scope: 'oc_group',
    })).toEqual({ ok: false, reason: 'bad-signature' });
  });
});
