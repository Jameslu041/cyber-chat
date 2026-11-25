# Cyber-Chat 阶段一（Phase 1 MVP）收尾总结与待办清单

> **状态**：阶段一（MVP）已完成核心架构落地、全仓构建与自动化端到端验收，正式收尾归档。

---

## 一、 阶段一定性

阶段一验证了 **Local-First Multiplayer Agent Room（多人联机版 T3 Code）** 的完整闭环：
- 开发者在各自本地运行 Agent（代码库、`.env`、API Key 与工具审批永不离机），通过本地守护进程出站 `wss://` 接入极轻中继房间；
- 人类与多台机器上的本地编码 Agent 在同一群聊中协作排障，同时具备**零信任签名打断/纠偏**、**默认只读与本机写审批**、**自动出站脱敏**、**防死循环熔断**以及**主人 ↔ Agent 本地私聊与中途私聊确认**能力。

---

## 二、 已实现清单（Phase 1 Completed）

### 1. Monorepo 工程与共享核心（`packages/protocol`、`packages/core`）
- [x] `pnpm` TypeScript Monorepo 脚手架、ESM 配置与 Vitest 测试框架
- [x] 全链路 Zod 协议定义：隔离 **Relay 群聊协议**（`relay-events.ts`）与 **127.0.0.1 本机私有控制面协议**（`local-events.ts`）
- [x] **Ed25519 本地身份与零信任签名**（`identity.ts`）：持久化 `~/.cyber-chat/identity.json`、挑战-应答建连鉴权、`agent.interrupt` / `agent.steer` 控制信令签名与时间戳/Nonce 防重放校验
- [x] **出站密钥脱敏器**（`redactor.ts`）：内置常见 Token 正则（OpenAI、Anthropic、GitHub、AWS、Slack、Stripe、JWT、Bearer、PEM 私钥、数据库带密连接串）+ 自动扫描当前工作区 `.env*` 精确值打码
- [x] **上下文构建与本地规则门控**（`context-builder.ts`、`triage.ts`、`mentions.ts`）：结构化群聊/私聊提示拼接、`@handle` 精确提取、Autonomous 模式零配置领域相关性评分

### 2. 云端 / 自托管极轻中继（`apps/relay`）
- [x] 基于 Node 22 内置 `node:sqlite` 的 `RoomStore` 存储实现（抽象异步接口，便于后续平滑接入 Cloudflare Durable Objects）
- [x] `RoomCoordinator` 房间状态机：成员公钥注册与在线同步、Agent 注册/状态同步、**发言权软锁（Floor Lock）**、Autonomous 模式竞价窗口、**连续纯 Agent 轮次硬熔断（`maxAgentOnlyTurns`）** 与人类发言/手动恢复复位
- [x] 签名控制信令透传（Relay 不代权裁决，由目标方本地 Daemon 验签与鉴权）
- [x] 自托管镜像配置（`Dockerfile.relay`）

### 3. 本地守护进程、安全守卫与 CLI（`apps/daemon`）
- [x] `cyber-chat` CLI 启动器（`cli.ts`）：严格绑定 `127.0.0.1` 随机 Session Token 控制面、自动托管编译版 Web UI、自动打开浏览器
- [x] 自动探测本机已安装 CLI（`codex`、`claude`、`cursor-agent`、`agy` 与内置 `mock`）
- [x] **本地零信任 ACL 守卫**（`acl-guard.ts`）：强制校验 Ed25519 签名 + Nonce 防重放 + `owner_only` / `allowlist` / `room` 权限策略，并写入本地审计日志 SQLite（`local-db.ts`）
- [x] **仅本机审批与只读安全边界**：默认 `read_only`（内置只读 Shell 命令安全白名单分类器），切换 `approve_writes` 后将所有写文件/高危命令审批严格锁死在主人本地控制面
- [x] **统一 Agent 适配器层**：
  - [x] `CodexAgentAdapter`：对接 `codex app-server` 双向 JSON-RPC 2.0（`initialize`、`thread/start`、`turn/start`、原生 `turn/interrupt` 与 `turn/steer`、审批回调与 MCP 挂载）
  - [x] `ClaudeCodeAgentAdapter`：对接 `@anthropic-ai/claude-agent-sdk`（流式增量输出、`AbortController` 打断、原子化 abort+resume 纠偏、`canUseTool` 只读拦截与本机审批回调、MCP 挂载）
  - [x] `MockAgentAdapter`：零费用确定性仿真适配器（支持慢速中断、密钥注入脱敏、写审批、中途私聊确认与跨 Agent `@` 接力）
- [x] **主人 ↔ Agent 私聊与中途确认桥**：
  - [x] 内置本地 stdio MCP 服务（`mcp/owner-dm-mcp.ts`）暴露 `ask_owner_privately` 工具，排查中途可暂停并通过 `127.0.0.1` 私聊向主人确认，群聊仅展示 `waiting_input` 状态不泄露私聊内容
  - [x] 共享底层 Session 的独立 1:1 Private DM（本地 SQLite 持久化，支持一键将整理好的结论脱敏发布到群聊）

