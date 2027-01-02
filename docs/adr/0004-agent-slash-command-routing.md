---
status: accepted
---

# 三端 Agent 斜杠指令路由、共享指令目录与防抖合批策略

`lark-coding-agent-bridge` 将 **Agent 斜杠指令**（含仅限用户显式触发的技能与有效 Agent 自带指令）在 Claude Code、Antigravity CLI 与 Codex 三端统一为「原生展开优先 + 共享**指令目录（command catalog）**校验」架构：三端仅在剥离 `@bot` 提及与附件占位符后的消息开头匹配 `/<name>`（统一判定函数同时服务 **Bridge 内建命令**、**实时插话（steer）**豁免与指令路由）；未命中 Bridge 内建命令与指令目录的斜杠输入（经一次轻量重扫确认仍未命中，且非目录探测故障）统一在 600ms 防抖合批后显式拦截报错（0 Token），并与会破坏 Bridge 状态或纯 TUI 的 Agent 原生指令（如 `/clear`、`/model`、`/effort`、`/color`、`/focus`、`__*`）隔离并给出 Bridge 替代命令引导。三端执行载体分别采用原生机制：Claude 沿用首字符 `/` 直通 + `--append-system-prompt-file`；Antigravity 启用首字符 `/` 直通（保留内联图片块），并将 `sessionCatalog.systemPromptHash` 严格限定为追踪基础提示（`BRIDGE_SYSTEM_PROMPT` + 静态 `bridge_instructions`），斜杠回合仅通过 `_meta.antigravity.systemPrompt.append` 注入最小本轮增量；Codex 通过 `skills/list` 命中已启用技能后，在 `turn/start.input` 中附带结构化 `UserInput::Skill`（`{ type: "skill", name, path }`）并将 `<user_input>.text` 首词 `/<skill>` 改写为 `$<skill>`，同时保留既有 `$<skill>` 透传兼容。

## Considered Options

- **Bridge 侧自建统一 `SKILL.md` 解析与正文展开器**：虽能抹平后端差异，但需重复维护三端技能扫描路径、插件命名空间、`$ARGUMENTS` 替换规则与 CLI 原生指令（`/compact`、`/plan`、`/goal` 等），且破坏原生 CLI 权限/上下文隔离语义。
- **未识别 `/xxx` 三端静默透传给模型**：与 `bridge-system-prompt.ts` 声明冲突，拼写错误或不可用指令会静默消耗模型回合，并导致用户无法区分技能未生效还是模型忽略。
- **Antigravity 沿用合并字符串计算 `systemPromptHash` 或以多 `text` 块携带上下文**：经 `agy 1.6.7` 真机实测，`session/resume` 重传 `_meta.antigravity.systemPrompt.append` 为**永久叠加而非覆盖**，且 `session/prompt` 多个 `text` 块会一并拼入 `$ARGUMENTS`；合并哈希会导致每轮斜杠指令及紧随的普通回合重复叠加 5 KB 基础提示。
- **Antigravity 冷启动拉起 `agy acp session/new` 探测指令目录**：冷启动耗时约 3–4 秒且会在 `conversation_summaries.db` 遗留空会话记录污染 `/resume`；改为本地技能目录轻量扫描（`<cwd>/.agents/skills`、`<cwd>/.gemini/skills`、`~/.gemini/config/skills`、`~/.gemini/antigravity-cli/builtin/skills`、`~/.gemini/config/plugins/**/skills` + 已知内置指令集，< 5 ms）并在每次真实 `AntigravityAcpRun` 收到 `available_commands_update` 时实时校准缓存。
- **在收件阶段（debounce 前）即拦截未知斜杠或对所有 `/` 跳过 `messageIntakes` 串行队列**：会导致「先发图再发 `/skill`」乱序抢跑，并在未知命令拦截时孤立前序纯图消息触发无指令调用。

## Consequences

- **共享指令目录供 `#37` 复用**：指令发现层按 `agentKind + cwd` 维护 SWR 缓存与变更失效（Claude 复用 `claude-catalog` 的 `control_request.initialize` 返回的 `commands`；Codex 调 `skills/list` RPC；Antigravity 走本地快速扫描 + 运行时 `available_commands_update` 校准），同时服务 `#38` 运行时路由与 `#37` 飞书原生 `/` 面板同步。
- **入站串行化与防抖合批语义收口**：仅已注册的 **Bridge 内建命令**可绕过 `messageIntakes` 串行队列与 600ms 防抖并取消 `pending`；所有非内建 `/` 消息保持入站串行、跳过 **实时插话（steer）** 改走排队，在 `flush` 合批后统一路由。同人单指令窗口内无论前后夹带附件还是补字均合并为同一**单轮运行**；同人同窗多条 `/` 指令仅执行首条、其余重新入队顺次执行；群聊跨发送者混批、对端 Bot 消息（`senderType === 'bot'`）与交互卡片不触发 **Agent 斜杠指令**也不做未知斜杠拦截。
- **Antigravity 增量叠加边界可观测**：分离 `baseSystemPromptHash` 后基础提示整个会话仅注入一次，但斜杠回合的最小本轮增量（精简 `bridge_context` 及非空时的 `quoted_messages` / `attachments` / `topic_context`）仍会留存在会话系统历史中，因此必须显式标注「仅作用于本轮 `messageId`」以防跨回合误引用。
- **Codex 禁用技能与旧语法共存**：`skills/list` 中 `enabled: false` 的技能不进入可用**指令目录**，用户显式调用时返回明确禁用提示且不消耗模型回合；既有手打 `$<skill>` 保持透传，`/help` 与 `bridge-system-prompt.ts` 同步统一口径。
- **群聊 `@bot` 清洗兜底**：除依赖 `@larksuite/channel` 的 `stripBotMentions` 外，当 `msg.mentionedBot` 为真且富文本 `post`（如 `md` 元素或非 `open_id` 提及回退）在正文开头残留 `@<botName>` 时，统一解析器须作防御性剥离，确保同条消息内「`@bot /<skill>`」稳定命中。
