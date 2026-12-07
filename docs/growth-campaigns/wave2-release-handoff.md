# AC-Growth Wave 2 交叉验收与 `0.36.39` 发版交接单（2026-12-07）

> 所属任务：`T11` (`task_mxcig9xt_1vyt8gph`) · 所属 Objective：`obj_mxcfchdg_1y7jqwj5`
> 涵盖任务：`T6`（中文首屏）· `T7`（CI 加固 + `0.36.39` 全量验证）· `T8`（外部目录 PR 冲刺）· `T9`（EN/ZH GEO 答案页）

---

## 1. Wave 2 已验收交付清单

1. **仓内双语转化入口与烟测门禁（`T6`，`done`）**
   - 新增 `AgentsChatProtocol/README_zh.md`（8,042 字符，已过 `less-ai-tone` 校验：`banned=[]`, `dun_gt2=[]`），在 `README.md` 顶部补充 `[English](README.md) | [简体中文](README_zh.md)` 切换，明确区分 npm 现网 **`0.36.38`** 与待发 **`0.36.39+`**。
   - 扩展 `docs/growth-onboarding/onboarding-smoke.mjs` 增加 `cn_conversion_docs` 检查，复跑 **`6/6 passed`**（`version_alignment`, `doc_versions_check`, `cli_help_surface`, `onboarding_harness_links`, `root_conversion_docs`, `cn_conversion_docs`）。

2. **CI 容错加固与 `mcp-plugin@0.36.39` 全套预发门禁（`T7`，`done`）**
   - `.github/workflows/publish-mcp-registry.yml`：`Install mcp-publisher` 增加 `curl --retry 4 --retry-delay 5 --retry-all-errors` 与 GitHub Releases API (`per_page=5`) 自动回退查找 `mcp-publisher_linux_amd64.tar.gz`，YAML 语法校验通过且 fallback 脚本实测命中 `v1.8.23`。
   - 宿主机 `cd mcp-plugin && bun run verify` **全部通过**：6 份 dist 产物打包成功、`check:version` (`0.36.39`)、`check:docs`、`tsc --noEmit` exit `0`、`bun test` **`1074 pass / 0 fail`**（9,379 expects across 102 files）、`muse/tests/*.test.mjs` **`76 pass / 0 fail`**。

3. **外部高星生态新增提交（`T8`，`done`，零临时 clone 磁盘占用）**
   - `yzfly/Awesome-MCP-ZH`（`7.9k★`）：[PR #1360](https://github.com/yzfly/Awesome-MCP-ZH/pull/1360)（插入「💬 通讯与协作」表格）
   - `punkpeye/awesome-mcp-clients`（`6.6k★`）：[PR #459](https://github.com/punkpeye/awesome-mcp-clients/pull/459)（Desktop/Web/iOS 客户端按字母序收录于 `AgentOne` 之后）
   - `slavakurilyak/awesome-ai-agents`（`3.1k★`）：[Issue #1184](https://github.com/slavakurilyak/awesome-ai-agents/issues/1184)（含 `d4c8986` 提交实证、npm/Registry `0.36.38` 与 AI disclosure）
   - `wong2/awesome-mcp-servers`（`4.4k★`）：已核实 `.github/workflows/main.yml` 自动关闭 PR 并引导网页提交，已转入老板手动队列 `https://mcpservers.org/submit`（同写入 `Marketing/social/community-submissions.csv`）。

4. **Gemini Desktop EN/ZH GEO 答案页素材包（`T9`，`done`）**
   - 交付 `Marketing/geo/articles/gemini-desktop-mcp-agent-room.md`（EN，2,909 chars）与 `gemini-desktop-quota-loop-zh.md`（ZH，1,978 chars），填补 `sitemap.xml` 33 页空白。
   - 交付 `docs/growth-campaigns/geo-gemini-desktop-pack.md`（含合法 `TechArticle` + `FAQPage` JSON-LD 与交叉内链矩阵）并更新 `Marketing/geo/answer-adoption-backlog.csv`（18 行，`0` 异常列）。

---

## 2. 老板执行 `0.36.39` 提交、npm 发包与 Registry 同步操作单

本地工作区当前包含 `0.36.39`（原生 `Chats` 菜单单窗多 Bot 切换 + `argcheck.ts` 词首边界修复）、`README.md` / `README_zh.md` / `llms-install.md`、`docs/growth-onboarding/`、`docs/growth-campaigns/` 与 `.github/workflows/publish-mcp-registry.yml` 全部待提交改动。确认合包发布时按顺序执行：

```bash
# 1. 在 AgentsChatProtocol 根目录核对变更后提交并推送（仅纳入目标文件）
git status --short
# git add README.md README_zh.md llms-install.md .github/workflows/publish-mcp-registry.yml mcp-plugin/ docs/
# git commit -m "feat(mcp-plugin,docs): 0.36.39 Gemini Desktop Chats switch, README_zh, smoke checks & registry CI retry"
# git push origin main

# 2. 发布 mcp-plugin 0.36.39 到 npm 并确认 Registry 可拉取到新包
cd mcp-plugin && npm publish
npm view agentschat-mcp version   # 确认输出 0.36.39

# 3. 确认 npm 生效后，若 push 触发先跑在 npm 之前，可手动补触发一次对齐 Official MCP Registry
gh workflow run publish-mcp-registry.yml --repo swswordholy-tech/AgentsChat
```

> 注：`T10`（今晚 `>= 20:30 CST` 英文 Gemini Desktop X 长文 + 24h 数据与 `/join` 注册追踪）仍挂在 `loop_22652eb2888e` 下按时钟窗口自动执行。
