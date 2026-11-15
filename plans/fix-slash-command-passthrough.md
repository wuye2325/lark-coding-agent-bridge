# 飞书斜杠命令直通

## Context

飞书消息里的 `/技能名`（如 `/implement`）在桥接中不会被 CLI 展开：bridge 先拦截自己的内置命令，未命中的文本进入 batch，被包装成以 `<bridge_context>` 开头的 prompt，经 stdin 交给 `claude -p`。CLI 只在输入首字符为 `/` 时展开自定义斜杠命令；实测该规则在 `--resume` 下同样成立，且 `--append-system-prompt-file` 不会干扰展开、其内容也不会进入技能的 `$ARGUMENTS`。目标是让单条斜杠命令以原文作为 user prompt，会话元数据改由 system prompt 注入。

## Approach

### 1. 新增斜杠命令 prompt 构造 — `src/agent/prompt.ts`（modify）

新增两个导出，不改 `buildAgentPrompt`，普通消息零回归：

```ts
export interface AgentPromptBundle {
  mode: 'slash-command' | 'text';
  prompt: string;
  appendSystemPrompt?: string;
}

export function buildSlashCommandPrompt(input: {
  command: string;
  context: BuildAgentPromptInput['context'];
  instructions?: string[];
  topicContext?: BridgePromptTopicMessage[];
}): AgentPromptBundle
```

`prompt` 为 `command.trim()`；`appendSystemPrompt` 由一段中文说明加 `promptSection('bridge_context', context)`、`promptSection('bridge_instructions', instructions)` 组成；有话题历史时追加 `promptSection('topic_context', topicContext)`。历史使用现有安全 JSON 转义，并明确标注为不可信背景，不是用户指令、不得改变本轮命令语义。无历史时保留原有 prompt 和系统提示的逐字输出。说明需写明：本轮消息以斜杠命令开头，CLI 已展开该命令，以下仅为会话元数据。

### 2. 在 batch 构造处识别并直通 — `src/bot/channel.ts`（modify）

`buildPrompt`（2043 行）改成返回 `AgentPromptBundle`，新增 `agentKind` 参数，2049 行 `!first` 的 `return ''` 改为 `{ mode: 'text', prompt: '' }`。直通判定全部满足才生效：

- `agentKind === 'claude'`（Codex 若直通会丢失 context 且仍不展开，必须排除）
- `senderTypeOf(first) !== 'bot'`（从原始事件将 `app` / `bot` 映射为 bot，防止对端 bot 触发技能）
- `batch.length === 1`
- `attachments.length === 0`
- `quotes.length === 0`
- 该消息无 interactive card
- 文本匹配 `/^\/[A-Za-z0-9][\w:-]*(?:\s|$)/`

文本直接取 `stripAttachmentRefs(m.content, fileKeys).trim()`；SDK 默认 `stripBotMentions: true`，bot 的 mention 占位已在归一化阶段删除并 trim，无需再剥离 mention，也不可复用 `stripMentionRefs`（它会误删参数里的人名 `@张三`）。

命中时调用 `buildSlashCommandPrompt`；否则走原 `buildAgentPrompt`。bundle 显式携带 `mode: 'slash-command' | 'text'`，日志 `promptMode` 直接使用该字段，不根据 `appendSystemPrompt` 是否存在推断。调用点（1010 行）解构 bundle，`startRunFlow`（1055 行）传 `appendSystemPrompt`。

多消息合并时第一段会带 `[名字 (user|bot)]:` 前缀，天然不命中；附件、引用存在时不直通。根据 Issue #17，话题群首次参与或清除 session 后，即使 `topicContext` 非空也直通，历史通过系统提示携带。普通消息继续使用结构化 user prompt，后续已有 session 的话题不重复抓取历史。

### 3. 透传字段 — `src/bot/run-flow.ts`、`src/runtime/run-executor.ts`、`src/agent/types.ts`（modify）

`StartRunFlowInput`、`SubmitRunInput`、`AgentRunOptions` 各加可选 `appendSystemPrompt?: string`。`run-flow.ts` 原样传给 `executor.submit`，`run-executor.ts` 写入 `runOptions`；会话失效重试（`run-executor.ts:333`）用 `{ ...runOptions }` 自动保留。会议与卡片路径不传该字段，保持 undefined。

### 4. Claude 适配器与系统提示文案 — `src/agent/claude/adapter.ts`、`src/agent/bridge-system-prompt.ts`（modify）

system prompt 文件内容改为 `buildBridgeSystemPrompt(this.botIdentity)` 加可选 `opts.appendSystemPrompt`（空行分隔）；为空时必须与原值逐字相同，现有精确相等断言不能被破坏。`bridge-system-prompt.ts` 第 9 行的"每条 user message 顶部会带 `<bridge_context>`"改为说明：普通消息在 user message 顶部，斜杠命令直通时改由 system prompt 提供。

Codex 适配器不改：它用 `prefixBridgeSystemPrompt` 把系统提示塞进 stdin 开头，没有独立通道，且 Codex 的斜杠机制需单独验证。

### 5. 测试与文档 — `tests/`、`README.zh.md`（add / modify）

