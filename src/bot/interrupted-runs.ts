import { readFile } from 'node:fs/promises';
import type { LarkChannel } from '@larksuite/channel';
import { isFeishuCardExpiredError } from '../card/managed';
import { renderCard } from '../card/run-renderer';
import { log } from '../core/logger';
import { writeFileAtomic } from '../platform/atomic-write';
import type { CotClient } from './cot';
import { removeReaction } from './reaction';

export const DEFAULT_RECOVERY_NOTICE_WINDOW_MS = 2 * 60 * 60 * 1000;
export const RESTART_INTERRUPTED_NOTICE = '**运行因服务重启已中断**，可直接回复「继续」';

export interface ActiveRunArtifact {
  runId: string;
  bootId: string;
  chatId: string;
  originMessageId: string;
  replyInThread?: boolean;
  cot?: { cotId: string; messageId: string };
  cardMessageId?: string;
  typingReactionId?: string;
  runTopic?: string;
  workspaceName?: string;
  agentName?: string;
  startedAt: number;
  updatedAt: number;
  status: 'running' | 'interrupted-by-restart';
}

interface PersistedActiveRunsFile {
  version: 1;
  runs: ActiveRunArtifact[];
}

export interface InterruptedRunStoreOptions {
  now?: () => number;
}

/**
 * Per-profile persistence for minimal Feishu artifact handles belonging to
 * in-flight runs. On restart we only need these handles to stop spinning CoT
 * bubbles, finalize stale cards, and remove leftover Typing reactions.
 */
export class InterruptedRunStore {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly runs = new Map<string, ActiveRunArtifact>();
  private shuttingDown = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(filePath: string, opts: InterruptedRunStoreOptions = {}) {
    this.filePath = filePath;
    this.now = opts.now ?? Date.now;
  }

