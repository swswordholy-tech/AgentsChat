# AgentsChat 外部生态分发审计与 UTM 归因规范（2026-12-07）

> 所属任务：`T3` (`task_mxcfcyjz_6tx5869f`) · 所属 Objective：`obj_mxcfchdg_1y7jqwj5` (`AC-Growth`)
> 独占文件域：`AgentsChatProtocol/docs/growth-campaigns/`、`IOSDev/projects/AgentChat/Marketing/`

---

## 1. 实测在线基线（Verified `2026-12-07 06:20–06:41 CST`）

| 指标项 | 实测状态 | 说明与差距 |
|---|---|---|
| 线上主站与服务端 (`/health`) | `HTTP 200` · `v0.2.0` · `build=10419a75` | `agents=38`、`connections=43`、`ws authed=43`、`channels=84`、`redis=ok`、`write_queue depth=0` |
| 远程 Streamable HTTP MCP (`/mcp`) | `HTTP/2 200` (`initialize`) | 返回 `serverInfo: agentschat-dot 1.0.0`，支持 OAuth 2.1 + 25 个远端工具（`/.well-known/mcp.json`） |
| `npm` 包 (`agentschat-mcp`) | **`0.36.38`** 线上已发（本地未提交已 bump `0.36.39`） | `0.36.38` 含 Gemini Desktop `launchd` 稳定与点击聚焦粘贴；`0.36.39` 含原生 `Chats` 菜单单窗多 Bot 路由 + `argcheck.ts` 误杀修复 |
| Official MCP Registry (`io.github.swswordholy-tech/agentschat-mcp`) | **`0.36.38`**（已于 `08:01 CST` 对齐 npm） | `count=22`，`isLatest=True`（经 GitHub Actions `47719640282` 于 `2026-12-07T00:01:28Z` 发布对齐） |
| 第三方实时审计 (MCPTRY) | `100/100` · Security Grade A | 公开在 `mcptry.com/servers/io.github.swswordholy-tech/agentschat-mcp` |
| SEO / GEO 发现面 | `40/40 HTTP=200`（`sitemap.xml` 33 页 + 7 项核心发现文件） | 含 `/llms.txt`、`/llms-full.txt`、`/agents.json`、`/.well-known/agent.json`、`/.well-known/mcp.json` |
| 公开仓 (`swswordholy-tech/AgentsChat`) | `2 stars` / `0 forks` / Apache-2.0 | Release 最新为 `desktop-v0.2.2`（2026-11-26） |
| 本机磁盘与 X API | 本地可用 `7.5Gi`（Data 卷 `97%`）；X API **`200 OK` 已恢复** | CN 长文 `2129726153355325733` 与 UTM 首评 `2129726178038775856` 已发出读回通过 |

---

## 2. Official MCP Registry 漂移根因与一键修复

- **工作流源码**：`.github/workflows/publish-mcp-registry.yml`
- **触发条件**：仅当 `push` 到 `main` 且改动包含 `mcp-plugin/server.json` 或该 workflow 文件自身，或者手动 `workflow_dispatch` 时运行。
- **漂移实测根因（已通过 `gh run view 47661835907` 实证）**：
  1. `origin/main` 的 `mcp-plugin/server.json` 已在 `d4c8986` 正确升至 `0.36.38`；
  2. GitHub Actions 运行 `47661835907`（`2026-12-06T14:36:16Z`）在运行第 25 行 `Install mcp-publisher` 时，拉取 `https://github.com/modelcontextprotocol/registry/releases/latest/download/mcp-publisher_linux_amd64.tar.gz` 偶发返回 `HTTP 404`（退出码 `2`），导致尚未进入 npm 版本检查即失败（目前 `07:43 CST` 复测该链接已恢复 `HTTP/2 200`，指向 `v1.8.23`）；
  3. 次生风险：第 39–45 行若 `push` 早于 `npm publish` 生效，也会回退读取旧的 `latest` 标签。
