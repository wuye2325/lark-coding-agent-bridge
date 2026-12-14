# 群聊回复进话题实现验证

对应需求（用户原话）：默认在话题中回复用户；群根消息被 @ 时基于该消息创建话题并在话题内回复；本来在话题内就直接在该话题回复。工作区规则落在 `/Users/zhigao/zhigao-fde/AGENTS.md` §六「默认话题内回复」，本仓只负责运行时落点。

## 改动

- 新增 `src/bot/reply-send-opts.ts` 的 `replySendOpts`：群聊回复带 `replyInThread: true`，以触发消息为锚点；topic 群留在原话题；DM 平铺；topic 群事件丢失 threadId 时仍平铺（既有行为，避免回复落进新话题）。
- 新增可配置项 `preferences.replyInThreadInGroup`（默认 `true`，`getReplyInThreadInGroup`）：仅控制普通群是否自动以 `reply_in_thread` 开话题，关闭后普通群恢复平铺，话题群已有话题与 DM 不受影响；同步接入 `/config` 设置卡与 Web 控制台（`src/ui/api.ts`、`web/src/views/ConfigView.tsx`），改完即时生效。
- `src/bot/channel.ts` 的 runAgentBatch 发送参数与 `sendForwardFetchFailedHint`、`src/commands/index.ts` 的 `commandReplyOptions` 与 `promptGroupMsgScopeIfMissing` 共用该规则，斜杠命令、设置卡与提示回复一并进话题。
- 修复 `src/card/dispatcher.ts` 中 `makeFakeMsg` 硬编码 `chatType: 'p2p'` 导致卡片按钮命令在群聊/话题群掉出话题的回归；为普通群首轮开话题的卡片按钮（`terminalActionAuth`、`verifyBridgeToken`、`callbackRegistry`）增加仅限 `rawChatMode === 'group'` 的群级 scope 兼容（话题群仍严格隔离）。
- 普通群首轮开话题（尚无 `threadId`）时跳过 CoT 气泡，避免 `message_cot` 掉在群根而结果卡落进话题；`ChatModeCache` 新增 `invalidateIfStale` 5 分钟冷却，避免普通群话题内追问反复击穿缓存。
- 锚点沿用既有约定 `lastMsg.messageId`：600ms 合批时挂在批次最后一条，与该批次 `replyTo` 一致。

## TDD 证据

1. 集成测试先红：普通群根消息回复断言 `{ replyTo, replyInThread: true }`，失败为 `expected { replyTo: 'om_group_root' } to match object { replyTo: 'om_group_root', …(1) }`；补 `replyInThread` 后转绿。
2. 提取 `replySendOpts` 后补 4 条单元测试（普通群、topic 群、topic 群丢 threadId、DM 在 chat mode 回退 group 时平铺），全绿；集成用例 16 条通过。
3. 全量 `pnpm test`：953 通过、2 失败（`secrets-profile`、`preflight`，改动前基线同样失败，属 bridge 环境变量预置的既有问题）；`pnpm typecheck`、`git diff --check` 通过。

## 已覆盖行为

- 普通群平铺消息：回复挂到该消息下，由飞书在该消息处开话题；同一请求的追问留在同一话题。
- topic 群：回复留在原话题，不另开。
- DM：即使 chat-mode 查询失败回退为 `group`，仍平铺（用 `chatType` 挡住）。
- 斜杠命令与设置卡回复：与运行时回复同一落点规则。

## 已知边界（未在本次改动中处理）

- 普通群首轮运行仍用群级 session（scope=`chatId`）；话题建立后追问走话题级 session，靠 `fetchTopicContext` 拉线程上文兜底。同一群多个根消息的首轮与现状平铺群一致，共用一个群级 session。
- topic 群事件回填不到 threadId 时保持平铺；既有测试锁定该降级。
- 非根消息（引用回复等平铺消息）也会在其自身下开话题；需求只点名群根消息，本次按「默认在话题中回复」统一处理。

## 待现场复核

本轮未部署（部署需 `scripts/deploy-local.sh` 重启本机机器人，会中断当前会话），也未发真实飞书消息。部署后需在普通群实测：根消息 @ 机器人后，回复是否落在新话题内、追问是否进入同一话题、群根是否不再出现平铺回复。
