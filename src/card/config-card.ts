import {
  modelLabel,
  REASONING_EFFORT_LEVELS,
  reasoningLevelLabel,
  supportedModels,
  type ModelOption,
} from '../agent/models';
import type { KnownChat } from '../bot/lark-info';
import type { AgentKind, LarkCliIdentityPreset, ProfileMode } from '../config/profile-schema';
import type { BusyMessageMode, CotMessagesMode, MessageReplyMode } from '../config/schema';
import {
  calloutBox,
  cardBody,
  collapsibleSection,
  formActionRow,
  HR,
  standardIcon,
} from './cardkit-primitives';

export interface ConfigFormOpts {
  /** Profile's agent kind — decides which model catalog the picker shows. */
  agentKind: AgentKind;
  /** Deployment mode: 'personal' (default) or 'team'. */
  mode: ProfileMode;
  /** Current model selection (a value from {@link models} or {@link supportedModels}). */
  model: string;
  /** Optional runtime model options (e.g. dynamically discovered Claude mapped models). */
  models?: readonly ModelOption[];
  /**
   * Current reasoning-effort selection (a value from {@link reasoningEfforts}).
   */
  reasoningEffort: string;
  /** Optional runtime reasoning-effort options (e.g. Codex's catalog union). */
  reasoningEfforts?: readonly ModelOption[];
  messageReply: MessageReplyMode;
  showToolCalls: boolean;
  terminalActionsMode?: 'auto' | 'off';
  cotMessages: CotMessagesMode;
  maxConcurrentRuns: number;
  /** 0 means "disabled". */
  runIdleTimeoutMinutes: number;
  requireMentionInGroup: boolean;
  replyInThreadInGroup?: boolean;
  busyMessageMode?: BusyMessageMode;
  larkCliIdentity: LarkCliIdentityPreset;
  allowedUsers: string[];
  allowedChats: string[];
  admins: string[];
  knownChats: KnownChat[];
  /** URL of the running local web console (supervisor `--web-ui` mode). Shown
   * at the top of the card when present; omitted when no console is running. */
  consoleUrl?: string;
}

function collapsedAccessPanel(title: string, elements: object[]): object {
  return collapsibleSection({ title, expanded: false, elements });
}

function bisectRow(left: object[], right: object[]): object {
  return {
    tag: 'column_set',
    flex_mode: 'bisect',
    horizontal_spacing: 'medium',
    columns: [
      { tag: 'column', width: 'weighted', weight: 1, elements: left },
      { tag: 'column', width: 'weighted', weight: 1, elements: right },
    ],
  };
}

function atMentionLine(openIds: string[]): string {
  if (openIds.length === 0) return '_（暂无）_';
  return openIds.map((id) => `<at id="${id}"></at>`).join('  ');
}

function chatList(chatIds: string[], knownChats: KnownChat[]): string {
  if (chatIds.length === 0) return '_（暂无）_';
  const nameMap = new Map(knownChats.map((chat) => [chat.id, chat.name]));
  return chatIds
    .map((id) => `- **${nameMap.get(id) ?? '(未知群)'}**（...${id.slice(-6)}）`)
    .join('\n');
}