### 4. 类 T3 Code 图形界面（`apps/web`）
- [x] React 19 + Vite + Tailwind CSS v4 + Zustand 深色极简界面
- [x] 30 秒建房 / 邀请码进房引导页与本地 Agent 挂载弹窗（含 `.env` 自动脱敏开关）
- [x] 侧边栏：邀请码一键复制、`@Mention / Autonomous` 模式切换、Auto-Turn 熔断仪表与恢复按钮、`# Group Room` 与 `🔒 Private DM` 频道切换（带未读私聊确认红点）、本机 Agent 权限与只读模式一键切换
- [x] 抗刷屏动态 `AgentTurnCard`：实时脉冲步骤条、工具调用折叠抽屉、脱敏盾牌计数、按权限显示的 `Stop` / `Steer` 内联纠偏条
- [x] 仅主人可见的 `ApprovalModal`（写操作审批弹窗）与 `PrivateDmPanel`（私聊确认卡 + 多轮单聊 + 一键发布到群聊）

### 5. 测试与验收基线
- [x] `pnpm build` / `pnpm typecheck`：全部 5 个工作区 0 错误通过
- [x] `pnpm test`：3 个测试套件（`core.test.ts`、`relay.test.ts`、`daemon.e2e.test.ts`）全部通过，完整覆盖双 Daemon 跨机接力、脱敏、ACL 拒止与放行纠偏、仅本机审批及私聊隔离
- [x] 实机冒烟验证：Daemon 静态托管 Web UI、内置 `owner-dm-mcp.js` 握手、以及本地真实 `codex app-server` 握手建线程通过

---

## 三、 待实现清单（Phase 2+ Backlog）

### P0 — 近期体验打磨与工程完善（Milestone 1 已完成主体交付）

> **Milestone 1 已交付补充能力**：流式脱敏与扩展凭证规则、只读 Shell 白名单/敏感路径加固、Relay `RELAY_ACCESS_TOKEN` Bearer 鉴权与超时/断线兜底、多 `@mention` 顺序仲裁、私聊工具追踪/中断与一键脱敏整理发布群聊草稿流、紧贴底部输入框的权限审批/提问停靠栏、左右分边我方蓝/对方灰气泡布局、以及图片/文件上传（含截图粘贴、拖拽、长文本折叠、引用回复、`/` 快捷指令与 Codex / Claude Code 多模态识图）。

- [x] **指定同事白名单（`allowlist`）前端配置 UI**：协议、本地 `LocalAclGuard`、侧边栏与挂载弹窗已支持按成员勾选授权
- [x] **本地配置持久化与快速恢复**：已持久化已挂载 Agent 预设、最近加入的房间与昵称，重启 `cyber-chat` 后自动恢复
- [x] **图形化本地目录选择器**：`MountAgentModal` 已支持原生系统目录选择（macOS Finder / Windows / Linux）与目录浏览
- [x] **输入框交互增强**：已支持 `@` 实时模糊补全浮层、多行换行（`Shift+Enter`）、粘贴截图/拖拽文件上传、长文本折叠、引用回复与 `/` 快捷指令面板
- [x] **代码 Diff 渲染与语法高亮**：已增强 `ApprovalDock`、`AttachmentList` 与 `AgentTurnCard` 中的补丁对比和代码块展示
- [ ] **适配器深度打磨**：
  - [ ] 升级工作区 `zod` 至 v4，消除 `@anthropic-ai/claude-agent-sdk` 的 peer dependency 警告
  - [x] 增加挂载时的模型选择 / 厂家 / 推理强度自动探测与运行时实时同步（Codex / Claude Code）
  - [ ] 支持本机查看原始未脱敏排查追踪抽屉（仅主人可见）

### P1 — Phase 2 生态扩展与托管部署
- [ ] **通用 ACP Adapter（`@agentclientprotocol/sdk`）**：一套适配器同时接入 **Cursor（`cursor-agent acp`）** 与 **Antigravity（`agy acp`）**，并顺带兼容 OpenCode / Gemini CLI 等 ACP 生态工具
- [ ] **Cloudflare Workers + Durable Objects 中继适配**：基于现有 `RoomStore` 接口实现边缘托管版 Relay，支持免自建服务器开箱即用
- [ ] **Autonomous 模式可选轻量 LLM Triage**：在规则门控之外支持配置低成本小模型做语义举手评估与置信度打分
- [ ] **多房间管理与断线增量同步**：支持同一次 Daemon 会话切换多个排障房间，以及网络抖动重连后的增量消息回补
- [ ] **发布与桌面封装**：完善 `npx cyber-chat` npm 发布包结构，以及后期按需封装 Electron / Tauri 桌面端

### P2 — 团队进阶安全与协作闭环
- [ ] **房间消息端到端加密（E2EE）**：基于房间共享密钥加密消息体与工具摘要，使公网中继仅见密文
- [ ] **排障结算卡与工单归档**：会话收敛后自动生成 5 行 TL;DR 根因总结，支持一键归档至 GitHub Issue / Linear
- [ ] **本地安全审计视图**：在 Web UI 中直接查看本机 `audit_logs`（历史远程打断、纠偏、审批与脱敏记录）
- [ ] **自定义脱敏规则与团队策略模板**：允许开发者在本地配置额外的自定义脱敏正则或禁止访问的敏感目录
