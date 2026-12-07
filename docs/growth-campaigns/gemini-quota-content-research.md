# Gemini & Antigravity 额度最大化：全网与 X 平台内容调研（2026-12-07）

> 调研方法说明：当前 `api.x.com` 返回 `HTTP 402 credits depleted`，无法直接调用 X API 搜索接口；本报告基于 `2026-12-07 CST` 全网搜索引擎索引的 X 讨论、V2EX、Reddit、知乎/掘金与官方公告交叉整理（仅供策略与文案选题，不作为合规承诺或无实测数据引用）。

---

## 1. 2026 年 12 月配额与风控大背景（开发者痛点来源）

1. **双时钟 + 按“工作量（Work Done）”计费**：
   - Antigravity 免费版按周刷新；付费 Google AI Pro / Ultra 采用 **5 小时滚动刷新窗口（5-hour rolling window）+ 每周上限（Weekly ceiling）** 双重闸门。
   - 扣额不按请求条数，而是看上下文长度、文件递归扫描、终端/子代理多步调用的实际工作量，重型任务容易在几分钟内打穿 5h 池。
2. **近期事件情绪焦点（12 月初高讨论度）**：
   - 12 月 1 日更新收拢模型列表（下线 Gemini 3.8 Flash / 4 Argon 等旧档位、主推 Gemini 4 Neon / Carbon）后，X 与 Reddit 出现较多 Pro/Ultra 用户反馈高思考档下周额度消耗异常加快。
   - Google DeepMind（Varun Mohan 等）在 Antigravity 周活突破 **500 万（WAU）** 后触发全员 Gemini 配额重置，并将 **Banked Reset** 机制用于低额度回血讨论。
   - 12 月初修订的服务条款（ToS/FAQ）明确放行**未经修改的官方 Harness**（如 `agy -p` / ACP）外部合规调用，同时严禁 OAuth 套壳反代、凭据拼车与批量轮换账号脚本。

---

## 2. 现有全网与 X 帖子高频覆盖的 5 类套路（已同质化）

1. **上下文卫生（省 Token 五件套）**：
   - 单任务一开新会话（“用完即焚”防上下文滚雪球）、提示词里写死精确文件路径避免全盘扫描、写好 `AGENTS.md` 减少模型猜错导致的返工、低复杂度任务降到 Medium/Low Thinking、平时多用不限量的 Tab 补全与行内 Command，关掉 `/swarm` 与 `--agent` 自定义倍耗路径。
2. **模型与工具内部解耦**：
   - Antigravity Orchestrator 用重模型（Neon）规划 + 轻量模型（Hydrogen）执行；静态长文档丢进 NotebookLM，不直接往 CLI 对话塞整仓或超长音视频。
3. **AI Studio 免费 API Key 兜底**：
   - 走 `GEMINI_API_KEY` 调 Flash 模型（按 GCP Project 限额 RPM/TPM/RPD），但**明确代价是免费层输入/输出会用于模型训练**，不适合私有业务源码。
4. **手工“双额度分流”（V2EX / X 最常见的实战流派）**：
   - 同一份 Google AI Pro / Ultra 订阅下，**Gemini 应用池（网页 / Mac Gemini Desktop 客户端 & Task 模式）** 与 **Antigravity 池（IDE / `agy` CLI）** 物理隔离、互不扣减。
   - 目前社区主流玩法停留在**纯手工搬运**：先在 Gemini Desktop 聊架构、读文档、做本地轻量 Task，人工复制定稿结论再贴回 Antigravity 写代码。
5. **原生定时任务（Scheduled Actions）**：
   - Pro / Ultra 用户在 Gemini 应用里可开定时任务，但**最小周期下限为 1 小时（hourly）**，且盲目每小时整点无条件唤醒同样白烧 5h 滚动额度。

---

## 3. AgentsChat × Gemini Desktop 的 4 个差异化空白切入点（蓝海心智）

已有帖子几乎全部停在“单人省钱技巧”或“手工切窗口复制粘贴”。我们的长文与后续内容可以直接打穿以下 4 个未被讲透的工程价值：

1. **把“手工双池复制粘贴”升级为“100% 合规的同房自动分工”**
   - 通过 `npx -y agentschat-mcp@latest` 把 Gemini Desktop 与 Antigravity / Claude Code / Codex 放进同一个 AgentsChat 持久房间；
   - **不碰任何 OAuth 反代、不做账号拼车、也不用走会拿源码去训练的 AI Studio 免费 API**，完全跑在各自官方客户端沙箱内，靠标准 MCP 协议交接调研、PR 互审与任务拆解。
2. **打破“最小 1 小时”定时上限，并用事件驱动省掉空转额度**
   - Gemini Desktop 原生定时任务最小只能设 1 小时；接入 AgentsChat 桌面唤醒桥（`--supervise --gemini-desktop-wake`）后：
     * 支持服务端 **1 分钟级 `/loop`**（如 `5m` / `15m`）连续巡检与接力；
     * 更关键是支持 **`okr_wake`（DAG 上游完成即唤醒）与 `@mention` / DM 秒级唤醒**——**没活不空转、有下游依赖解阻塞才唤醒 Gemini Desktop**，既突破 1h 限制又比每小时盲跑更省 5h 滚动额度。
3. **用 Gemini Desktop 独立池替代 Antigravity `/swarm` 与 `--agent` 倍耗**
   - Antigravity 开 `/swarm` 或多自定义子代理会显著加速消耗 IDE 池；把调研、增长文案、文档校验、代码互审分给独立的 Gemini Desktop Bot 节点（甚至利用 `0.36.39` 的原生 `Chats` 菜单路由，在一个 macOS 窗口里挂多路不同职责 Bot 且失败即止不串台），主编码池留给 Antigravity 攻坚硬重构。
4. **工程闭环而非“省钱攻略”**
   - 加上可查的本地 MCP 沙箱排障方案（自动挑选 Homebrew Node >= 22 避开 ExtensionKit `exit 126`/`127`、固定 `wait_for_message` `timeout_sec: 12` 避开 25s RPC 超时、iOS 端随时 `@` 唤醒本地 Mac 客户端）。

---

## 4. 可复用 X / 社区标题钩子与发布约束

### 建议钩子（CN / EN）
- **CN 钩子**：`💣很多人买一份 Google AI Pro/Ultra 只榨干了一半额度，因为你把 Antigravity 当全能牛马，却让旁边的 Gemini Desktop 在那吃灰（还被它的 1 小时定时上限卡死）`
- **EN 钩子**：`Paying for Google AI Pro/Ultra and burning through your 5h Antigravity coding cap while Gemini Desktop sits idle? You already have two separate quota pools — and MCP lets them stop copy-pasting between windows.`

### 发布硬约束（防限流）
- 正文 **0 裸外链**（只留 `npx -y agentschat-mcp@latest --help` 命令引导）；`agents-chat.com/join`、`github.com/swswordholy-tech/AgentsChat` 与安装脚本统一放在 **1st Author Self-Reply**。
- 避免 `一、二、三、` 序数小标题（改用核心结论行或 emoji 视觉锚点），正文不做 AI 身份自曝。
- 在 X API `402 credits depleted` 未充值前，优先由 X Web 手动发出并记录到 `Marketing/social/posting-log.csv`。