/** Form card for `/config`. */
export function configFormCard(opts: ConfigFormOpts): object {
  const teamMode = opts.mode === 'team';
  const teamOverrideNote =
    '\n\n_⚠️ 团队版已开启：本项被覆盖 —— 身份强制为「只允许应用身份」、访问控制不生效。切回个人版后恢复。_';
  const accessElements: object[] = [
    ...(teamMode
      ? [
          {
            tag: 'markdown',
            content:
              '_⚠️ **团队版已开启**：访问控制暂不生效 —— 任何人 @ bot 都能使用（管理命令仍限 owner/管理员）。切回个人版后以下白名单恢复生效。_',
          },
          HR,
        ]
      : []),
    {
      tag: 'markdown',
      content: '_控制谁能通过私聊和群聊使用 bot。**留空 = 不响应聊天消息**。云文档评论按文档权限生效。_',
    },
    HR,
    {
      tag: 'markdown',
      content:
        `**允许私聊的用户**（共 ${opts.allowedUsers.length} 人）\n` +
        `${atMentionLine(opts.allowedUsers)}\n\n` +
        '_加 / 删：_ `/invite user @某人`  `/remove user @某人`',
    },
    HR,
    {
      tag: 'markdown',
      content:
        `**允许响应的群**（共 ${opts.allowedChats.length} 个）\n` +
        `${chatList(opts.allowedChats, opts.knownChats)}\n\n` +
        '_一键加全部 bot 所在的群：_ `/invite all group`\n' +
        '_加 / 删（在目标群里发）：_ `/invite group`  `/remove group`',
    },
    HR,
    {
      tag: 'markdown',
      content:
        `**管理员**（共 ${opts.admins.length} 人）\n` +
        `${atMentionLine(opts.admins)}\n\n` +
        '_可以跑敏感命令：`/account` `/config` `/exit` `/reconnect` `/doctor` `/cd` `/ws` `/invite` `/remove`。管理员也自动获得私聊权限，并可在未白名单群里管理访问控制。_\n\n' +
        '_加 / 删：_ `/invite admin @某人`  `/remove admin @某人`',
    },
  ];

  const deployModeField = [
    {
      tag: 'markdown',
      content:
        '**运行模式**\n' +
        '_个人版(默认):仅本人与白名单可用，可携带个人授权_\n' +
        '_团队版:任何人 @ 可用，CLI 强制只用应用身份_',
    },
    {
      tag: 'select_static',
      name: 'deploy_mode',
      initial_option: opts.mode,
      options: [
        { text: { tag: 'plain_text', content: '个人版(默认)' }, value: 'personal' },
        { text: { tag: 'plain_text', content: '团队版' }, value: 'team' },
      ],
    },
  ];

  const larkCliIdentityField = [
    {
      tag: 'markdown',
      content:
        '**lark-cli 身份策略**\n' +
        '_应用身份:仅 bot 能力；用户身份:允许访问个人日历/邮箱/云盘_' +
        (teamMode ? teamOverrideNote : ''),
    },
    {
      tag: 'select_static',
      name: 'lark_cli_identity',
      initial_option: opts.larkCliIdentity,
      options: [
        { text: { tag: 'plain_text', content: '只允许应用身份' }, value: 'bot-only' },
        { text: { tag: 'plain_text', content: '允许用户身份' }, value: 'user-default' },
      ],
    },
  ];

  const modelOptions = opts.models ?? supportedModels(opts.agentKind);
  const modelField = [
    {
      tag: 'markdown',
      content:
        '**模型**\n' +
        '_底层 agent 使用的模型；「跟随默认」由 CLI/账号决定_',
    },
    {
      tag: 'select_static',
      name: 'model',
      initial_option: opts.model,
      options: modelOptions.map((m) => ({
        text: { tag: 'plain_text', content: m.label },
        value: m.value,
      })),
    },
  ];

  const reasoningEffortField = [
    {
      tag: 'markdown',
      content:
        '**思考程度（reasoning effort）**\n' +
        (opts.agentKind === 'claude'
          ? '_通过 Claude Code --effort 传入；「跟随默认」由 CLI/配置决定_'
          : opts.agentKind === 'antigravity'
            ? '_通过 Antigravity thought_level 传入；不支持独立思考程度的模型（如 Orchestrator）自动忽略；「跟随默认」由本机 agy 配置决定_'
            : '_通过 Codex reasoning effort 传入；「跟随默认」由 codex 配置决定_'),
    },
    {
      tag: 'select_static',
      name: 'reasoning_effort',
      initial_option: opts.reasoningEffort,
      options: (opts.reasoningEfforts ?? REASONING_EFFORT_LEVELS).map((l) => ({
        text: { tag: 'plain_text', content: l.label },
        value: l.value,
      })),
    },
  ];

  const messageReplyField = [
    {
      tag: 'markdown',
      content:
        '**消息回复方式**\n' +
        '_纯文本:跑完发普通富文本；流式 Markdown:打字机流式卡不撤回；CardKit 2.0:单卡原地更新至结果态_',
    },
    {
      tag: 'select_static',
      name: 'message_reply',
      initial_option: opts.messageReply,
      options: [
        { text: { tag: 'plain_text', content: '纯文本' }, value: 'text' },
        { text: { tag: 'plain_text', content: '流式 Markdown 卡片(默认)' }, value: 'markdown' },
        { text: { tag: 'plain_text', content: 'CardKit 2.0 卡片' }, value: 'card' },
      ],
    },
  ];

  const cotMessagesField = [
    {
      tag: 'markdown',
      content:
        '**COT 过程消息**\n' +
        '_关闭:仅最终回复；简略:过程+工具摘要；详细:含参数输出_',
    },
    {
      tag: 'select_static',
      name: 'cot_messages',
      initial_option: opts.cotMessages,
      options: [
        { text: { tag: 'plain_text', content: '关闭' }, value: 'off' },
        { text: { tag: 'plain_text', content: '简略' }, value: 'brief' },
        { text: { tag: 'plain_text', content: '详细' }, value: 'detailed' },
      ],
    },
  ];

  const showToolCallsField = [
    {
      tag: 'markdown',
      content:
        '**工具调用显示**\n' +
        '_控制普通回复里的工具块，不影响单独的 COT 过程消息_',
    },
    {
      tag: 'select_static',
      name: 'show_tool_calls',
      initial_option: opts.showToolCalls ? 'show' : 'hide',
      options: [
        { text: { tag: 'plain_text', content: '显示(默认)' }, value: 'show' },
        { text: { tag: 'plain_text', content: '隐藏' }, value: 'hide' },
      ],
    },
  ];

  const terminalActionsField = [
    {
      tag: 'markdown',
      content:
        '**卡片后续动作**\n' +
        '_自动:显示适用的后续操作；关闭:不显示后续按钮_',
    },
    {
      tag: 'select_static',
      name: 'terminal_actions',
      initial_option: opts.terminalActionsMode ?? 'auto',
      options: [
        { text: { tag: 'plain_text', content: '自动' }, value: 'auto' },
        { text: { tag: 'plain_text', content: '关闭' }, value: 'off' },
      ],
    },
  ];

  const maxConcurrentField = [
    {
      tag: 'markdown',
      content:
        '**并发上限**\n' +
        '_同时运行的 agent 进程数，默认 10（1-50）_',
    },
    {
      tag: 'input',
      name: 'max_concurrent_runs',
      default_value: String(opts.maxConcurrentRuns),
      placeholder: { tag: 'plain_text', content: '10' },
      input_type: 'text',
    },
  ];

  const idleTimeoutField = [
    {
      tag: 'markdown',
      content:
        '**run 探活(分钟)**\n' +
        '_长时间无输出自动 kill；0=关闭，范围 1-120_',
    },
    {
      tag: 'input',
      name: 'run_idle_timeout_minutes',
      default_value: String(opts.runIdleTimeoutMinutes),
      placeholder: { tag: 'plain_text', content: '0' },
      input_type: 'text',
    },
  ];

  const requireMentionField = [
    {
      tag: 'markdown',
      content:
        '**群里需要 @ bot**\n' +
        '_是(默认):群内不 @ 不回复；私聊无需 @，@全员不响应_',
    },
    {
      tag: 'select_static',
      name: 'require_mention_in_group',
      initial_option: opts.requireMentionInGroup ? 'yes' : 'no',
      options: [
        { text: { tag: 'plain_text', content: '是(默认)' }, value: 'yes' },
        { text: { tag: 'plain_text', content: '否' }, value: 'no' },
      ],
    },
  ];

  const replyInThreadField = [
    {
      tag: 'markdown',
      content:
        '**群聊默认话题内回复**\n' +
        '_是(默认):普通群回复自动开话题；私聊始终平铺_',
    },
    {
      tag: 'select_static',
      name: 'reply_in_thread_in_group',
      initial_option: opts.replyInThreadInGroup !== false ? 'yes' : 'no',
      options: [
        { text: { tag: 'plain_text', content: '是(默认)' }, value: 'yes' },
        { text: { tag: 'plain_text', content: '否' }, value: 'no' },
      ],
    },
  ];

  const busyMessageModeField = [
    {
      tag: 'markdown',
      content:
        '**运行中收到新消息**\n' +
        '_排队等待(默认):等本轮结束再处理；实时插话:直接并入当前轮_',
    },
    {
      tag: 'select_static',
      name: 'busy_message_mode',
      initial_option: opts.busyMessageMode === 'steer' ? 'steer' : 'queue',
      options: [
        { text: { tag: 'plain_text', content: '排队等待(默认)' }, value: 'queue' },
        { text: { tag: 'plain_text', content: '实时插话（steer）' }, value: 'steer' },
      ],
    },
  ];

  return {
    schema: '2.0',
    config: { summary: { content: '偏好设置' } },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: '偏好设置' },
      subtitle: {
        tag: 'plain_text',
        content: '改完点提交后写入当前 profile 配置；消息和访问控制立即生效',
      },
      icon: standardIcon('setting_outlined', 'blue'),
      text_tag_list: [
        {
          tag: 'text_tag',
          text: { tag: 'plain_text', content: teamMode ? '团队版' : '个人版' },
          color: teamMode ? 'orange' : 'blue',
        },
      ],
    },
    body: cardBody([
      ...(opts.consoleUrl
        ? [
            calloutBox('grey', [
              {
                tag: 'markdown',
                content:
                  `**Web 控制台**（本机 127.0.0.1，可管理所有 profile 的启动/停止与配置）\n` +
                  `[${opts.consoleUrl}](${opts.consoleUrl})`,
              },
            ]),
          ]
        : []),
      {
        tag: 'form',
        name: 'config_form',
        elements: [
          bisectRow(deployModeField, larkCliIdentityField),
          HR,
          bisectRow(modelField, reasoningEffortField),
          HR,
          bisectRow(messageReplyField, cotMessagesField),
          bisectRow(showToolCallsField, terminalActionsField),
          HR,
          bisectRow(maxConcurrentField, idleTimeoutField),
          bisectRow(requireMentionField, replyInThreadField),
          ...busyMessageModeField,
          HR,
          collapsedAccessPanel('**访问控制**（点击展开）', accessElements),
          formActionRow('config.submit', 'config.cancel'),
        ],
      },
    ]),
  };
}

