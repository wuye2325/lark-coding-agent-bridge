import {
  calloutBox,
  cardBody,
  collapsibleSection,
  HR,
  standardIcon,
  type CardIconToken,
} from './cardkit-primitives';

interface ButtonSpec {
  text: string;
  value: Record<string, unknown>;
  style?: 'primary' | 'primary_filled' | 'danger' | 'default';
  icon?: CardIconToken;
  iconColor?: string;
  disabled?: boolean;
  disabledTips?: string;
  confirm?: { title: string; text: string };
}

interface Shell2Opts {
  title: string;
  subtitle?: string;
  summary: string;
  template?: string;
  iconToken: CardIconToken;
  iconColor?: string;
  tags?: Array<{ text: string; color: string }>;
  widthMode?: 'default' | 'fill' | 'compact';
}

function md(content: string, textSize?: string): object {
  return { tag: 'markdown', content, ...(textSize ? { text_size: textSize } : {}) };
}

function cardButton(spec: ButtonSpec): object {
  const iconColor =
    spec.iconColor ??
    (spec.style === 'danger' ? 'red' : spec.style === 'primary' ? 'blue' : 'grey');
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: spec.text },
    type: spec.style ?? 'default',
    size: 'small',
    ...(spec.icon ? { icon: standardIcon(spec.icon, spec.style === 'primary_filled' ? undefined : iconColor) } : {}),
    ...(spec.disabled ? { disabled: true } : {}),
    ...(spec.disabledTips ? { disabled_tips: { tag: 'plain_text', content: spec.disabledTips } } : {}),
    ...(spec.confirm
      ? {
          confirm: {
            title: { tag: 'plain_text', content: spec.confirm.title },
            text: { tag: 'plain_text', content: spec.confirm.text },
          },
        }
      : {}),
    behaviors: [{ type: 'callback', value: spec.value }],
  };
}

function buttonRow(buttons: ButtonSpec[]): object {
  return {
    tag: 'column_set',
    flex_mode: 'flow',
    horizontal_spacing: 'small',
    columns: buttons.map((spec) => ({
      tag: 'column',
      width: 'auto',
      vertical_align: 'center',
      elements: [cardButton(spec)],
    })),
  };
}

function shell2(opts: Shell2Opts, elements: object[]): object {
  const template = opts.template ?? 'blue';
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      summary: { content: opts.summary },
      ...(opts.widthMode ? { width_mode: opts.widthMode } : {}),
    },
    header: {
      template,
      title: { tag: 'plain_text', content: opts.title },
      ...(opts.subtitle ? { subtitle: { tag: 'plain_text', content: opts.subtitle } } : {}),
      icon: standardIcon(opts.iconToken, opts.iconColor ?? template),
      ...(opts.tags && opts.tags.length > 0
        ? {
            text_tag_list: opts.tags.map((t) => ({
              tag: 'text_tag',
              text: { tag: 'plain_text', content: t.text },
              color: t.color,
            })),
          }
        : {}),
    },
    body: cardBody(elements),
  };
}

export function workspacesCard(current: string | undefined, named: Record<string, string>): object {
  const entries = Object.entries(named);
  const elements: object[] = [
    calloutBox('grey', [md(`**当前 cwd**：\`${escapeCode(current ?? '(未设置)')}\``)]),
  ];

  if (entries.length === 0) {
    elements.push(
      md("暂无命名工作目录。\n<font color='grey'>发送 `/ws save <name>` 把当前 cwd 存为命名工作目录。</font>"),
    );
  } else {
    entries.forEach(([name, path], i) => {
      const isCurrent = path === current;
      const badge = isCurrent ? " <text_tag color='green'>当前</text_tag>" : '';
      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: 'small',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 4,
            vertical_align: 'center',
            elements: [
              md(`**${escapeMd(name)}**${badge}\n<font color='grey'>\`${escapeCode(path)}\`</font>`),
            ],
          },
          {
            tag: 'column',
            width: 'auto',
            vertical_align: 'center',
            elements: [
              buttonRow([
                {
                  text: isCurrent ? '当前' : '切换',
                  value: { cmd: 'ws.use', name },
                  style: isCurrent ? 'default' : 'primary',
                  disabled: isCurrent,
                  disabledTips: isCurrent ? '已是当前工作目录' : undefined,
                },
                {
                  text: '删除',
                  value: { cmd: 'ws.remove', name },
                  style: 'danger',
                  icon: 'delete_outlined',
                  confirm: {
                    title: '确认删除工作目录别名',
                    text: `将移除别名「${name}」（不会删除本地磁盘目录）。`,
                  },
                },
              ]),
            ],
          },
        ],
      });
      if (i < entries.length - 1) elements.push(HR);
    });
  }

  return shell2(
    {
      title: '工作目录',
      summary: `工作目录（${entries.length} 个）`,
      template: 'blue',
      iconToken: 'folder_outlined',
      iconColor: 'blue',
      tags: [{ text: `${entries.length} 个目录`, color: 'neutral' }],
    },
    elements,
  );
}