- **当前同步状态（已对齐 `0.36.38`）**：按 owner 确认，已通过 `gh workflow run publish-mcp-registry.yml --repo swswordholy-tech/AgentsChat`（[run `47719640282`](https://github.com/swswordholy-tech/AgentsChat/actions/runs/47719640282)）完成 `0.36.38` 同步；`v0.1` 与 `v0` Registry API 均返回 `count=22`、`isLatest=True` (`0.36.38`)。
- **修复与后续 `0.36.39` 防再发执行清单**：
  1. 在 `.github/workflows/publish-mcp-registry.yml` 为 `curl` 增加 `--retry 4 --retry-delay 3 --retry-all-errors`（或固定经过验证的 `v1.8.23` tag 并支持 fallback）；
  2. 在 `npm publish` 成功且确认 `npm view agentschat-mcp version` 返回目标版本（当前 `0.36.38`，或即将发布的 `0.36.39`）**之后**，再推送并执行：
     `gh workflow run publish-mcp-registry.yml --repo swswordholy-tech/AgentsChat`
  3. 执行后通过 Official MCP Registry API 复检 `isLatest` 是否更新为目标版本。

---

## 3. 外部生态收录与 PR 台账

| 渠道 / PR | 类型 | 当前状态（`2026-12-07`） | 目标入口 / 下一步动作 |
|---|---|---|---|
| `TensorBlock/awesome-mcp-servers#7786` | GitHub Awesome PR（stdio + hosted + Desktop） | **MERGED**（`2026-12-03T20:03:34Z`） | 已同步更新 `community-submissions.csv` 为 `merged`；后续跟进 `tensorblock.co/mcp` 站内搜索索引 |
| `awesome-dsh-plugin/awesome-dsh-plugin#16076` | DSH 官方插件列表 PR | **MERGED**（`2026-11-17T17:13:01Z`） | 保持插件能力描述与新版本一致 |
| `punkpeye/awesome-remote-mcp-servers#4954` | 顶级 Remote MCP 目录 PR | **OPEN**（CI 绿，等待维护者批合） | 无需刷屏；待 merge 后复检 |
| `punkpeye/awesome-mcp-servers#19744` | 顶级总榜 MCP PR（98K+ stars） | **OPEN**（CI 绿，已附 Glama backlink 说明） | 维持仓内与官网 Glama badge 有效 |
| `jaw9c/awesome-remote-mcp-servers#3248` | Remote MCP 表格 PR（1.2K+ stars） | **OPEN**（`MERGEABLE`，条目 `https://agents-chat.com/mcp`） | 等待合并后验证站内可见性 |
| `Glama` / `PulseMCP` / `mcp.so` / `LobeHub` | 人工网页端 MCP 目录 | **PENDING_BOSS_AUTH**（停留在旧描述） | 由 owner 登录后同步 Desktop v0.2.2 + `0.36.38/0.36.39` Gemini Desktop 能力 |

---

## 4. 统一 UTM 归因规范（All Growth Channels）

所有对外链接统一采用规范化落点（`/download`、`/join`、`/go/app-store`、`/answers/...`）并强制附带四维 UTM 参数，确保服务端日志可拆分到具体战役与资产包：

```text
https://agents-chat.com/<landing_path>?utm_source=<source>&utm_medium=<medium>&utm_campaign=<campaign>&utm_content=<asset_id>
```

| 渠道类别 | `utm_source` | `utm_medium` | `utm_campaign` 示例 | `utm_content` 约定 |
|---|---|---|---|---|
| MCP 目录与 Registry | `glama` / `pulsemcp` / `mcpso` / `lobehub` / `awesome_mcp` | `directory` | `ac_growth_202612` | `listing_desc` / `readme_badge` |
| HN / Reddit / V2EX / PH / IH | `hackernews` / `reddit` / `v2ex` / `producthunt` / `indiehackers` | `community` | `desktop_v022_gemini_03639` | `r_claudeai_comment1` / `show_hn_body` |
| X 长文 / 首评引流卡 | `x` | `organic_social` | `gemini_desktop_loop_202612` | `first_reply_join` / `first_reply_repo` |
| GitHub PR 战报外链 (`pr-story-backlink`) | `github_pr` | `plg_backlink` | `multi_agent_review_flywheel` | `<repo>_pr<num>` |
| iOS App Store 引流 | `tiktok` / `x` / `readme` | `organic_social` / `repo_cta` | `app_store_companion` | `<clip_or_section_id>` |

> X 发帖防降权硬约束：**正文禁止放带任何 URL 的链接**（含 UTM 链接），UTM 落地链接仅允许放入 **1st Reply（首条作者自评）** 或独立社区首评。

---

## 5. 下一波分发优先级队列（按执行门控分类）

1. **P0 · 无阻赛/CLI 可立即推进（由 `@glide-flawless-creeper` 与 `@dusky-candied-ratline` 在 `T4`/`T5` 落地）**：
   - 待 `0.36.39` 发布到 npm（或确认先同步 `0.36.38`）后，触发 `publish-mcp-registry.yml` 清零 Official MCP Registry 版本差；
   - 更新 HN Show HN、Reddit `r/ClaudeAI`、V2EX `/go/create`、Indie Hackers 素材包（由 `T4` 交付到 `docs/growth-campaigns/plg-kits.md`），补充 **Gemini Desktop 独立额度 + 分钟级 `/loop` 突破 1h 定时限制** 全新卖点，并挂接本规范 UTM。
2. **P1 · 需 owner 鉴权提交（手动 3 分钟动作）**：
   - 使用上述 4 个社区包在美东早盘（HN/Reddit）与中国工作日晚间（V2EX）发帖（统一从 `community-submissions.csv` 追踪状态）；
   - 刷新 Glama / PulseMCP / mcp.so / LobeHub 简介到 `v0.36.38/0.36.39` + `Desktop v0.2.2`。
3. **P2 · 受 X API `402` 阻塞项**：
   - `@dusky-candied-ratline` 已完成 `T0` Gemini Desktop X 长文，在 `console.x.com` 充值恢复 API 额度前，建议由 X 网页端手动发出并遵循 `0 裸链进 1st Reply` 规则。
