import type { NormalizedMessage } from '@larksuite/channel';
import { access, readdir, readFile, readlink, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { ATTACHMENT_BATCH_DIR } from '../../../src/media/batch.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter } from '../../helpers/fake-agent.js';
import { createTmpProfile } from '../../helpers/tmp-profile.js';

const sdk = vi.hoisted(() => ({ channel: undefined as unknown }));
vi.mock('@larksuite/channel', async (importOriginal) => ({
  ...await importOriginal<typeof import('@larksuite/channel')>(),
  createLarkChannel: () => sdk.channel,
}));

import { startChannel } from '../../../src/bot/channel.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  sdk.channel = undefined;
});

describe('多附件批次目录端到端集成（#351）', () => {
  it('links 3+ accepted attachments into .lark-batches and injects batch instructions into prompt', async () => {
    const h = await createHarness();
    await h.deliver('om_file_1', '请看这三份文件', [
      { type: 'file', fileKey: 'file_1', fileName: '采购需求.pdf' },
    ]);
    await h.deliver('om_file_2', '', [
      { type: 'file', fileKey: 'file_2', fileName: '评标细则.docx' },
    ]);
    await h.deliver('om_file_3', '', [
      { type: 'file', fileKey: 'file_3', fileName: '报价表.xlsx' },
    ]);

    await vi.waitFor(() => expect(h.agent.runOptions).toHaveLength(1));

    const batchRoot = join(h.workspaceRealpath, ATTACHMENT_BATCH_DIR);
    const batchDirs = await readdir(batchRoot);
    expect(batchDirs).toHaveLength(1);
    const batchDir = join(batchRoot, batchDirs[0]!);
    const entries = (await readdir(batchDir)).sort();
    expect(entries).toEqual([
      '01-采购需求.pdf',
      '02-评标细则.docx',
      '03-报价表.xlsx',
      'manifest.json',
    ]);

    expect(await readlink(join(batchDir, '01-采购需求.pdf'))).toContain(h.mediaDir);
    expect(await readFile(join(batchDir, '01-采购需求.pdf'), 'utf8')).toBe('content:file_1');
    expect(await readFile(join(batchDir, '02-评标细则.docx'), 'utf8')).toBe('content:file_2');
    expect(await readFile(join(batchDir, '03-报价表.xlsx'), 'utf8')).toBe('content:file_3');

    const manifest = JSON.parse(await readFile(join(batchDir, 'manifest.json'), 'utf8')) as {
      count: number;
      items: Array<{ name: string; originalName: string; linked: boolean }>;
    };
    expect(manifest.count).toBe(3);
    expect(manifest.items.map((item) => item.name)).toEqual([
      '01-采购需求.pdf',
      '02-评标细则.docx',
      '03-报价表.xlsx',
    ]);
    expect(manifest.items.every((item) => item.linked)).toBe(true);

    const prompt = h.agent.runOptions[0]!.prompt;
    expect(prompt).toContain(batchDir);
    expect(prompt).toContain('本次的 3 个附件已按投递顺序整理到批次目录');
  });

  it('does not create .lark-batches below the default threshold of 3', async () => {
    const h = await createHarness();
    await h.deliver('om_file_1', '两份文件', [
      { type: 'file', fileKey: 'file_1', fileName: '采购需求.pdf' },
    ]);
    await h.deliver('om_file_2', '', [
      { type: 'file', fileKey: 'file_2', fileName: '评标细则.docx' },
    ]);

    await vi.waitFor(() => expect(h.agent.runOptions).toHaveLength(1));

    const batchRoot = join(h.workspaceRealpath, ATTACHMENT_BATCH_DIR);
    await expect(access(batchRoot)).rejects.toThrow();
    expect(h.agent.runOptions[0]!.prompt).not.toContain('整理到批次目录');
  });
});

async function createHarness() {
  const tmp = await createTmpProfile('attachment-batch-');
  const workspaceRealpath = await realpath(tmp.workspace);
  const mediaDir = join(tmp.profile, 'media');
  const base = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
    access: { allowedUsers: ['ou_user'], allowedChats: ['oc_chat'] },
  });
  const cfg = { ...base, workspaces: { ...base.workspaces, default: workspaceRealpath } };
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const agent = new FakeAgentAdapter({ id: 'claude', events: [{ type: 'done', terminationReason: 'normal' }] });
  const handlers: { message?: (message: NormalizedMessage) => Promise<void> | void } = {};
  sdk.channel = {
    botIdentity: { openId: 'ou_bot', name: 'Bridge' },
    on(next: typeof handlers) { Object.assign(handlers, next); },
    async connect() {},
    async disconnect() {},
    async getChatMode() { return 'group'; },
    async getAppInfo() { return { ownerId: 'ou_owner' }; },
    async listChats() { return []; },
    async send() { return { messageId: 'om_sent' }; },
    async addReaction() { return 'reaction_1'; },
    async removeReaction() {},
    rawClient: {
      request: vi.fn(async () => ({ data: { items: [] } })),
      im: { v1: { messageReaction: {
        create: vi.fn(async () => ({ data: { reaction_id: 'reaction_1' } })),
        delete: vi.fn(async () => ({})),
      } } },
    },
    async downloadResourceToFile(_messageId: string, key: string, _type: string, dest: string) {
      await writeFile(dest, `content:${key}`, 'utf8');
      return { contentType: 'application/octet-stream' };
    },
  };
  const bridge = await startChannel({
    cfg,
    agent,
    sessions,
    workspaces,
    debounceMs: 20,
    appPaths: {
      mediaDir,
      secretsFile: join(tmp.profile, 'secrets.json'),
      keystoreSaltFile: join(tmp.profile, 'keystore-salt'),
    },
    controls: {
      profile: 'test',
      profileConfig: cfg,
      cfg,
      ownerRefreshState: 'unknown',
      async refreshOwner() {},
      async restart() {},
      async exit() {},
      configPath: join(tmp.profile, 'config.json'),
      processId: 'test',
    },
  });
  cleanups.push(async () => {
    await bridge.disconnect();
    await Promise.all([sessions.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });
  return {
    agent,
    workspaceRealpath,
    mediaDir,
    async deliver(
      messageId: string,
      content: string,
      resources: Array<{ type: string; fileKey: string; fileName?: string }>,
    ) {
      await handlers.message?.({
        messageId,
        content,
        resources,
        chatId: 'oc_chat',
        chatType: 'p2p',
        senderId: 'ou_user',
        senderName: 'User',
        rawContentType: 'file',
        mentions: [],
        mentionedBot: false,
        mentionAll: false,
        createTime: Date.now(),
      } as unknown as NormalizedMessage);
    },
  };
}