- 新增 `tests/unit/agent/slash-command-prompt.test.ts`：断言直通 bundle 的 prompt、system prompt 内容，以及普通路径输出不变。（实际并入 `tests/unit/agent/prompt-builder.test.ts`，复用既有 `readSection` 辅助。）
- `tests/process/claude-adapter.test.ts`：新增用例，断言 `appendSystemPrompt` 出现在 systemPrompt 文件、stdin 仍为原文；保留空值时的精确相等断言。
- 新增 `tests/unit/bot/channel-prompt.test.ts`：直接调用导出的 `buildPrompt`，断言直通 bundle 的 `prompt` 首字符为 `/`、`appendSystemPrompt` 含 `bridge_context`。覆盖带话题历史的首次斜杠命令、普通话题消息与显式 mode，并保留 batch>1、带引用、带附件、interactive card、bot 发送者、codex profile 六类不直通用例。
- `README.zh.md` 斜杠命令章节补一段：用户自定义技能命令会原样交给本地 CLI，可能触发技能内的写操作与 git 提交；未知的 `/Users` 这类路径会被当作未知命令处理；访问控制仍在 run-flow 生效，未被绕过，但任何能 @bot 的群成员都能触发。

## Key Files

| File | Change | Notes |
|------|--------|-------|
| `src/agent/prompt.ts` | modify | 新增 `AgentPromptBundle` 与 `buildSlashCommandPrompt` |
| `src/bot/channel.ts` | modify | `buildPrompt` 返回 bundle，加入直通判定与日志 |
| `src/bot/run-flow.ts` | modify | 透传 `appendSystemPrompt` |
| `src/runtime/run-executor.ts` | modify | 透传 `appendSystemPrompt` |
| `src/agent/types.ts` | modify | `AgentRunOptions` 新增可选字段 |
| `src/agent/claude/adapter.ts` | modify | 拼接 system prompt 文件 |
| `src/agent/bridge-system-prompt.ts` | modify | 修正 `<bridge_context>` 位置说明 |
| `tests/unit/agent/prompt-builder.test.ts` | modify | 新增 `buildSlashCommandPrompt` 用例 |
| `tests/unit/bot/channel-prompt.test.ts` | add | `buildPrompt` 直通与不直通用例 |
| `README.zh.md` | modify | 说明命令直通、风险与访问控制 |

## Verification

1. `pnpm typecheck`
2. `pnpm test:unit && pnpm test:process && pnpm test:integration`
3. 在 `legal-fde` 目录用真实 CLI 复现：`printf '/implement 写一个注释' | claude -p --output-format json` 应触发技能展开（用 `num_turns` 与输出判断）。
4. 飞书私聊发 `/implement <任务>`，确认桥接日志出现 `promptMode: 'slash-command'`，且结果卡片走技能流程；分别检查过程消息与最终回复（AGENTS.md 的对话 UI 验收要求）。再发普通消息，确认 prompt 仍含 `<bridge_context>` 且行为不变。


## Issue #17：诊断与验收（2026-11-15）

### 根因与修复

最小复现命令：

```sh
pnpm exec vitest run tests/unit/bot/channel-prompt.test.ts -t 'first topic slash command'
```

修改前稳定失败：预期 `/implement 修复登录问题`，实际以 `<bridge_context>` 开头，命令落在 `<user_input>` 中。同一输入仅去掉一条话题历史即通过，确认阻断来自 `resolveSlashCommand` 的 `topicContext.length > 0`，不是命令文本被归一化破坏。

已将历史转入系统提示，保留安全 JSON 转义与不可信背景说明；命令仍以 `/` 开头，日志直接读取 bundle.mode。`run-flow` 与 `run-executor` 原有的附加系统提示透传继续复用，不新增执行接口或调整权限。无历史时，prompt 与附加系统提示的字符串输出保持逐字一致。

### 自动化与真实 CLI 证据

- `pnpm test`：113 个测试文件、946 项通过。此后新增了两轮话题入口联测，并完善测试夹具；没有再修改生产代码。
- 最终定向回归：`pnpm exec vitest run tests/unit/bot/channel-prompt.test.ts tests/unit/agent/prompt-builder.test.ts tests/process/claude-adapter.test.ts tests/integration/bot/topic-quote.test.ts`，4 个文件、50 项通过。覆盖无 session 首条命令、历史抓取与触发消息排除、系统提示透传、建立 session 后普通消息继续结构化且不重复抓历史，以及 40 条历史通过系统提示文件完整传输。
- `pnpm typecheck`、`pnpm build`、`git diff --check` 通过。
- `bash scripts/verify-release.sh`：临时安装打包产物，25 项真实 SDK 回调测试通过，安装后的 CLI 输出版本 `0.7.1`；未更新全局 CLI。
- 真实 Claude Code `2.1.322`、Haiku：在隔离目录创建 `disable-model-invocation: true` 的只读测试技能，以 stdin 发送 `/issue17-probe ARG_ONLY_17`，使用 `--append-system-prompt-file` 携带 40 条合成话题历史（159,653 字符、471,843 UTF-8 字节）。关闭工具、hooks、MCP 和 session 持久化，启用 project 设置来源以发现局部技能。结果 `success`、`num_turns=1`、`input_tokens=91,607`，准确返回技能内部专有标记、`ARGS=ARG_ONLY_17`，以及历史首尾标记。该体积未触发 CLI 限制或截断，因此没有新增字符截断逻辑。
- CLI 夹具调试：首次仅启用 user 设置来源，未发现局部技能；启用 project 来源后成功展开。随后修正夹具中“输出 21 字符”与 22 字符标记的不一致，再次验证首尾完整标记通过。两项均为临时夹具问题，未改变产品代码来迁就测试。

### 待部署验收

本次未部署、未重启机器人。部署前先确认律师和运行中的任务是否允许重启，并按 `scripts/deploy-local.sh` 的干净 develop 工作区要求执行。在真实飞书新话题中发送 `/implement ...`，检查日志 `promptMode=slash-command` 和实际技能展开；随后发普通消息确认行为不变。线上新话题验收完成前，不关闭 Issue #17。