export interface StatusInfo {
  profileName: string;
  cwd?: string;
  sessionId?: string;
  emptySessionText?: string;
  sessionStale: boolean;
  agentName: string;
  runtimeAccess: {
    label: string;
    value: string;
  };
  larkCliStatus?: 'app' | 'user-ready' | 'user-missing' | 'check-failed';
  activeRun: boolean;
  activeScopes?: string[];
  activeCommentScopes?: string[];
  queue?: { active: number; waiting: number; cap: number };
  /** Optional cached account quota summary (only populated in p2p when warm). */
  quotaSummary?: string;
  ownerState: string;
  /** Session scope (= chatId or chatId:threadId in topic groups). */
  scope: string;
  /** Chat mode — used to label scope. */
  chatMode: 'p2p' | 'group' | 'topic';
}

function larkCliBadgeColor(status: NonNullable<StatusInfo['larkCliStatus']>): string {
  if (status === 'user-ready') return 'green';
  if (status === 'user-missing') return 'orange';
  if (status === 'check-failed') return 'red';
  return 'neutral';
}

export function statusCard(info: StatusInfo): object {
  const sessionLine = info.sessionId
    ? `\`${info.sessionId.slice(0, 8)}…\`${info.sessionStale ? " <text_tag color='orange'>旧 cwd，下一条会新建</text_tag>" : ''}`
    : (info.emptySessionText ?? '(无)');
  // For topic groups, surface that the scope is per-topic so the user
  // knows /cd / /new only affect this topic.
  const scopeLine =
    info.chatMode === 'topic'
      ? `\`${escapeCode(info.scope)}\` _（话题独立 session）_`
      : `\`${escapeCode(info.scope)}\``;
  const cwdLine = info.cwd ? `\`${escapeCode(info.cwd)}\`` : '(未设置)';
  const queueLine = info.queue
    ? `${info.queue.active}/${info.queue.cap} active, ${info.queue.waiting} waiting`
    : 'unknown';

  const leftSummary = [
    `**profile**: \`${escapeCode(info.profileName)}\``,
    `**agent**: ${escapeMd(info.agentName)}`,
    `**${escapeMd(info.runtimeAccess.label)}**: \`${escapeCode(info.runtimeAccess.value)}\``,
  ].join('\n');

  const rightSummaryLines = [
    `**active run**: ${info.activeRun ? "<text_tag color='green'>yes</text_tag>" : "<text_tag color='neutral'>no</text_tag>"}`,
    `**queue**: ${queueLine}`,
    ...(info.larkCliStatus
      ? [`**lark-cli**: <text_tag color='${larkCliBadgeColor(info.larkCliStatus)}'>${info.larkCliStatus}</text_tag>`]
      : []),
  ];

  const detailLines = [
    `**cwd**: ${cwdLine}`,
    `**session**: ${sessionLine}`,
    `**scope**: ${scopeLine}`,
    ...(info.activeScopes && info.activeScopes.length > 0
      ? [
          `**active scopes**: ${info.activeScopes.map((scope) => `\`${escapeCode(scope)}\``).join(', ')}`,
        ]
      : []),
    ...(info.activeCommentScopes && info.activeCommentScopes.length > 0
      ? [
          `**comment runs**: ${info.activeCommentScopes.map((scope) => `\`${escapeCode(scope)}\``).join(', ')}`,
        ]
      : []),
    ...(info.quotaSummary ? [`**quota**: ${escapeMd(info.quotaSummary)}`] : []),
    `<font color='grey'>**owner API**: ${escapeMd(info.ownerState)}</font>`,
  ];

  return shell2(
    {
      title: '当前状态',
      summary: `当前状态 · ${info.profileName}`,
      template: 'blue',
      iconToken: 'list-check_outlined',
      iconColor: 'blue',
      tags: [
        { text: info.profileName, color: 'blue' },
        { text: info.activeRun ? '运行中' : '空闲', color: info.activeRun ? 'green' : 'neutral' },
      ],
    },
    [
      {
        tag: 'column_set',
        flex_mode: 'bisect',
        background_style: 'grey-50',
        horizontal_spacing: 'medium',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            padding: '8px 12px 8px 12px',
            elements: [md(leftSummary)],
          },
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            padding: '8px 12px 8px 12px',
            elements: [md(rightSummaryLines.join('\n'))],
          },
        ],
      },
      md(detailLines.join('\n')),
      HR,
      buttonRow([
        { text: '新会话', value: { cmd: 'new' }, style: 'primary', icon: 'add_outlined' },
        { text: '恢复会话', value: { cmd: 'resume' }, icon: 'chat-history_outlined' },
        { text: '工作目录', value: { cmd: 'ws.list' }, icon: 'folder_outlined' },
        { text: '帮助', value: { cmd: 'help' }, icon: 'info_outlined' },
      ]),
    ],
  );
}

export interface ResumeEntry {
  sessionId: string;
  displayId?: string;
  preview: string;
  relTime: string;
  lineCount?: number;
  detail?: string;
  current?: boolean;
}

export function resumeCard(cwd: string, entries: ResumeEntry[]): object {
  const elements: object[] = [
    calloutBox('grey', [md(`**当前 cwd**：\`${escapeCode(cwd)}\``)]),
  ];

  if (entries.length === 0) {
    elements.push(md('此 cwd 下没有历史会话。'));
  } else {
    entries.forEach((e, i) => {
      const badge = e.current ? " <text_tag color='green'>当前</text_tag>" : '';
      const detail = e.detail ?? `${e.lineCount ?? 0} 条`;
      const displayId = e.displayId ?? e.sessionId;
      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: 'small',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 4,
            vertical_align: 'center',
            elements: [
              md(
                `**${i + 1}.** ${escapeMd(e.preview)}${badge}\n` +
                  `<font color='grey'>\`${displayId.slice(0, 8)}…\` · ${e.relTime} · ${escapeMd(detail)}</font>`,
              ),
            ],
          },
          {
            tag: 'column',
            width: 'auto',
            vertical_align: 'center',
            elements: [
              cardButton({
                text: e.current ? '当前会话' : '恢复',
                value: { cmd: 'resume.use', arg: e.sessionId },
                style: e.current ? 'default' : 'primary',
                disabled: Boolean(e.current),
                disabledTips: e.current ? '已是当前会话' : undefined,
              }),
            ],
          },
        ],
      });
      if (i < entries.length - 1) elements.push(HR);
    });
  }

  return shell2(
    {
      title: '恢复历史会话',
      summary: `恢复历史会话（${entries.length} 条）`,
      template: 'blue',
      iconToken: 'chat-history_outlined',
      iconColor: 'blue',
      tags: [{ text: `${entries.length} 条记录`, color: 'neutral' }],
    },
    elements,
  );
}

