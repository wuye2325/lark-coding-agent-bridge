import { describe, expect, it, vi } from 'vitest';
import { consumeCotEvents, CotClient, CotPublisher, cotBriefToolTitle, finalAnswerOnlyState } from '../../../src/bot/cot.js';
import type { AgentEvent } from '../../../src/agent/types.js';
import type { RunState } from '../../../src/card/run-state.js';
import { translateEvent } from '../../../src/agent/claude/stream-json.js';

describe('COT event mapping', () => {
  it('publishes assistant progress text and brief tool summaries', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-1',
      scope: 'oc_chat:omt_topic',
      inputPreview: 'draw a bear',
    });
    await publisher.start();

    await consumeCotEvents(iterate([
      { type: 'text', delta: '我会先生成图片。' },
      { type: 'tool_use', id: 'tool-1', name: 'command_execution', input: { command: 'echo bear' } },
      { type: 'tool_result', id: 'tool-1', output: 'ok', isError: false },
      { type: 'text', delta: '图片已经生成。' },
      { type: 'done', terminationReason: 'normal' },
    ]), publisher, { detail: 'brief' });

    const eventTypes = client.events.map((event) => event.event_type);
    expect(eventTypes).toContain('TEXT_MESSAGE_START');
    expect(eventTypes).toContain('TEXT_MESSAGE_CONTENT');
    expect(eventTypes).toContain('TEXT_MESSAGE_END');
    expect(eventTypes).toContain('TOOL_CALL_START');
    expect(eventTypes).toContain('TOOL_CALL_RESULT');
    expect(eventTypes).not.toContain('TOOL_CALL_ARGS');

    const textDeltas = client.events
      .filter((event) => event.event_type === 'TEXT_MESSAGE_CONTENT')
      .map((event) => JSON.parse(event.content).delta);
    expect(textDeltas).toEqual(['我会先生成图片。', '图片已经生成。']);

    const toolResult = client.events.find((event) => event.event_type === 'TOOL_CALL_RESULT');
    expect(JSON.parse(toolResult?.content ?? '{}').content).toBe('');
    const toolStart = client.events.find((event) => event.event_type === 'TOOL_CALL_START');
    expect(JSON.parse(toolStart?.content ?? '{}').title).toBe('command_execution — echo bear');
    expect(client.completed).toEqual(['done']);
  });

  it.each([false, true])('简略工具调用只展示一次命令，结果不重复正文：isError=%s', async (isError) => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client, chatId: 'oc_chat', originMessageId: 'om_origin',
      runId: 'run-brief', scope: 'oc_chat', inputPreview: 'run',
    });
    await publisher.start();
    await consumeCotEvents(iterate([
      { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'echo UI_TEST_A' } },
      { type: 'tool_result', id: 'tool-1', output: 'PRIVATE_TOOL_OUTPUT', isError },
      { type: 'done', terminationReason: 'normal' },
    ]), publisher, { detail: 'brief' });

    const toolEvents = client.events.filter(event => event.event_type.startsWith('TOOL_CALL_'));
    const start = toolEvents.find(event => event.event_type === 'TOOL_CALL_START');
    expect(JSON.parse(start?.content ?? '{}').title).toBe('Bash — echo UI_TEST_A');
    const result = toolEvents.find(event => event.event_type === 'TOOL_CALL_RESULT');
    expect(JSON.parse(result?.content ?? '{}')).toMatchObject({ toolCallId: 'tool-1', content: '' });
    expect(JSON.stringify(toolEvents).match(/echo UI_TEST_A/g)).toHaveLength(1);
    expect(JSON.stringify(toolEvents)).not.toContain('PRIVATE_TOOL_OUTPUT');
  });

  it.each(['done', 'error'] as const)('中断通过 %s 事件结束时保留中断说明，不发送运行失败', async (type) => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client, chatId: 'oc_chat', originMessageId: 'om_origin',
      runId: 'run-interrupted', scope: 'oc_chat', inputPreview: 'run',
    });
    await publisher.start();
    await consumeCotEvents(iterate([
      type === 'done'
        ? { type, terminationReason: 'interrupted' }
        : { type, terminationReason: 'interrupted', message: '已中断' },
    ]), publisher, { detail: 'brief' });

    expect(client.completed).toEqual(['done']);
    expect(client.events.some(event => event.event_type === 'RUN_ERROR')).toBe(false);
    const terminal = client.events.find(event => event.event_type === 'RUN_FINISHED');
    expect(JSON.parse(terminal?.content ?? '{}').status).toBe('interrupted');
    expect(client.events.filter(event => event.event_type === 'TEXT_MESSAGE_CONTENT')
      .map(event => JSON.parse(event.content).delta)).toContain('本轮任务已中断。');
  });

  it('includes tool args and output only in detailed mode', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-2',
      scope: 'oc_chat',
      inputPreview: 'run',
    });
    await publisher.start();

    await consumeCotEvents(iterate([
      { type: 'tool_use', id: 'tool-1', name: 'command_execution', input: { command: 'pwd' } },
      { type: 'tool_result', id: 'tool-1', output: 'workspace', isError: false },
      { type: 'done', terminationReason: 'normal' },
    ]), publisher, { detail: 'detailed' });

    expect(client.events.map((event) => event.event_type)).toContain('TOOL_CALL_ARGS');
    const result = client.events.find((event) => event.event_type === 'TOOL_CALL_RESULT');
    expect(JSON.parse(result?.content ?? '{}').content).toEqual({
      type: 'code',
      code: 'workspace',
    });
  });

  it('keeps event timestamps strictly monotonic numbers even when Date.now() does not advance', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const client = new FakeCotClient();
      const publisher = new CotPublisher({
        client,
        chatId: 'oc_chat',
        originMessageId: 'om_origin',
        runId: 'run-monotonic',
        scope: 'oc_chat',
        inputPreview: 'monotonic',
      });
      await publisher.start();
      await consumeCotEvents(iterate([
        { type: 'text', delta: 'a' },
        { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } },
        { type: 'tool_result', id: 'tool-1', output: 'ok', isError: false },
        { type: 'done', terminationReason: 'normal' },
      ]), publisher, { detail: 'brief' });

      expect(client.events.length).toBeGreaterThanOrEqual(5);
      for (let i = 0; i < client.events.length; i += 1) {
        expect(typeof client.events[i]!.timestamp).toBe('number');
        if (i > 0) {
          expect(client.events[i]!.timestamp).toBeGreaterThan(client.events[i - 1]!.timestamp);
        }
      }
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('suppresses all tool details from native CoT while tool display is hidden', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-hidden-tools',
      scope: 'oc_chat',
      inputPreview: 'run',
    });
    await publisher.start();

    await consumeCotEvents(iterate([
      { type: 'tool_use', id: 'tool-secret', name: 'Bash', input: { command: 'private command' } },
      { type: 'tool_result', id: 'tool-secret', output: 'private output', isError: true },
      { type: 'text', delta: '仍展示安全的过程文本' },
      { type: 'done', terminationReason: 'normal' },
    ]), publisher, { detail: 'detailed', showTools: () => false });

    expect(client.events.map((event) => event.event_type)).not.toContain('TOOL_CALL_START');
    expect(client.events.map((event) => event.event_type)).not.toContain('TOOL_CALL_ARGS');
    expect(client.events.map((event) => event.event_type)).not.toContain('TOOL_CALL_RESULT');
    expect(JSON.stringify(client.events)).not.toMatch(/Bash|private command|private output/);
    expect(JSON.stringify(client.events)).toContain('仍展示安全的过程文本');
  });

  it('advances through generalized stages with hidden tools without publishing the final answer', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-hidden-stage-progress',
      scope: 'oc_chat',
      inputPreview: 'run',
      showTools: () => false,
    });
    await publisher.start();

    await consumeCotEvents(iterate([
      { type: 'tool_use', id: 'tool-secret', name: 'Bash', input: { command: 'private command' } },
      { type: 'tool_result', id: 'tool-secret', output: 'private output', isError: false },
      { type: 'final_text', content: 'FINAL_ANSWER_STAYS_OUT_OF_COT' },
      { type: 'done', terminationReason: 'normal' },
    ]), publisher, { detail: 'brief', showTools: () => false });

    const started = client.events
      .filter((event) => event.event_type === 'STEP_STARTED')
      .map((event) => JSON.parse(event.content));
    const finished = client.events
      .filter((event) => event.event_type === 'STEP_FINISHED')
      .map((event) => JSON.parse(event.content));
    expect(started.map((step) => step.stepName)).toEqual([
      '理解用户问题',
      '处理任务',
      '整理结果',
    ]);
    expect(finished.map((step) => step.stepId)).toEqual(started.map((step) => step.stepId));
    expect(JSON.stringify(client.events)).not.toMatch(/Bash|private command|private output|FINAL_ANSWER_STAYS_OUT_OF_COT/);
    expect(client.events.map((event) => event.event_type)).not.toContain('TOOL_CALL_START');
    expect(client.events.find((event) => event.event_type === 'RUN_FINISHED')?.content)
      .toContain('"status":"done"');
    expect(client.completed).toEqual(['done']);
  });

  it('keeps preceding process text but omits Claude assistant text repeated as final_text', async () => {
    const finalAnswers = [
      'CLAUDE_FINAL_RESULT_SHOULD_STAY_OUT_OF_COT',
      `CLAUDE_LONG_FINAL_RESULT_SHOULD_STAY_OUT_OF_COT ${'长答复内容'.repeat(500)}`,
    ];

    for (const finalAnswer of finalAnswers) {
      const client = new FakeCotClient();
      const publisher = new CotPublisher({
        client,
        chatId: 'oc_chat',
        originMessageId: 'om_origin',
        runId: 'run-claude-final-text-dedup',
        scope: 'oc_chat',
        inputPreview: 'run',
      });
      await publisher.start();
      const rawEvents = [
        { type: 'assistant', message: { content: [{ type: 'text', text: '先前的真实过程进度。' }] } },
        { type: 'assistant', message: { content: [{ type: 'text', text: finalAnswer }] } },
        { type: 'result', subtype: 'success', result: finalAnswer },
      ];
      const events = (async function* (): AsyncIterable<AgentEvent> {
        for (const raw of rawEvents) yield* translateEvent(raw);
      })();

      await consumeCotEvents(events, publisher, { detail: 'brief' });

      const publishedText = client.events
        .filter((event) => event.event_type === 'TEXT_MESSAGE_CONTENT')
        .map((event) => JSON.parse(event.content).delta)
        .join('');
      const started = client.events
        .filter((event) => event.event_type === 'STEP_STARTED')
        .map((event) => JSON.parse(event.content));
      const finished = client.events
        .filter((event) => event.event_type === 'STEP_FINISHED')
        .map((event) => JSON.parse(event.content));

      expect(publishedText).toContain('先前的真实过程进度。');
      expect(publishedText).not.toContain(finalAnswer.slice(0, 20));
      expect(finished.map((step) => step.stepId)).toEqual(started.map((step) => step.stepId));
      expect(client.completed).toEqual(['done']);
    }
  });

  it('flushes and closes buffered process text when the Claude event stream throws', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-claude-stream-error',
      scope: 'oc_chat',
      inputPreview: 'run',
    });
    await publisher.start();
    const events = (async function* (): AsyncIterable<AgentEvent> {
      yield* translateEvent({
        type: 'assistant',
        message: { content: [{ type: 'text', text: '在终态前已经产生的过程文本。' }] },
      });
      throw new Error('stream stopped');
    })();

    await consumeCotEvents(events, publisher, { detail: 'brief' });

    const eventTypes = client.events.map((event) => event.event_type);
    const started = client.events
      .filter((event) => event.event_type === 'STEP_STARTED')
      .map((event) => JSON.parse(event.content));
    const finished = client.events
      .filter((event) => event.event_type === 'STEP_FINISHED')
      .map((event) => JSON.parse(event.content));
    const text = client.events
      .filter((event) => event.event_type === 'TEXT_MESSAGE_CONTENT')
      .map((event) => JSON.parse(event.content).delta)
      .join('');

    expect(text).toBe('在终态前已经产生的过程文本。');
    expect(eventTypes).toContain('TEXT_MESSAGE_START');
    expect(eventTypes).toContain('TEXT_MESSAGE_END');
    expect(finished.map((step) => step.stepId)).toEqual(started.map((step) => step.stepId));
    expect(client.completed).toEqual(['error']);
  });

  it('preserves the Agent error message and terminal reason while tools are hidden', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-hidden-tool-error',
      scope: 'oc_chat',
      inputPreview: 'run',
      showTools: () => false,
    });
    await publisher.start();

    await consumeCotEvents(iterate([
      { type: 'tool_use', id: 'tool-secret', name: 'Bash', input: { command: 'private command' } },
      {
        type: 'error',
        message: 'Agent run timed out while waiting for a response',
        terminationReason: 'timeout',
      },
    ]), publisher, { detail: 'brief', showTools: () => false });

    const started = client.events
      .filter((event) => event.event_type === 'STEP_STARTED')
      .map((event) => JSON.parse(event.content));
    const finished = client.events
      .filter((event) => event.event_type === 'STEP_FINISHED')
      .map((event) => JSON.parse(event.content));
    const error = client.events.find((event) => event.event_type === 'RUN_ERROR');
    expect(finished.map((step) => step.stepId)).toEqual(started.map((step) => step.stepId));
    expect(JSON.parse(error?.content ?? '{}')).toMatchObject({
      code: 'timeout',
      message: 'Agent run timed out while waiting for a response',
    });
    expect(client.events.map((event) => event.event_type)).not.toContain('TOOL_CALL_START');
    expect(client.events.some((event) => event.event_type === 'RUN_FINISHED')).toBe(false);
    expect(client.completed).toEqual(['error']);
  });

  it('emits actionable Chinese network guidance in RUN_ERROR for retryable transport failures', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-network-guidance',
      scope: 'oc_chat',
      inputPreview: 'run',
    });
    await publisher.start();

    const message =
      '模型服务网络连接失败（并非任务本身问题）。\n处理建议：请稍后重新发送刚才的消息；如连续失败，请检查本机网络或代理设置。';
    await consumeCotEvents(iterate([
      {
        type: 'error',
        message,
        rawError: 'workspace routing discovery failed\nstderr: Connection failed: error sending request',
        retryAttempts: 1,
        terminationReason: 'failed',
      },
    ]), publisher, { detail: 'brief' });

    const error = client.events.find((event) => event.event_type === 'RUN_ERROR');
    expect(JSON.parse(error?.content ?? '{}')).toMatchObject({
      code: 'failed',
      message,
    });
    expect(client.completed).toEqual(['error']);
  });

  it('closes stages for interruption, timeout, and stream EOF', async () => {
    const scenarios: Array<{
      runId: string;
      events: AgentEvent[];
      finishedStatus?: string;
      completedReason: string;
    }> = [
      {
        runId: 'run-interrupted-stage',
        events: [
          { type: 'tool_use', id: 'tool-hidden', name: 'Bash', input: { command: 'private command' } },
          { type: 'done', terminationReason: 'interrupted' },
        ],
        finishedStatus: 'interrupted',
        completedReason: 'done',
      },
      {
        runId: 'run-timeout-stage',
        events: [
          { type: 'tool_use', id: 'tool-hidden', name: 'Bash', input: { command: 'private command' } },
          { type: 'done', terminationReason: 'timeout' },
        ],
        finishedStatus: 'timeout',
        completedReason: 'error',
      },
      {
        runId: 'run-ended-without-terminal',
        events: [
          { type: 'tool_use', id: 'tool-hidden', name: 'Bash', input: { command: 'private command' } },
        ],
        completedReason: 'done',
      },
    ];

    for (const scenario of scenarios) {
      const client = new FakeCotClient();
      const publisher = new CotPublisher({
        client,
        chatId: 'oc_chat',
        originMessageId: 'om_origin',
        runId: scenario.runId,
        scope: 'oc_chat',
        inputPreview: 'run',
        showTools: () => false,
      });
      await publisher.start();
      await consumeCotEvents(iterate(scenario.events), publisher, {
        detail: 'brief',
        showTools: () => false,
      });

      const started = client.events
        .filter((event) => event.event_type === 'STEP_STARTED')
        .map((event) => JSON.parse(event.content));
      const finished = client.events
        .filter((event) => event.event_type === 'STEP_FINISHED')
        .map((event) => JSON.parse(event.content));
      expect(finished.map((step) => step.stepId)).toEqual(started.map((step) => step.stepId));
      expect(JSON.stringify(client.events)).not.toMatch(/Bash|private command/);
      if (scenario.finishedStatus) {
        const finishedRun = client.events.find((event) => event.event_type === 'RUN_FINISHED');
        expect(JSON.parse(finishedRun?.content ?? '{}').status).toBe(scenario.finishedStatus);
        expect(client.completed).toEqual([scenario.completedReason]);
      } else {
        expect(client.events.some((event) => event.event_type === 'RUN_FINISHED')).toBe(false);
        expect(client.events.some((event) => event.event_type === 'RUN_ERROR')).toBe(false);
        expect(client.completed).toEqual([scenario.completedReason]);
      }
    }
  });

  it('applies tool visibility changes to the next CoT tool event', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-hot-tool-visibility',
      scope: 'oc_chat',
      inputPreview: 'run',
    });
    await publisher.start();
    const visibility = { showTools: false };
    const events = (async function* (): AsyncIterable<AgentEvent> {
      yield { type: 'tool_use', id: 'tool-hidden', name: 'Bash', input: { command: 'hidden command' } };
      visibility.showTools = true;
      yield { type: 'tool_result', id: 'tool-hidden', output: 'hidden output', isError: false };
      yield { type: 'tool_use', id: 'tool-visible', name: 'Read', input: { file_path: 'visible.ts' } };
      yield { type: 'tool_result', id: 'tool-visible', output: 'visible output', isError: false };
      yield { type: 'done', terminationReason: 'normal' };
    })();

    await consumeCotEvents(events, publisher, {
      detail: 'detailed',
      showTools: () => visibility.showTools,
    });

    const payload = JSON.stringify(client.events);
    expect(payload).toContain('Read');
    expect(payload).toContain('visible.ts');
    expect(payload).toContain('visible output');
    expect(payload).not.toMatch(/Bash|hidden command|hidden output/);
    expect(client.events.some((event) =>
      event.event_type === 'TOOL_CALL_RESULT' &&
      JSON.parse(event.content).toolCallId === 'tool-hidden',
    )).toBe(false);
  });

  it('drops queued tool details when hiding them before the CoT update is sent', async () => {
    const client = new FakeCotClient();
    const visibility = { showTools: true };
    const showTools = () => visibility.showTools;
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-hidden-before-flush',
      scope: 'oc_chat',
      inputPreview: 'run',
      showTools,
    });
    await publisher.start();
    const events = (async function* (): AsyncIterable<AgentEvent> {
      yield { type: 'tool_use', id: 'tool-pending', name: 'Bash', input: { command: 'queued secret' } };
      visibility.showTools = false;
      yield { type: 'done', terminationReason: 'normal' };
    })();

    await consumeCotEvents(events, publisher, { detail: 'detailed', showTools });

    expect(client.events.filter((event) => event.event_type.startsWith('TOOL_CALL_'))).toEqual([]);
    expect(JSON.stringify(client.events)).not.toMatch(/Bash|queued secret/);
    expect(client.completed).toEqual(['done']);
  });

  it('does not publish a result for a tool start dropped at the update boundary', async () => {
    const client = new FakeCotClient();
    const visibility = { showTools: true };
    const showTools = () => visibility.showTools;
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-dropped-tool-start',
      scope: 'oc_chat',
      inputPreview: 'run',
      showTools,
    });
    await publisher.start();
    const events = (async function* (): AsyncIterable<AgentEvent> {
      yield { type: 'tool_use', id: 'tool-dropped', name: 'Bash', input: { command: 'queued command' } };
      visibility.showTools = false;
      await new Promise((resolve) => setTimeout(resolve, 750));
      visibility.showTools = true;
      yield { type: 'tool_result', id: 'tool-dropped', output: 'late result', isError: false };
      yield { type: 'done', terminationReason: 'normal' };
    })();

    await consumeCotEvents(events, publisher, { detail: 'brief', showTools });

    const toolEvents = client.events.filter((event) => event.event_type.startsWith('TOOL_CALL_'));
    expect(toolEvents).toEqual([]);
    expect(JSON.stringify(client.events)).not.toMatch(/Bash|queued command|late result/);
    expect(client.completed).toEqual(['done']);
  });

  it('derives final answer state from text blocks only', () => {
    const state: RunState = {
      blocks: [
        { kind: 'tool', tool: { id: 'tool', name: 'command_execution', input: {}, status: 'done' } },
        { kind: 'text', content: 'final', streaming: false },
      ],
      reasoning: { content: 'hidden', active: true },
      footer: 'streaming',
      terminal: 'done',
    };

    expect(finalAnswerOnlyState(state)).toMatchObject({
      blocks: [{ kind: 'text', content: 'final' }],
      reasoning: { content: '', active: false },
      footer: null,
    });
  });

  it('uses the legacy tool header format for brief COT titles', () => {
    expect(cotBriefToolTitle('command_execution', { command: 'echo hello' }, 'done'))
      .toContain('✅ command_execution');
    expect(cotBriefToolTitle('command_execution', { command: 'echo hello' }, 'done'))
      .toContain('echo hello');
  });

  it('creates the CoT bubble once, addressed to the origin message in a topic', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      // In a topic the trigger message is itself in-topic, so the bubble
      // inherits its thread. No thread_id is passed — message_cot rejects it.
      originMessageId: 'om_in_topic',
      runId: 'run-topic',
      scope: 'oc_chat:omt_topic',
      inputPreview: 'in a topic',
    });
    await publisher.start();

    // Exactly one create — never a second (that would render a duplicate).
    expect(client.createCalls).toEqual([
      { chatId: 'oc_chat', originMessageId: 'om_in_topic' },
    ]);
    expect(publisher.disabled).toBe(false);
  });

  it('disables the publisher when the create is rejected and never retries', async () => {
    const client = new FakeCotClient();
    client.failCreate = new Error('COT API failed: code=10002 msg=Bot/User can NOT be out of the chat.');
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-rejected',
      scope: 'oc_chat:omt_topic',
      inputPreview: 'in a topic',
    });
    await publisher.start();

    expect(client.createCalls).toHaveLength(1);
    expect(publisher.disabled).toBe(true);
    await publisher.finish('done');
    expect(client.completed).toEqual([]);
  });

  it('disables the publisher when the create returns unusable ids and never retries', async () => {
    const client = new FakeCotClient();
    // code=0 response missing cot_id/message_id: the bubble may exist
    // server-side, so a second create would render a duplicate.
    client.createResult = { unexpected: 'shape' };
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-missing-ids',
      scope: 'oc_chat',
      inputPreview: 'run',
    });
    await publisher.start();

    expect(client.createCalls).toHaveLength(1);
    expect(publisher.disabled).toBe(true);
    await publisher.finish('done');
    expect(client.completed).toEqual([]);
  });

  it('addresses CoT create to the chat with the origin message id', async () => {
    const client = new CotClient({ tenant: 'feishu', appId: 'app', appSecret: 'secret' });
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    // Intercept the HTTP layer so we assert only how create() shapes the request.
    (client as unknown as { request: CotClient['request'] }).request = async (path, init) => {
      calls.push({ path, body: JSON.parse(String(init?.body ?? '{}')) });
      return { cot_id: 'cot_x', message_id: 'om_x' };
    };

    await client.create('oc_chat', 'om_origin');
    expect(calls[0]?.path).toContain('receive_id_type=chat_id');
    // thread_id is never a valid receive type for message_cot.
    expect(calls[0]?.path).not.toContain('thread_id');
    expect(calls[0]?.body).toMatchObject({
      receive_id: 'oc_chat',
      origin_message_id: 'om_origin',
      enable_badge: false,
      update_feed_rank: false,
    });
  });

  it('closes the degraded COT bubble with the run outcome when the final update fails', async () => {
    const client = new FakeCotClient();
    client.failUpdate = new Error('field validation failed');
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-degraded',
      scope: 'oc_chat',
      inputPreview: 'run',
    });
    await publisher.start();

    await consumeCotEvents(iterate([
      { type: 'text', delta: 'working' },
      { type: 'done', terminationReason: 'normal' },
    ]), publisher, { detail: 'brief' });

    expect(publisher.disabled).toBe(true);
    expect(publisher.degradedReason).toBe('field validation failed');
    // 成功运行的 CoT 即使过程更新降级，也不应以 reason=error 标成「任务失败」。
    expect(client.completed).toEqual(['done']);
  });

  it('still completes a degraded COT bubble with error when the run itself fails', async () => {
    const client = new FakeCotClient();
    client.failUpdate = new Error('field validation failed');
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-degraded-failed',
      scope: 'oc_chat',
      inputPreview: 'run',
    });
    await publisher.start();

    await consumeCotEvents(iterate([
      { type: 'error', message: 'agent crashed', terminationReason: 'failed' },
    ]), publisher, { detail: 'brief' });

    expect(publisher.disabled).toBe(true);
    expect(client.completed).toEqual(['error']);
  });

  it('closes the COT bubble with done after a background update has permanently disabled publishing', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeCotClient();
      client.failUpdate = new Error('content too long');
      const publisher = new CotPublisher({
        client,
        chatId: 'oc_chat',
        originMessageId: 'om_origin',
        runId: 'run-background-failure',
        scope: 'oc_chat',
        inputPreview: 'run',
      });
      await publisher.start();

      await vi.advanceTimersByTimeAsync(600);
      expect(publisher.disabled).toBe(true);
      expect(client.completed).toEqual([]);

      await consumeCotEvents(iterate([
        { type: 'done', terminationReason: 'normal' },
      ]), publisher, { detail: 'brief' });

      expect(publisher.degradedReason).toBe('content too long');
      expect(client.completed).toEqual(['done']);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps UTF-8 byte length of all CoT events for large Write/Edit/Agent/Bash inputs and long user queries', async () => {
    const client = new FakeCotClient();
    const longChinese = '这是一段包含中文和符号"\n\\😀的超长内容，用于验证字节上限。'.repeat(200);
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-large-payloads',
      scope: 'oc_chat',
      inputPreview: longChinese,
    });
    await publisher.start();

    await consumeCotEvents(iterate([
      { type: 'thinking', delta: longChinese },
      {
        type: 'tool_use',
        id: 'tool-write',
        name: 'Write',
        input: { file_path: '/workspace/spec.md', content: longChinese },
      },
      { type: 'tool_result', id: 'tool-write', output: longChinese, isError: false },
      {
        type: 'tool_use',
        id: 'tool-edit',
        name: 'Edit',
        input: { file_path: '/workspace/spec.md', old_string: longChinese, new_string: longChinese },
      },
      { type: 'tool_result', id: 'tool-edit', output: 'ok', isError: false },
      {
        type: 'tool_use',
        id: 'tool-agent',
        name: 'Agent',
        input: { prompt: longChinese, description: 'deep research' },
      },
      { type: 'tool_result', id: 'tool-agent', output: 'ok', isError: false },
      {
        type: 'tool_use',
        id: 'tool-bash',
        name: 'Bash',
        input: { command: `echo "${longChinese}"` },
      },
      { type: 'tool_result', id: 'tool-bash', output: longChinese, isError: false },
      { type: 'text', delta: longChinese },
      { type: 'done', terminationReason: 'normal' },
    ]), publisher, { detail: 'detailed' });

    expect(publisher.disabled).toBe(false);
    expect(client.completed).toEqual(['done']);
    expect(client.events.length).toBeGreaterThan(0);
    for (const evt of client.events) {
      expect(Buffer.byteLength(evt.content, 'utf8')).toBeLessThanOrEqual(3500);
      expect(() => JSON.parse(evt.content)).not.toThrow();
    }
    const writeArgs = client.events.find(
      (evt) => evt.event_type === 'TOOL_CALL_ARGS' && JSON.parse(evt.content).toolCallId === 'tool-write',
    );
    expect(writeArgs).toBeDefined();
    expect(JSON.parse(writeArgs!.content).delta).toContain('/workspace/spec.md');
    expect(JSON.parse(writeArgs!.content).delta).toContain('omitted');
  });

  it('retries a batch with trimmed events and dropped TOOL_CALL_ARGS on content too long without disabling CoT', async () => {
    const client = new FakeCotClient();
    let failedOnce = false;
    const origUpdate = client.update.bind(client);
    const seenBatches: Array<readonly { event_type: string; content: string; timestamp: number }[]> = [];
    client.update = async (ref, events) => {
      seenBatches.push(events);
      if (!failedOnce) {
        failedOnce = true;
        throw new Error(
          'COT API failed: code=10001 msg=Your request contains an invalid request parameter, ext=AppendCOTEvents: event[3] content too long',
        );
      }
      await origUpdate(ref, events);
    };

    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-retry-too-long',
      scope: 'oc_chat',
      inputPreview: 'run',
    });
    await publisher.start();

    await consumeCotEvents(iterate([
      { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'echo ok' } },
      { type: 'tool_result', id: 'tool-1', output: '输出内容'.repeat(600), isError: false },
      { type: 'done', terminationReason: 'normal' },
    ]), publisher, { detail: 'detailed' });

    expect(publisher.disabled).toBe(false);
    expect(publisher.degradedReason).toBeUndefined();
    expect(client.completed).toEqual(['done']);
    expect(seenBatches.length).toBeGreaterThanOrEqual(2);
    expect(seenBatches[1]?.some((evt) => evt.event_type === 'TOOL_CALL_ARGS')).toBe(false);
    for (const evt of seenBatches[1] ?? []) {
      expect(Buffer.byteLength(evt.content, 'utf8')).toBeLessThanOrEqual(1024);
    }
    const retriedResult = seenBatches[1]?.find((evt) => evt.event_type === 'TOOL_CALL_RESULT');
    expect(retriedResult).toBeDefined();
    const parsedResult = JSON.parse(retriedResult!.content) as { content?: { type?: string; code?: string } };
    expect(parsedResult.content?.type).toBe('code');
    expect(typeof parsedResult.content?.code).toBe('string');
  });

  it('renders file_change with write icon, path summary, and omits oversized diffs under UTF-8 budget', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-file-change',
      scope: 'oc_chat',
      inputPreview: 'edit files',
    });
    await publisher.start();

    const hugeDiff = '修改内容'.repeat(1000);
    await consumeCotEvents(iterate([
      {
        type: 'tool_use',
        id: 'fc-1',
        name: 'file_change',
        input: {
          changes: [
            { path: 'src/a.ts', kind: 'update', diff: hugeDiff },
            { path: 'src/b.ts', kind: 'add', diff: hugeDiff },
          ],
        },
      },
      { type: 'tool_result', id: 'fc-1', output: 'update: src/a.ts\nadd: src/b.ts', isError: false },
      { type: 'done', terminationReason: 'normal' },
    ]), publisher, { detail: 'detailed' });

    const start = JSON.parse(
      client.events.find((evt) => evt.event_type === 'TOOL_CALL_START')?.content ?? '{}',
    ) as { icon?: string; title?: string };
    expect(start.icon).toBe('write');
    expect(start.title).toContain('src/a.ts 等 2 个文件');

    const args = JSON.parse(
      client.events.find((evt) => evt.event_type === 'TOOL_CALL_ARGS')?.content ?? '{}',
    ) as { delta?: string };
    expect(args.delta).toContain('omitted');
    expect(args.delta).not.toContain(hugeDiff.slice(0, 100));
    for (const evt of client.events) {
      expect(Buffer.byteLength(evt.content, 'utf8')).toBeLessThanOrEqual(3500);
    }
  });
});

class FakeCotClient {
  events: Array<{ event_type: string; content: string; timestamp: number }> = [];
  completed: string[] = [];
  createCalls: Array<{ chatId: string; originMessageId?: string }> = [];
  failUpdate: Error | undefined;
  failCreate: Error | undefined;
  createResult: Record<string, unknown> | undefined;

  async create(chatId: string, originMessageId?: string): Promise<Record<string, unknown>> {
    this.createCalls.push({ chatId, originMessageId });
    if (this.failCreate) throw this.failCreate;
    return this.createResult ?? { cot_id: 'cot_fake', message_id: 'om_cot_fake' };
  }

  async update(_ref: unknown, events: readonly { event_type: string; content: string; timestamp: number }[]): Promise<void> {
    if (this.failUpdate) throw this.failUpdate;
    this.events.push(...events);
  }

  async complete(_ref: unknown, reason: string): Promise<void> {
    this.completed.push(reason);
  }
}

async function* iterate(events: readonly AgentEvent[]): AsyncIterable<AgentEvent> {
  for (const event of events) yield event;
}
