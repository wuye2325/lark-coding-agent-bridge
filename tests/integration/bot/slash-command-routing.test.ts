import type { NormalizedMessage } from '@larksuite/channel';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  CommandCatalogEntry,
  CommandCatalogProvider,
  CommandCatalogQuery,
  CommandLookupResult,
} from '../../../src/agent/command-catalog.js';
import type { AgentAdapter, AgentEvent, AgentRun, AgentRunOptions } from '../../../src/agent/types.js';
import { createDefaultProfileConfig, type AgentKind } from '../../../src/config/profile-schema.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { createTmpProfile } from '../../helpers/tmp-profile.js';

const sdk = vi.hoisted(() => ({ channel: undefined as unknown }));
vi.mock('@larksuite/channel', async (importOriginal) => ({
  ...await importOriginal<typeof import('@larksuite/channel')>(),
  createLarkChannel: () => sdk.channel,
}));

import { startChannel } from '../../../src/bot/channel.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
  sdk.channel = undefined;
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitFor timed out');
}

function makeCatalog(
  entries: readonly CommandCatalogEntry[],
  opts: {
    unavailable?: boolean;
    onLookup?: (name: string) => void;
  } = {},
): CommandCatalogProvider {
  return {
    async listCommands() {
      if (opts.unavailable) {
        return { ok: false, commands: [], error: 'probe-failed' };
      }
      return { ok: true, commands: entries };
    },
    async resolveCommand(query: CommandCatalogQuery & { commandName: string }): Promise<CommandLookupResult> {
      opts.onLookup?.(query.commandName);
      if (opts.unavailable) return { status: 'unavailable', error: 'probe-failed' };
      const needle = query.commandName.toLowerCase();
      const hit = entries.find((e) => e.name.toLowerCase() === needle);
      if (!hit) return { status: 'unknown' };
      if (!hit.enabled) return { status: 'disabled', canonicalName: hit.name, entry: hit };
      return { status: 'found', canonicalName: hit.name, entry: hit };
    },
  };
}

function makeMsg(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    messageId: 'om_1',
    chatId: 'oc_chat',
    chatType: 'p2p',
    senderId: 'ou_user',
    content: '/retro 总结',
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: Date.now(),
    raw: { sender: { sender_type: 'user' } },
    ...overrides,
  };
}