export function resumeAppliedCard(cwd: string): object {
  return shell2(
    {
      title: '会话已恢复',
      summary: '会话已恢复',
      template: 'green',
      iconToken: 'done_outlined',
      iconColor: 'green',
    },
    [
      calloutBox('grey', [md(`**当前 cwd**：\`${escapeCode(cwd)}\``)]),
      md('已切换到所选历史会话，直接发消息即可继续。'),
    ],
  );
}

export function helpCard(agentName = 'Agent', agentKind?: 'claude' | 'codex' | 'antigravity'): object {
  const escapedAgentName = escapeMd(agentName);
  const coreLines = [
    '**常用命令**',
    '- `/new` `/reset` — 清空当前 chat 的会话',
    '- `/new chat [name]` — 新建群+新会话，自动拉你进群',
    '- `/resume [N]` — 列出并恢复历史会话（最多 N 条）',
    '- `/cd <path>` — 切换工作目录（会重置 session）',
    '- `/ws list|save <name>|use <name>|remove <name>` — 管理工作目录',
    '- `/stop` — 结束当前正在跑的任务（也可点卡片底部「终止」按钮）',
    '- `/<skill> [参数]` — 调用工作区或全局技能与有效 CLI 指令（三端统一支持）',
    ...(agentKind === 'codex'
      ? [
          '- Codex 兼容：也支持 `$skill-name`（如 `$retro`）；' +
            '`/skills` 选择器仅在 Codex 交互终端可用。',
        ]
      : []),
    ...(agentKind === 'antigravity'
      ? [
          '- Antigravity 历史会话：`/resume` 可列出当前工作区全部顶层 `agy` 会话（含本机终端会话）。',
        ]
      : []),
  ];

  const adminLines = [
    '- `/config` — 调整偏好、访问控制和 lark-cli 身份策略',
    '- `/config slash [off|repo|all]` — 同步飞书 `/` 面板或切换技能同步模式（缺权限时给补授权链接）',
    '- `/status` — 查看当前状态',
    '- `/account` — 查看当前应用；`/account change` 换 appId/secret 并重连',
    '- `/timeout [N|off|default]` — 当前 session 的探活分钟数，`/config` 改全局默认',
    '- `/stop comment:<scopeHash>` — 管理员停止云文档评论任务',
    '- `/timeout comment:<scopeHash> N` — 管理员设置云文档评论任务探活',
    '- `/ps` — 列出本机所有 bot，标识当前正在回复的那个',
    '- `/exit <id|#>` — 关掉指定 bot（用 `/ps` 看 id/序号）',
    '- `/reconnect` — 强制重连 WebSocket（网络抖动后 bot 没反应时用）',
    `- \`/doctor [描述]\` — 把日志和描述交给 ${escapedAgentName} 自助诊断`,
    ...(agentKind === 'antigravity'
      ? ['- `/usage` — 查看账号配额剩余与重置时间（仅管理员）']
      : []),
    '- `/help` — 本帮助',
  ];

  return shell2(
    {
      title: '使用帮助',
      subtitle: `其他内容直接交给 ${agentName}`,
      summary: '使用帮助',
      template: 'blue',
      iconToken: 'info_outlined',
      iconColor: 'blue',
    },
    [
      md(coreLines.join('\n')),
      collapsibleSection({
        title: `**配置、管理与诊断命令**（${adminLines.length} 项）`,
        expanded: false,
        elements: [md(adminLines.join('\n'), 'notation')],
      }),
      HR,
      buttonRow([
        { text: '状态', value: { cmd: 'status' }, style: 'primary', icon: 'list-check_outlined' },
        { text: '恢复会话', value: { cmd: 'resume' }, icon: 'chat-history_outlined' },
        { text: '工作目录', value: { cmd: 'ws.list' }, icon: 'folder_outlined' },
        { text: '新会话', value: { cmd: 'new' }, icon: 'add_outlined' },
      ]),
    ],
  );
}