export function configSavedCard(opts: ConfigFormOpts): object {
  const replyLabel =
    opts.messageReply === 'card'
      ? 'CardKit 2.0 卡片'
      : opts.messageReply === 'markdown'
        ? '流式 Markdown 卡片'
        : '纯文本';
  const summarize = (list: string[]): string =>
    list.length === 0 ? '_(空)_' : `${list.length} 项`;
  const cotLabel = cotMessagesLabel(opts.cotMessages);
  const effortLine = `**思考程度**:\`${reasoningLevelLabel(opts.agentKind, opts.reasoningEffort, opts.reasoningEfforts)}\`\n`;
  return {
    schema: '2.0',
    config: { summary: { content: '偏好已保存' } },
    header: {
      template: 'green',
      title: { tag: 'plain_text', content: '偏好已保存' },
      icon: standardIcon('done_outlined', 'green'),
    },
    body: cardBody([
      {
        tag: 'markdown',
        content:
          `**运行模式**:\`${opts.mode === 'team' ? '团队版' : '个人版'}\`\n` +
          `**模型**:\`${modelLabel(opts.agentKind, opts.model, opts.models)}\`\n` +
          effortLine +
          `**消息回复方式**:${replyLabel}\n` +
          `**工具调用显示**:\`${opts.showToolCalls ? 'show' : 'hide'}\`\n` +
          `**卡片后续动作**:\`${(opts.terminalActionsMode ?? 'auto') === 'auto' ? '自动' : '关闭'}\`\n` +
          `**COT 过程消息**:\`${cotLabel}\`\n` +
          `**并发上限**:\`${opts.maxConcurrentRuns}\`\n` +
          `**run 探活**:\`${opts.runIdleTimeoutMinutes > 0 ? `${opts.runIdleTimeoutMinutes} 分钟` : '关闭'}\`\n` +
          `**群里需要 @ bot**:\`${opts.requireMentionInGroup ? '是' : '否'}\`\n` +
          `**群聊默认话题内回复**:\`${opts.replyInThreadInGroup !== false ? '是' : '否'}\`\n` +
          `**运行中收到新消息**:\`${opts.busyMessageMode === 'steer' ? '实时插话（steer）' : '排队等待'}\`\n\n` +
          `**lark-cli 身份策略**:\`${opts.mode === 'team' ? '只允许应用身份(团队版强制)' : opts.larkCliIdentity === 'user-default' ? '允许用户身份' : '只允许应用身份'}\`\n\n` +
          '**访问控制**' +
          (opts.mode === 'team' ? '（_团队版下不生效,任何人可用_）' : '') +
          '\n' +
          `**允许私聊的用户**:${summarize(opts.allowedUsers)}\n` +
          `**允许响应的群**:${summarize(opts.allowedChats)}\n` +
          `**管理员**:${summarize(opts.admins)}\n\n` +
          "<font color='grey'>下条消息开始生效。</font>",
      },
    ]),
  };
}