async function createBridgeHarness(opts: {
  agentKind: AgentKind;
  commandCatalog: CommandCatalogProvider;
  busyMessageMode?: 'queue' | 'steer';
  firstTurnGate?: Promise<void>;
}) {
  const tmp = await createTmpProfile(`slash-routing-${opts.agentKind}-`);
  const startedRuns: AgentRunOptions[] = [];
  const steeredPrompts: string[] = [];
  const sent: Array<{ chatId: string; content: unknown }> = [];

  const agent: AgentAdapter = {
    id: opts.agentKind,
    displayName: opts.agentKind,
    async isAvailable() { return true; },
    run(runOpts: AgentRunOptions): AgentRun {
      startedRuns.push(runOpts);
      const turn = startedRuns.length;
      return {
        runId: runOpts.runId,
        steer(prompt: string) {
          steeredPrompts.push(prompt);
          return true;
        },
        events: (async function* (): AsyncGenerator<AgentEvent> {
          if (opts.agentKind === 'codex') {
            yield { type: 'system', threadId: `th-${turn}` };
          } else {
            yield { type: 'system', sessionId: `sess-${turn}` };
          }
          if (turn === 1 && opts.firstTurnGate) await opts.firstTurnGate;
          yield { type: 'final_text', content: `ok-${turn}` };
          yield { type: 'done', terminationReason: 'normal' };
        })(),
        async stop() {},
        async waitForExit() { return true; },
      };
    },
  };

  const base = createDefaultProfileConfig({
    agentKind: opts.agentKind,
    accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
    access: { allowedUsers: ['ou_user', 'ou_other', 'ou_other_bot'], allowedChats: ['oc_chat'] },
    preferences: { busyMessageMode: opts.busyMessageMode ?? 'queue', messageReply: 'text' },
    ...(opts.agentKind === 'codex' ? { codex: { binaryPath: '/usr/bin/codex' } } : {}),
  });
  const cfg = { ...base, workspaces: { ...base.workspaces, default: tmp.workspace } };
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const handlers: { message?: (msg: NormalizedMessage) => Promise<void> | void } = {};

  sdk.channel = {
    botIdentity: { openId: 'ou_bot', name: '小吴助手' },
    on(next: typeof handlers) { Object.assign(handlers, next); },
    async connect() {},
    async disconnect() {},
    async getChatMode() { return 'group'; },
    async getAppInfo() { return { ownerId: 'ou_owner' }; },
    async listChats() { return []; },
    async send(chatId: string, content: unknown) {
      sent.push({ chatId, content });
      return { messageId: `om_sent_${sent.length}` };
    },
    async fetchRawMessage() { return {}; },
    async downloadResourceToFile(_msgId: string, _fileKey: string, _type: string, destPath: string) {
      await writeFile(destPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      return { contentType: 'image/png', size: 8 };
    },
    addReaction: vi.fn(async () => 'r_1'),
    removeReaction: vi.fn(async () => {}),
    rawClient: {
      request: vi.fn(async () => ({ data: { items: [] } })),
      im: { v1: { messageReaction: { create: vi.fn(async () => ({ data: { reaction_id: 'r1' } })), delete: vi.fn(async () => ({})) } } },
    },
  };

  const bridge = await startChannel({
    cfg,
    agent,
    sessions,
    workspaces,
    commandCatalog: opts.commandCatalog,
    appPaths: {
      mediaDir: join(tmp.profile, 'media'),
      secretsFile: join(tmp.profile, 'secrets.json'),
      keystoreSaltFile: join(tmp.profile, 'keystore-salt'),
    },
    controls: {
      profile: 'test',
      profileConfig: cfg,
      botOwnerId: 'ou_owner',
      ownerRefreshState: 'ok',
      refreshOwner: async () => {},
      restart: async () => {},
      exit: async () => {},
      configPath: join(tmp.profile, 'config.json'),
      cfg,
      processId: 'proc-1',
    },
  });

  cleanups.push(async () => {
    await bridge.disconnect();
    await Promise.all([sessions.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });

  return {
    handlers,
    startedRuns,
    steeredPrompts,
    sent,
    deliver: async (msg: NormalizedMessage) => {
      await handlers.message?.(msg);
    },
  };
}

describe('slash command routing integration (#38)', () => {
  it('routes Claude /<skill> with image-before-command batch merge and case restoration', async () => {
    const h = await createBridgeHarness({
      agentKind: 'claude',
      commandCatalog: makeCatalog([
        { name: 'retro', description: 'Weekly retro', source: 'repo', enabled: true },
      ]),
    });

    await h.deliver(makeMsg({ messageId: 'om_img', content: '<image key="img_1"/>', resources: [{ type: 'image', fileKey: 'img_1' }] }));
    await h.deliver(makeMsg({ messageId: 'om_cmd', content: '/Retro 本周' }));
    await h.deliver(makeMsg({ messageId: 'om_extra', content: '附注' }));

    await waitFor(() => h.startedRuns.length === 1);
    expect(h.startedRuns[0]?.prompt).toBe('/retro 本周\n\n附注');
    expect(h.startedRuns[0]?.appendSystemPrompt).toContain('<attachments>');
  });

  it('routes Antigravity /<skill> verbatim with minimal delta and Codex with UserInput::Skill + $skill rewrite', async () => {
    const agy = await createBridgeHarness({
      agentKind: 'antigravity',
      commandCatalog: makeCatalog([
        { name: 'retro', description: 'Weekly retro', source: 'repo', enabled: true },
      ]),
    });
    await agy.deliver(makeMsg({
      chatType: 'group',
      mentionedBot: true,
      mentions: [{ key: '@_bot', openId: 'ou_bot', name: '小吴助手', isBot: true }],
      content: '@小吴助手 /Retro 总结',
    }));
    await waitFor(() => agy.startedRuns.length === 1);
    expect(agy.startedRuns[0]?.prompt).toBe('/retro 总结');
    expect(agy.startedRuns[0]?.appendSystemPrompt).toContain('仅作用于本轮');
    expect(agy.startedRuns[0]?.appendSystemPrompt).not.toContain('danger-full-access');

    const codex = await createBridgeHarness({
      agentKind: 'codex',
      commandCatalog: makeCatalog([
        {
          name: 'retro',
          description: 'Weekly retro',
          source: 'repo',
          path: '/repo/.agents/skills/retro/SKILL.md',
          enabled: true,
        },
        {
          name: 'muted',
          description: 'Disabled',
          source: 'user',
          path: '/repo/.agents/skills/muted/SKILL.md',
          enabled: false,
        },
      ]),
    });
    await codex.deliver(makeMsg({ messageId: 'om_c1', content: '/Retro 检查' }));
    await waitFor(() => codex.startedRuns.length === 1);
    expect(codex.startedRuns[0]?.skills).toEqual([
      { name: 'retro', path: '/repo/.agents/skills/retro/SKILL.md' },
    ]);
    expect(codex.startedRuns[0]?.prompt).toContain('"$retro 检查"');

    await codex.deliver(makeMsg({ messageId: 'om_c2', content: '/muted' }));
    await waitFor(() => codex.sent.some((m) => JSON.stringify(m.content).includes('已禁用')));
    expect(codex.startedRuns).toHaveLength(1);
  });

  it('blocks unknown commands after debounce without orphaning preceding image, blocks /clear, and degrades on unavailable catalog', async () => {
    const h = await createBridgeHarness({
      agentKind: 'codex',
      commandCatalog: makeCatalog([]),
    });

    await h.deliver(makeMsg({ messageId: 'om_img', content: '<image key="img_1"/>', resources: [{ type: 'image', fileKey: 'img_1' }] }));
    await h.deliver(makeMsg({ messageId: 'om_bad', content: '/nonexistent' }));
    await waitFor(() => h.sent.some((m) => JSON.stringify(m.content).includes('未找到命令或技能')));
    expect(h.startedRuns).toHaveLength(0);

    await h.deliver(makeMsg({ messageId: 'om_clear', content: '/clear' }));
    await waitFor(() => h.sent.some((m) => JSON.stringify(m.content).includes('/new')));
    expect(h.startedRuns).toHaveLength(0);

    const degraded = await createBridgeHarness({
      agentKind: 'codex',
      commandCatalog: makeCatalog([], { unavailable: true }),
    });
    await degraded.deliver(makeMsg({ messageId: 'om_fb', content: '/fresh-skill run' }));
    await waitFor(() => degraded.startedRuns.length === 1);
    expect(degraded.startedRuns[0]?.prompt).toContain('"$fresh-skill run"');
    expect(degraded.startedRuns[0]?.skills).toBeUndefined();
  });

  it('skips steer for image-before-slash post messages and splits multiple slash commands sequentially', async () => {
    const gate = deferred<void>();
    const h = await createBridgeHarness({
      agentKind: 'claude',
      busyMessageMode: 'steer',
      firstTurnGate: gate.promise,
      commandCatalog: makeCatalog([
        { name: 'first', description: 'First', source: 'repo', enabled: true },
        { name: 'second', description: 'Second', source: 'repo', enabled: true },
      ]),
    });

    await h.deliver(makeMsg({ messageId: 'om_run1', content: 'start long turn' }));
    await waitFor(() => h.startedRuns.length === 1);

    await h.deliver(makeMsg({
      messageId: 'om_post_slash',
      content: '![image](img_k)\n/first one',
      resources: [{ type: 'image', fileKey: 'img_k' }],
    }));
    await h.deliver(makeMsg({ messageId: 'om_second', content: '/second two' }));

    await new Promise((r) => setTimeout(r, 100));
    expect(h.steeredPrompts).toEqual([]);

    gate.resolve();
    await waitFor(() => h.startedRuns.length === 3);
    expect(h.startedRuns[1]?.prompt).toBe('/first one');
    expect(h.startedRuns[2]?.prompt).toBe('/second two');
  });

  it('leaves mixed-sender batches, bot senders, and interactive cards on ordinary text path without blocking', async () => {
    const h = await createBridgeHarness({
      agentKind: 'codex',
      commandCatalog: makeCatalog([]),
    });

    await h.deliver(makeMsg({ messageId: 'om_b', senderId: 'ou_other_bot', raw: { sender: { sender_type: 'app' } }, content: '/unknown-bot' }));
    await waitFor(() => h.startedRuns.length === 1);
    expect(h.startedRuns[0]?.prompt).toContain('/unknown-bot');

    await h.deliver(makeMsg({ messageId: 'om_card', rawContentType: 'interactive', content: '/unknown-card' }));
    await waitFor(() => h.startedRuns.length === 2);
    expect(h.startedRuns[1]?.prompt).toContain('/unknown-card');

    await h.deliver(makeMsg({ messageId: 'om_m1', chatType: 'group', mentionedBot: true, senderId: 'ou_user', content: '/unknown-mixed' }));
    await h.deliver(makeMsg({ messageId: 'om_m2', chatType: 'group', mentionedBot: true, senderId: 'ou_other', content: '补充' }));
    await waitFor(() => h.startedRuns.length === 3);
    expect(h.startedRuns[2]?.prompt).toContain('/unknown-mixed');
    expect(h.sent.some((m) => JSON.stringify(m.content).includes('未找到命令或技能'))).toBe(false);
  });
});
