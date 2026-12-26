import { describe, expect, it } from 'vitest';
import { renderCard } from '../../../src/card/run-renderer.js';
import { initialState, reduce } from '../../../src/card/run-state.js';

describe('上下文窗口占比、分层超时与静默报时渲染', () => {
  it('终态结果卡片底部展示上下文百分比与用量/窗口', () => {
    const doneState = reduce(
      reduce(initialState, { type: 'final_text', content: '已完成' }),
      { type: 'done', terminationReason: 'normal' },
    );
    const withLimit = JSON.stringify(
      renderCard(doneState, {
        agentName: 'Claude Code',
        workspaceName: 'wuye-brain',
        durationMs: 12_000,
        contextUsage: { used: 32_000, limit: 200_000 },
      }),
    );
    expect(withLimit).toContain('Claude Code · wuye-brain · 处理时长 12 秒 · 上下文 16% (32K/200K)');

    const withoutLimit = JSON.stringify(
      renderCard(doneState, {
        agentName: 'Claude Code',
        workspaceName: 'wuye-brain',
        durationMs: 12_000,
        contextUsage: { used: 32_000 },
      }),
    );
    expect(withoutLimit).toContain('Claude Code · wuye-brain · 处理时长 12 秒 · 上下文 32K');
    expect(withoutLimit).not.toContain('%');
  });

  it('超时终态区分模型无响应与工具执行超时', () => {
    const responseTimeout = reduce(initialState, {
      type: 'error',
      terminationReason: 'timeout',
      timeoutStage: 'response',
      timeoutMinutes: 15,
      message: '模型连续无响应',
    });
    expect(JSON.stringify(renderCard(responseTimeout))).toContain('已自动终止：模型 15 分钟无响应');

    const toolTimeout = reduce(initialState, {
      type: 'error',
      terminationReason: 'timeout',
      timeoutStage: 'tool',
      timeoutMinutes: 60,
      message: '工具执行连续无进展',
    });
    expect(JSON.stringify(renderCard(toolTimeout))).toContain('已自动终止：工具执行 60 分钟无响应');

    const legacyTimeout = reduce(initialState, {
      type: 'error',
      terminationReason: 'timeout',
      timeoutMinutes: 60,
      message: '无进展',
    });
    expect(JSON.stringify(renderCard(legacyTimeout))).toContain('已自动终止：60 分钟无响应');
  });

  it('静默等待期展示 elapsed 秒数与分秒格式，收到内容后自动消失', () => {
    const waiting10 = JSON.stringify(renderCard({ ...initialState, silentWaitSeconds: 10 }));
    expect(waiting10).toContain('🧠 正在思考 · 10s');

    const waiting70 = JSON.stringify(renderCard({ ...initialState, silentWaitSeconds: 70 }));
    expect(waiting70).toContain('🧠 正在思考 · 1 分 10 秒');

    const afterText = reduce({ ...initialState, silentWaitSeconds: 20 }, { type: 'text', delta: '来了' });
    expect(afterText.silentWaitSeconds).toBeUndefined();
    expect(JSON.stringify(renderCard(afterText))).not.toContain('· 20s');
  });
});