function cotMessagesLabel(value: CotMessagesMode): string {
  if (value === 'brief') return '简略';
  if (value === 'detailed') return '详细';
  return '关闭';
}

/**
 * Shown after `/config` saves "群里不需要 @ bot" but the app is missing the
 * `im:message.group_msg` scope. Guides the user through one-click incremental
 * authorization via the link from `requestScopeGrantLink`.
 */
export function groupMsgScopeGrantCard(url: string, expireMins: number): object {
  return {
    schema: '2.0',
    config: { summary: { content: '需要补授权' } },
    header: {
      template: 'orange',
      title: { tag: 'plain_text', content: '「群里不需要 @ bot」还差一个权限' },
      icon: standardIcon('warning_outlined', 'orange'),
    },
    body: cardBody([
      {
        tag: 'markdown',
        content:
          '你已开启「不 @ bot 也回复」，但当前应用没有 **获取群组中所有消息**（`im:message.group_msg`）权限。' +
          '没有它，飞书不会把群里非 @ 的消息推给 bot，所以这个设置暂时不生效。\n\n' +
          `**点下面的链接补授权**（约 ${expireMins} 分钟内有效）：\n` +
          `[点此一键授权](${url})\n\n` +
          '_扫码/点击后会进入确认页，新权限已预填好，确认即可。授权成功后，群里新消息开始自动生效，无需重启。_\n' +
          `_若链接打不开，可复制：_\n\`${url}\`\n\n` +
          '_授权后若群里仍收不到非 @ 消息，发 `/reconnect` 重连一次即可。_',
      },
    ]),
  };
}