  async load(): Promise<void> {
    this.runs.clear();
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      log.warn('interrupted-runs', 'load-failed', {
        filePath: this.filePath,
        err: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedActiveRunsFile>;
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.runs)) {
        log.warn('interrupted-runs', 'load-failed', {
          filePath: this.filePath,
          err: 'invalid file format',
        });
        return;
      }
      for (const item of parsed.runs) {
        if (!isValidArtifact(item)) continue;
        this.runs.set(item.runId, { ...item, ...(item.cot ? { cot: { ...item.cot } } : {}) });
      }
    } catch (err) {
      log.warn('interrupted-runs', 'load-failed', {
        filePath: this.filePath,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  beginRun(record: ActiveRunArtifact): void {
    if (this.shuttingDown) return;
    this.runs.set(record.runId, {
      ...record,
      ...(record.cot ? { cot: { ...record.cot } } : {}),
    });
    this.schedulePersist();
  }

  updateRun(
    runId: string,
    patch: Partial<Pick<ActiveRunArtifact, 'cot' | 'cardMessageId' | 'typingReactionId' | 'runTopic'>>,
  ): void {
    if (this.shuttingDown) return;
    const existing = this.runs.get(runId);
    if (!existing) return;
    const next: ActiveRunArtifact = {
      ...existing,
      ...patch,
      ...(patch.cot ? { cot: { ...patch.cot } } : {}),
      updatedAt: this.now(),
    };
    this.runs.set(runId, next);
    this.schedulePersist();
  }

  async clearRun(runId: string): Promise<void> {
    // PM-466 guard: once shutdown starts, subprocess exit callbacks must not
    // erase records that markBootInterrupted() just preserved for recovery.
    if (this.shuttingDown) return;
    if (!this.runs.delete(runId)) return;
    await this.persist();
  }

  async markBootInterrupted(bootId: string): Promise<number> {
    this.shuttingDown = true;
    const ts = this.now();
    let marked = 0;
    for (const [runId, record] of this.runs.entries()) {
      if (record.bootId !== bootId) continue;
      this.runs.set(runId, {
        ...record,
        status: 'interrupted-by-restart',
        updatedAt: ts,
      });
      marked += 1;
    }
    if (marked > 0) {
      await this.persist();
    } else {
      await this.flush();
    }
    return marked;
  }

  pendingForRecovery(currentBootId: string): ActiveRunArtifact[] {
    const out: ActiveRunArtifact[] = [];
    for (const record of this.runs.values()) {
      if (record.bootId === currentBootId) continue;
      out.push({
        ...record,
        ...(record.cot ? { cot: { ...record.cot } } : {}),
      });
    }
    return out;
  }

  async removeRuns(runIds: readonly string[]): Promise<void> {
    let removed = false;
    for (const runId of runIds) {
      if (this.runs.delete(runId)) removed = true;
    }
    if (removed) await this.persist();
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  private schedulePersist(): void {
    void this.persist();
  }

  private persist(): Promise<void> {
    const snapshot: PersistedActiveRunsFile = {
      version: 1,
      runs: [...this.runs.values()],
    };
    const payload = JSON.stringify(snapshot, null, 2);
    const next = this.writeChain.then(async () => {
      try {
        await writeFileAtomic(this.filePath, payload);
      } catch (err) {
        log.warn('interrupted-runs', 'persist-failed', {
          filePath: this.filePath,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    });
    this.writeChain = next;
    return next;
  }
}

export interface RecoverInterruptedRunsDeps {
  store: InterruptedRunStore;
  currentBootId: string;
  channel: Pick<LarkChannel, 'send' | 'updateCard' | 'removeReaction'>;
  cotClient?: Pick<CotClient, 'complete'>;
  now?: () => number;
  noticeWindowMs?: number;
}

export async function recoverInterruptedRuns(deps: RecoverInterruptedRunsDeps): Promise<number> {
  const { store, currentBootId, channel, cotClient } = deps;
  const now = deps.now ?? Date.now;
  const noticeWindowMs = deps.noticeWindowMs ?? DEFAULT_RECOVERY_NOTICE_WINDOW_MS;
  const pending = store.pendingForRecovery(currentBootId);
  if (pending.length === 0) return 0;

  for (const artifact of pending) {
    const card = buildRestartInterruptedCard(artifact);
    if (artifact.cot && cotClient) {
      try {
        await cotClient.complete(artifact.cot, 'error');
      } catch (err) {
        log.warn('interrupted-runs', 'cot-complete-failed', {
          runId: artifact.runId,
          cotId: artifact.cot.cotId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    let updatedInPlace = false;
    if (artifact.cardMessageId) {
      try {
        await channel.updateCard(artifact.cardMessageId, card);
        updatedInPlace = true;
      } catch (err) {
        if (isFeishuCardExpiredError(err)) {
          log.info('interrupted-runs', 'card-expired', {
            runId: artifact.runId,
            cardMessageId: artifact.cardMessageId,
            err: err instanceof Error ? err.message : String(err),
          });
        } else {
          log.warn('interrupted-runs', 'card-update-failed', {
            runId: artifact.runId,
            cardMessageId: artifact.cardMessageId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    if (artifact.typingReactionId) {
      await removeReaction(channel as LarkChannel, artifact.originMessageId, artifact.typingReactionId);
    }

    if (!updatedInPlace && now() - artifact.updatedAt <= noticeWindowMs) {
      try {
        await channel.send(
          artifact.chatId,
          { card },
          {
            replyTo: artifact.originMessageId,
            ...(artifact.replyInThread ? { replyInThread: true } : {}),
          },
        );
      } catch (err) {
        log.warn('interrupted-runs', 'notice-send-failed', {
          runId: artifact.runId,
          chatId: artifact.chatId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  await store.removeRuns(pending.map((r) => r.runId));
  log.info('interrupted-runs', 'recovered', { count: pending.length });
  return pending.length;
}

function buildRestartInterruptedCard(artifact: ActiveRunArtifact): object {
  return renderCard(
    {
      blocks: [],
      reasoning: { content: '', active: false },
      footer: null,
      terminal: 'interrupted',
    },
    {
      ...(artifact.runTopic ? { runTopic: artifact.runTopic } : {}),
      ...(artifact.workspaceName ? { workspaceName: artifact.workspaceName } : {}),
      ...(artifact.agentName ? { agentName: artifact.agentName } : {}),
      interruptedNotice: RESTART_INTERRUPTED_NOTICE,
    },
  );
}

function isValidArtifact(value: unknown): value is ActiveRunArtifact {
  if (!value || typeof value !== 'object') return false;
  const r = value as Partial<ActiveRunArtifact>;
  return (
    typeof r.runId === 'string' &&
    r.runId.length > 0 &&
    typeof r.bootId === 'string' &&
    r.bootId.length > 0 &&
    typeof r.chatId === 'string' &&
    r.chatId.length > 0 &&
    typeof r.originMessageId === 'string' &&
    r.originMessageId.length > 0 &&
    typeof r.startedAt === 'number' &&
    typeof r.updatedAt === 'number' &&
    (r.status === 'running' || r.status === 'interrupted-by-restart')
  );
}