export interface PsEntry {
  index: number;
  id: string;
  bot: string;
  startedAgo: string;
  current: boolean;
}

export function psCard(entries: PsEntry[], currentProcessId: string): object {
  return shell2(
    {
      title: `当前有 ${entries.length} 个 bot 在运行`,
      summary: `运行中的 bot（${entries.length}）`,
      template: 'blue',
      iconToken: 'list-check_outlined',
      iconColor: 'blue',
      tags: [{ text: `${entries.length} 个实例`, color: 'blue' }],
      widthMode: 'fill',
    },
    [
      {
        tag: 'table',
        page_size: 10,
        row_height: 'low',
        freeze_first_column: false,
        header_style: {
          text_align: 'left',
          text_size: 'normal',
          background_style: 'grey',
          text_color: 'grey',
          bold: true,
          lines: 1,
        },
        columns: [
          {
            name: 'idx',
            display_name: '#',
            width: 'auto',
            data_type: 'text',
            vertical_align: 'center',
            horizontal_align: 'center',
          },
          {
            name: 'id',
            display_name: 'ID',
            width: 'auto',
            data_type: 'lark_md',
            vertical_align: 'center',
            horizontal_align: 'left',
          },
          {
            name: 'bot',
            display_name: 'Bot',
            width: 'auto',
            data_type: 'text',
            vertical_align: 'center',
            horizontal_align: 'left',
          },
          {
            name: 'started',
            display_name: '启动',
            width: 'auto',
            data_type: 'text',
            vertical_align: 'center',
            horizontal_align: 'left',
          },
        ],
        rows: entries.map((e) => ({
          idx: String(e.index),
          id: e.current ? `**${escapeMd(e.id)}**（当前）` : escapeMd(e.id),
          bot: e.bot,
          started: e.startedAgo,
        })),
      },
      md(
        `<font color='grey'>用 \`/exit <id|#>\` 关掉某一个；\`/exit ${escapeCode(currentProcessId)}\` 关掉正在回复你的这个 bot。</font>`,
        'notation',
      ),
    ],
  );
}

function escapeMd(s: string): string {
  return s.replace(/([*_`\\])/g, '\\$1');
}

function escapeCode(s: string): string {
  return s.replace(/`/g, "'");
}