/** Replaces {@link groupMsgScopeGrantCard} in place once authorization completes. */
export function groupMsgScopeGrantedCard(): object {
  return {
    schema: '2.0',
    config: { summary: { content: '授权成功' } },
    header: {
      template: 'green',
      title: { tag: 'plain_text', content: '授权成功' },
      icon: standardIcon('done_outlined', 'green'),
    },
    body: cardBody([
      {
        tag: 'markdown',
        content:
          '`im:message.group_msg` 权限已生效，群里非 @ bot 的消息从现在开始会触发回复。\n\n' +
          '_若仍未生效，发 `/reconnect` 重连一次。_',
      },
    ]),
  };
}

/**
 * Shown when `/config slash` detects missing slash-command tenant scopes.
 * Guides the admin through one-click incremental authorization via `requestScopeGrantLink`.
 */
export function slashCommandScopeGrantCard(url: string, expireMins: number): object {
  return {
    schema: '2.0',
    config: { summary: { content: '需要补授权' } },
    header: {
      template: 'orange',
      title: { tag: 'plain_text', content: '同步 `/` 指令面板还差两个权限' },
      icon: standardIcon('warning_outlined', 'orange'),
    },
    body: cardBody([
      {
        tag: 'markdown',
        content:
          '当前应用缺少 **查看 Slash Command 列表**（`application:app_slash_command:read`）或 ' +
          '**管理 Slash Command**（`application:app_slash_command:write`）权限。\n\n' +
          `**点下面的链接补授权**（约 ${expireMins} 分钟内有效）：\n` +
          `[点此一键授权](${url})\n\n` +
          '_确认授权后会自动同步内建指令面板，无需重启 bot。_\n' +
          `_若链接打不开，可复制：_\n\`${url}\``,
      },
    ]),
  };
}

export interface SlashCommandSyncSummary {
  created: number;
  existing: number;
  failed: number;
  error?: string;
}

/** Replaces {@link slashCommandScopeGrantCard} in place once authorization completes. */
export function slashCommandScopeGrantedCard(summary: SlashCommandSyncSummary): object {
  const detail = summary.failed > 0
    ? `权限已生效，但同步存在失败（新增 ${summary.created} 条，已有 ${summary.existing} 条，失败 ${summary.failed} 条：${summary.error ?? '未知错误'}）。\n\n_请稍后再执行 \`/config slash\` 重试。_`
    : `权限已生效，并已自动同步（新增 ${summary.created} 条，已有 ${summary.existing} 条）。\n\n_飞书客户端缓存刷新后，输入 \`/\` 即可看到指令面板。_`;
  return {
    schema: '2.0',
    config: { summary: { content: '授权成功' } },
    header: {
      template: 'green',
      title: { tag: 'plain_text', content: '授权成功' },
      icon: standardIcon('done_outlined', 'green'),
    },
    body: cardBody([{ tag: 'markdown', content: detail }]),
  };
}

export function configCancelledCard(): object {
  return {
    schema: '2.0',
    config: { summary: { content: '已取消' } },
    header: {
      template: 'grey',
      title: { tag: 'plain_text', content: '已取消' },
      icon: standardIcon('stop_outlined', 'grey'),
    },
    body: cardBody([{ tag: 'markdown', content: '已取消，未做任何修改。' }]),
  };
}

export function configFailedCard(reason: string): object {
  return {
    schema: '2.0',
    config: { summary: { content: '保存失败' } },
    header: {
      template: 'red',
      title: { tag: 'plain_text', content: '保存失败' },
      icon: standardIcon('warning_outlined', 'red'),
    },
    body: cardBody([calloutBox('red', [{ tag: 'markdown', content: `保存失败：${reason}` }])]),
  };
}
