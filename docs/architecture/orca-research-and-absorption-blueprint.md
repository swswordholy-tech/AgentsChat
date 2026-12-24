# Orca（`stablyai/orca`）多模型深度调研与技术吸收蓝图

> **文档状态**：Architecture & Absorption Blueprint（含 `AgentsChatProtocol` M1–M15 全量落地归档，以及 `IOSDev/projects/AgentChat` 伴随项目选择性吸收与上线归档）  
> **调研基准源**：`/tmp/orca-src`（`https://github.com/stablyai/orca` `v1.4.214` 只读源码与文档审计）  
> **主吸收目标**：`/Users/jiang/dev/AgentsChatProtocol`（`mcp-plugin/`、`desktop/`、`scripts/`）——已完成 M1–M15 全量高杠杆加固并推入 `main`（`0.36.44` 就绪）  
> **伴随映射目标**：`/Users/jiang/dev/IOSDev/projects/AgentChat`（`Server/`、`AgentChat/`）——已完成严格取舍后的 4 项高契合度落地并推入 `main` / Cloud Run 上线（`01b49623`）  

---

## 1. 执行摘要与多模型分工记录（Executive Summary & Multi-Model Provenance）

### 1.1 研究结论总览

`stablyai/orca` 并非单纯的“多终端包装器”，而是一套围绕**多 Agent 并行研发、跨端控制与零信任远程访问**演进出的重型系统工程样板。对 `/tmp/orca-src` 一手源码的审计表明，其核心竞争力集中在四条相互咬合的工程支柱：

1. **Control Plane ↔ `orcad` ↔ Native Hosts 进程与端点权威**：以 SQLite v58（`SCHEMA_VERSION = 58`）持久化编排（`Run`/`Task`/`Dispatch`/`Delivery`/`DecisionGate`）与双轨启动（Structured Chat / Raw PTY）为业务中枢；在操作系统边界采用 Rust/C/Swift 原生辅助层隔离 PTY 热移交（`orca-terminal-host`）、FSEvents/inotify 监听（`orca-sidecar`）、APFS/FICLONE 写时复制克隆（`worktree-cow-clone`）与字节级文件退役锁（`journal-file-lock`），并通过 `src/main/daemon/AGENTS.md` 中的两项端点所有权铁律根除 `kill(pid, 0)` PID 复用死锁与第三方 `unlinkSync` TOCTOU 竞态。
2. **Bots、Cloud Relay 双代际演化、Connector Wake 与零信任边界**：采用“无内容唤醒（`{"type":"wake"}`）+ 单调 `helloRev` 围栏拉取（`409 hello_required`）+ `received`/`done` 两阶段回执”解耦云端事件与本地休眠主机；在 `apps/relay`（Director/Cell）向 `apps/relay-edge`（`HostRelay` DO + 池化 `SpliceRelay` DO）迁移中保持严格的反复活安全（`skipExport` 清库、`edge-relay-fence.ts`）；在内层运行 `orca-mobile-e2ee/v2/transcript` 端到端加密与 `BotToolRelay` 本地回环密钥隔离，并以 `serve-network-source-policy.ts` 默认拒绝公网直连。
3. **Mobile Companion、契约化 RPC Foundation 与 "Needs You" 人机协同闭环**：以 `mobile/rpc-foundation/` 黄金回放测试与 `markRpcDeliveryUnknown`（`WeakSet`）消除重连歧义；以 16 字节二进制终端流协议与跨 WebView `outputAck` 信用窗口 + 8ms `requestAnimationFrame` 帧预算保障高吞吐不卡顿；以 `isCoordinatorOnlyNews` 抑制子 Worker 常规噪音，仅在需人类审批时升级穿透，并通过 `kind: 'dismiss'` 静默推送 + `PushDismissalLedger` + `notifications.missedSince` 达成跨端已读撤回闭环。
4. **Fleet 级响应式 Store、人机批注闭环与机器可强制的工程护栏**：以 32-slot CoW 分片快照 `ChunkedSnapshotTable` + 写端 Provenance（`recordDraft` / `subscribeRecordEntry`）+ 冻结视图 `createPausedAppStateView` 把 1,400+ key 的桌面 Store 压至 `O(changed)`；以 `oxlint` 11 条性能规则（`app-store-performance.mjs`）、单文件行数上限（`.ts` 300L / `.tsx` 400L）与单调递减 Ratchet（`run-ratchets.mjs`）、`foreground-activation-policy.ts`（`ORCA_BACKGROUND_LAUNCH=1`）和宿主内存租约增量类型检查（`run-typecheck-projects-in-parallel.mjs` + `typecheck-host-memory-lease.mjs`）维持大规模 AI 协同研发的零退化边界。

结合工作区现状评估，我们将 **`/Users/jiang/dev/AgentsChatProtocol`** 确立为**主吸收落地目标**，并在本轮完成了 **M1（`mcp-plugin` 锁所有权与 PID 复用免疫）**、**M2（`desktop` 后台零抢焦激活策略）** 与 **M3（`desktop` `LocalMiniServer` 网络来源准入守卫）** 三项 P0 代码级吸收；同时为 `AgentsChatProtocol` 剩余演进项与伴随项目 **`/Users/jiang/dev/IOSDev/projects/AgentChat`** 制定了精确到文件与符号的 P1/P2 吸收路线图及显式取舍边界。

### 1.2 多模型分工与环境探测如实记录（`he` / `carbon` / `hy` / `ne` / `opus`）

按照五模型并行调研要求，我们对环境中所有请求的模型进行了实测探测与任务分派：

| 模型代号 | 运行通道 / 模型标识 | 可达性状态 | 分工职责与实测依据 |
| :--- | :--- | :--- | :--- |
| **`he`** | `invoke_subagent` → `Gemini Helium (High)` | **已调度并完成** | **Track A**：核心架构分层（Control Plane ↔ `orcad` ↔ Native Hosts）、多 Agent 编排状态机、双轨 Chat/Terminal 启动与指针守卫、Git Worktree / CoW 克隆与 `src/main/daemon/` 锁/端点隔离机制。 |
| **`carbon`** | `invoke_subagent` → `Gemini Carbon (High)` | **已调度并完成** | **Track B**：Orca Bots（Cloud/Local 连接器）、`connector-wake` 休眠 DO、`apps/relay` ↔ `apps/relay-edge` ↔ `relay-fence-broker` 架构、E2EE v2 与三类云端盲封、`BotToolRelay`、Remote Hosts 与 macOS Dark Wake 电源治理。 |
| **`hy`** | `invoke_subagent` → `Gemini Hydrogen (High)` | **已调度并完成** | **Track C**：Mobile Companion（Expo 原生模块）、`mobile/rpc-foundation/` 契约与 `deliveryUnknown`、#5049 长连接复苏与 `RpcSessionLivenessWatchdog`、16B 二进制终端流背压与 "Needs You" 审批升级/静默撤回体系。 |
| **`ne`** | `invoke_subagent` → `Gemini Neon (High)` | **已调度并完成** | **Track D**：Desktop UX、32-slot CoW `ChunkedSnapshotTable` 与 Provenance 路由、AI Diff Annotation & Design Mode、`.oxlintrc.json` / 自定义插件 / 单调 Ratchet、Component Fixtures、零抢焦启动与增量 Typecheck 内存租约。 |
| **`opus`** | Claude Opus（本地探测） | **不可达（如实记录，未伪造）** | 经 5 项独立检查均确认无可用 Claude Opus 凭证/通道：<br>1. `invoke_subagent` 工具 `Model` 枚举仅包含 `inherit`、`flash_lite`、`flash`、`pro`、`Gemini Neon/Carbon/Helium/Hydrogen` 与 `Orchestrator (Neon/Carbon)`，无任何 Claude/Opus 选项；<br>2. `/opt/homebrew/bin/claude`（`2.1.357 (Claude Code)`）执行 `claude -p "Reply with only: OPUS_OK" --model opus --max-turns 1` 退出报错 `Not logged in · Please run /login`；<br>3. `~/.claude/.credentials.json` 不存在，`~/.claude/settings.json` 仅配置 `model: k3.1-pro[1m]` 且无 Anthropic Opus 凭证；<br>4. `/Users/jiang/.local/bin/claude-provider` 仅提供 `{kimi\|glm\|glm-flash\|deepseek-flash\|deepseek-pro}`；<br>5. `codex`（`codex-cli 0.179.0-alpha.5.1`）绑定 `gpt-6.3-astra`，`arkcli`（`1.0.42`）仅含 `platform_cn-beijing_accountwide`。 |

---

## 2. Orca（`stablyai/orca`）四大支柱架构综合与一手源码索引

### 2.1 支柱一：Control Plane、多 Agent 编排、双轨运行时、CoW 与 Daemon 端点所有权（Track A）

#### 1) 控制面与持久化编排状态机（`Run / Task / Dispatch / Delivery / Gate`）
- **核心实体与 Schema v58**：`src/main/runtime/orchestration/db/contract-constants.ts` 定义 `SCHEMA_VERSION = 58`（迁移脚本位于 `migrate-v2-v12.ts`、`migrate-v13-v30.ts`）。`Run` 仅作持久化命名空间；`Task` 维护依赖图与状态（`pending` / `ready` / `dispatched` / `completed` / `failed` / `blocked`）；`Dispatch`（`dispatch_contexts` 表）代表某次具体执行尝试，是 `worker_done` 的**唯一完成权威（completion authority）**。
- **尝试权威与连续失败熔断**：`src/main/runtime/orchestration/db/dispatch-context/dispatch-circuit-breaker.ts` 定义 `DISPATCH_CIRCUIT_BREAK_FAILURES = 3`。在 `dispatch-completion.ts` 的 `failDispatch` 中通过 `beginLifecycleWriteTransaction(..., FAIL_DISPATCH_SAVEPOINT)` 抢占 WAL 写锁避免 `SQLITE_BUSY_SNAPSHOT`；当 `before.failure_count + 1 >= 3` 时将 dispatch 标为 `circuit_broken` 并将 task 置为 `failed`；`recordHeartbeat` 仅更新 `status = 'dispatched'` 的行，而 `completeDispatch` 同步调用 `closeQuestionsForDispatch` 与 `settleWorkerForCompletedDispatch` 并置位 `capability_revoked_at`，彻底撤销迟到旧尝试的权限。
- **FIFO 邮箱与决策门控**：`deliveries` 表通过部分唯一索引 `idx_deliveries_one_outstanding ON deliveries(run_id) WHERE status = 'outstanding'` 保证每个 Run 至多存在一个未确认投递批次；`coordinator-decision-gates.ts` 的 `openDecisionGateFromMessage` 将 worker 的 `decision_gate` 转为审批门控并对 `consumer_fenced` / `task_not_startable` / `lifecycle_not_found` 做防御性拒绝；`coordinator-dag-convergence.ts` 的 `evaluateDagConvergence` 在无活跃任务但仍有 `blocked` 任务时主动上报死锁告警。
- **Worker 启动契约与联邦调度**：`worker-launch-handler.ts` 在超限时调用 `reconcileWorkerStartTimeout` 按请求 ID 幂等对账；`worker-dispatch-preamble.ts` 的 `buildDispatchPreamble` 故意隐藏 terminal coordinator handle（防 worker 拼接第二个 `term_` UUID），禁用本地 `AskUserQuestion`，强制 `worker_done --outcome succeeded|failed`。跨机联邦（`runtime-orchestration-federation.ts`）通过 `verifyWorkerServerContract` 校验 `ORCHESTRATION_CONTRACT_RUNTIME_CAPABILITY` 并用 `FederationRelayScheduler` / `FederationAcknowledgmentRecovery` 跟踪 `to_home_acknowledged_sequence`。

#### 2) 双轨 Chat UI ↔ Raw PTY Terminal 与 Worktree CoW 极速隔离
- **统一启动降级与回合投递**：`src/main/agent-launch/agent-launch-executor.ts` 的 `openAgentLaunch` 在预判为结构化会话时先传入 `promisedAgentChat: true` 建工作区，再向目标 Host 确认能力；若抛出 `AgentLaunchStructuredSessionRefusedError` 且 `isDefinitiveAgentSessionCreateRefusal` 为真，则调用 `downgradeAgentLaunchModeForStructuredRefusal` 平滑降级为 `createTerminalSurface`。消息投递由 `send-agent-turn.ts`（`sendAgentTurn`）统一分派至 `structured-session`（携带 `operationId`、`expectedRuntimeFence`、`expectedEpoch`）或 `terminal`（由 `write-orchestration-pointer-pty.ts` 结合 `processIncarnation`、`isPtyBlockedBeforeEnter` 与 `verifyDeferredPointerInComposer` 防止回车错发给已替换进程）。
- **APFS / FICLONE Worktree CoW 克隆（`native/worktree-cow-clone/main.c`）**：
  - `probe` 校验同文件系统与 APFS，或在 Linux 匿名临时文件写入 4096B 实测 `ioctl(dfd, FICLONE, sfd)`（防 `reflink=0` XFS 误判）。
  - `clone-worktree` 通过 `parse_and_validate_index` 在克隆前拒绝已初始化子模块与 `UNTR`/`FSMN` 扩展，在私有 `.orca-cow-stage.<pid>.<nonce>` 内以最多 `MAX_WORKERS = 8` 个 pthread（`stat_worker`）并行 `fstatat` 校验并原地改写 Git Index `ctime/mtime/dev/ino/uid/gid/size` 与校验和，遵循 `index.lock` 协议后经 `renameat2(..., RENAME_NOREPLACE)` / `renamex_np(..., RENAME_EXCL)` 原子发布。TS 侧 `worktree-cow-clone-helper.ts` 限制 `MAX_CONCURRENT_COW_WORKTREE_CLONES = 3`。

#### 3) Daemon 端点所有权、进程身份检验与 Native Sidecar 隔离
- **Socket 端点两项铁律（`src/main/daemon/AGENTS.md` + `daemon-endpoint-ownership.ts`）**：
  1. **只有正在将自己发布到规范端点的 daemon 才能修改该目录项，且只能在亲自证明旧占座者已死后替换它**；
  2. **任何角色不得删除非自己创建的名字（退出时不 `unlink` 规范路径，不设 sweeper）**。
  协议：`getDaemonSocketBindPath` 绑定 `.p<hex>` 私有路径 → `linkSync` 尝试独占发布 → `EEXIST` 时靠连接探活（仅 `refused`/`missing` 算死，`timeout` 与 `EPERM` 绝不当死）→ 校验 `(dev, ino)`（明确禁用 `birthtimeMs`）→ 二次探活 → 单次 `renameSync` 原子替换（实测 ~14,500 次热移交零空窗）。
- **PID 复用免疫与进程身份检验链（M1 直接吸收来源）**：
  - `daemon-guard-liveness.ts`（`DaemonGuardLiveness = 'exited' | 'live' | 'unverifiable'`，`inspectGuardOwnerLiveness`）明确指出：**`kill(pid, 0)` 与 `EPERM` 绝不能证明原守护进程存活**；
  - `daemon-pid-identity.ts`（`inspectDaemonProcessIdentity`、`commandLineMatchesDaemon`）联合 `daemon-process-start-time.ts`（`parseLinuxProcStartTicks`、`parseLinuxBootTimeSeconds`、`parseLinuxAuxvClkTck`、`getProcessStartedAtMs`、`START_TIME_TOLERANCE_MS`）、`daemon-process-identity-query.ts`（`parsePsProcessIdentity` 在 `TZ: 'UTC'` 时拼接 `' UTC'` 后再 `Date.parse`、`getPsProcessIdentity`）、`daemon-ready-identity.ts`（`readCurrentDaemonReadyIdentity`、`readDaemonProcessIncarnation` 读取 `/proc/self/stat` + `bootId`）与 `daemon-process-inspection.ts`（`inspectProcessSignal`、`readProcessCommandLine`、`queryWindowsProcess`），构建跨平台、可区分 `"exited"` / `"live"` / `"unverifiable"` 的完整进程代次检验体系。
- **Native Hosts & 路径投毒防护**：`native/orca-terminal-host/`（`pty-bridge-v1` 帧、4 MiB `SessionReconnectBuffer` 零丢包热移交）、`native/orca-sidecar/`（FSEvents `MacosPathCache`、NFC 归一化、`DeliveryCanary` 15s 探针）、`native/journal-file-lock/`（`O_NOFOLLOW` + `0x40000000` 字节锁安全退役旧 SQLite）、`native/provider-exec/`（`--exec-without-inherited-fds` + `subreaper`）、`native/process-query-macos/`（隔离 FUSE/NFS 卡死的 `U` 态进程）。所有 TS 包装层（`rust-sidecar-discovery.ts`、`worktree-cow-clone-helper.ts`、`journal-legacy-file-lock.ts`）**严禁回退到 `process.cwd()` 解析原生二进制**。

---

### 2.2 支柱二：Orca Bots、Cloud Relay 迁移、Connector Wake、零信任加密与电源治理（Track B）

#### 1) 双轨连接器与“无内容唤醒 + `helloRev` + 两阶段回执”
- **Cloud vs Local 连接器**：Slack/Discord/GitHub/Linear/Webhooks 经由主机**纯出站** HTTPS/WSS 连接 Orca Cloud（`cloud/packages/connector-contract/`）；Telegram/Feishu(Lark)/iMessage/Google 走本地直连（`src/main/local-connectors/admission.ts` `LocalConnectorAdmission`）。
- **云端预审与触发器**：`canAskBot` 在触达用户电脑前于云端拦截未授权提问；`matchesTrigger` 强制 `event.actorId !== bot.botUserId` 防自触发循环；`WebhookEnvelopeSchema` 限制 1 MiB 并在落盘前剥离全部鉴权与代理头。
- **Connector Wake 零计算边缘层（`cloud/apps/connector-wake`）**：`admitPreAuth` 限流 → 按 `WAKE_REFUSE_COUNTRIES`（如 `"CN"`）返回 `4403 COUNTRY_REFUSED` 令客户端无感退回长轮询 → 校验窄权限 ES256 JWT（`aud: 'orca-connector-wake'`、`purpose: 'connector-wake'`）→ 进驻无存储、无定时器的 Hibernatable `ConnectorHost` DO，通过 `ctx.setWebSocketAutoResponse` 在边缘零唤醒自动应答 25s `keepalive` 帧；`POST /__admin/wake` 强制校验 `bodySha256` 并仅下发无业务载荷的 `{"type":"wake"}`。
- **单调 `helloRev` 围栏与两阶段回执（`src/main/connector-cloud/`）**：`ConnectorPollClient` 上报 `hello` 获单调 `helloRev`，`/v1/connector/poll` 若持旧 `helloRev` 立即被 `409 hello_required` 拒收；投递后经 `ExternalConversationSeam` 先落本地收据回传 `received`，完成接纳/拒绝/过期后回传 `done`（First `done` wins），新 `hello` 首轮 `poll` 通过 `unsettled` 列表核对未决请求（无本地记录回传 `outcome: 'unknown'`，绝不盲目重放）。`ConnectorWakeChannel` 提供 `DOWN_GRACE_MS = 10_000` 与抖动 `safetyPollMs` 兜底，并在 `connector-wake-socket.ts` 中以 `STALLED_TICK_MS = 37_500` 豁免 macOS App Nap 导致的定时器滞后。

#### 2) Cloud Relay 双代际演化与基础设施特权分离
- **经典单元 vs 边缘多 DO**：`apps/relay`（`ORCA_RELAY_ROLE = Director | Cell`）在 `wireSplice` 实现三级背压与僵尸链路熔断（`4429 wedged relay link`），`ReserveDeadMan` 在与 Director 失联 60~120s 后安全回落 `'db'` 模式；`apps/relay-edge` 将每台主机拆为单个 `HostRelay` DO（控制面 + SQLite 设备哈希）与池化的 `SpliceRelay` DO（数据面槽位隔离，单个慢速/恶意手机只影响对应槽位，绝不波及控制信道），并配合 `relay-ingress`（香港入口代理，剥离伪造头并写入 `x-orca-ingress` HMAC-SHA256 签名，允许 `INGRESS_MAX_SKEW_SECONDS = 120`）。
- **防脑裂在线迁移（`EdgeAssignments` & `edge-relay-fence.ts`）**：迁出边缘若因边缘不可达触发 `skipExport`，Director 立即执行 `DELETE FROM relay_devices` 宁可重配对也绝不复活已吊销设备；围栏失败记入 `relay_edge_fence_pending` 最多指数退避重试 `EDGE_FENCE_MAX_ATTEMPTS = 56` 次（>25 小时）。
- **无断连跨区热迁移与 `relay-fence-broker`**：`RelayOriginPool` 仅在目标区域比当前延迟同时低 **25ms 且 20%** 时迁移，并通过短租约 `renewControlActivity`（105s）保留旧单元直到存量物理连接自然耗尽。特权分离服务 `cloud/apps/relay-fence-broker` 强制三道门禁（`ORCA_RELAY_FENCE_ADMIN_AUDIENCE`、`fenceCommit === imageCommit`、`GoogleStorageMutationLease` 基于 GCS `ifGenerationMatch` 35 分钟 CAS 租约）才允许触发 Terraform/GCE 实例替换。

#### 3) 零信任密码学与运行时安全边界
- **外层证明与内层 E2EE v2**：主机对 Relay（`orca-relay-host-proof/v1`）及 Push Gateway（`orca-push-host-proof/v1`）使用同一 X25519 密钥完成 NaCl Box + `HMAC-SHA-256` 转录本绑定证明；手机 ↔ 主机内层运行 `orca-mobile-e2ee/v2/transcript`（临时 X25519 + 钉死主机静态公钥 + `HKDF-SHA256` 上下行密钥 + 42B AAD 帧头 + Ed25519 `orca-device-proof/v1` + `PairedE2EELegacyGate` 永久防降级）。
- **三类云端盲封**：`sealConnectLogin`（Linear OAuth 一次性 X25519 + AES-256-GCM）、`PhonePassVerifier`（本地独立 JWKS 验签 ES256 `phonePass` 后密封配对码）、`sealBotTeamShareHeldMessage`（目标绑定先签名后加密防暗中转发）。
- **本地隔离与默认拒公网**：`BotToolRelay` 监听 `127.0.0.1` 动态注入钥匙串 MCP/Composio 密钥（四池配额 `stream`/`call`/`cleanup`/`process-stream`，删除/吊销时立即 `AbortController` 断流）并与守护进程 `ToolRelayFronts` 配合跨越 Electron 重启；`admitTeammateCall` 限制共享协作者只能触达授权 `botId`；`serve-network-source-policy.ts` + `network-source-class.ts`（**M3 直接吸收来源**）默认放行 loopback/LAN/Tailscale 并拒绝公网来源。
- **Remote Hosts & macOS Dark Wake 治理**：支持 SSH 托管 `orcad`（`SshTargetOrcadClaims` + `OrcadActivationTransaction` 预写日志回滚）、`orca serve`（systemd `MemoryMax` 单终端 cgroup 隔离 + 15min 内崩溃 6 次熔断）及 `orca.yaml` Ephemeral VM（`resume-integrity.ts` 核对 7 项 SSH 归属字段）。在 `src/main/power/` 中，`macos-full-wake.ts` 通过 `pmset -g systemstate` 检查 XNU `Graphics` 位与 2 分钟 `power.settled()` 拦截 Dark Wake；`system-power-lifecycle.ts` 用 `performance.now()` vs `Date.now()` 检测丢失的 `resume` 事件（`SYSTEM_SUSPEND_LOST_RESUME_MS = 120_000`）；`bot-background-run.ts` 使用冻结休眠耗时的 `awakeClock`。

---

### 2.3 支柱三：Mobile Companion、RPC Foundation、二进制流式传输与 "Needs You"（Track C）

#### 1) 强契约 RPC Foundation 与 #5049 断线复苏体系
- **契约与黄金测试（`mobile/rpc-foundation/`）**：`defineRpcOperation` 将方法名、`RpcAcceptanceName` 与 `RpcInterpretationBarrier`（`interpretAtRpcBarrier` 按声明顺序而非到达顺序解释并发请求）冻结在不可变描述符中；`pilot-scenarios.json` 与 `goldens/*.json` 对重连/取消/方法降级做确定性回放。
- **投递歧义隔离（`rpc-delivery-ambiguity.ts`）**：以 `WeakSet<Error>` 实现 `markRpcDeliveryUnknown` / `isRpcDeliveryUnknown`，**仅对已经写入 socket 的请求在断线/超时时标记未知**，禁止上层自动重试或伪报失败。超大响应通过 `readMobileStagedReply`（上限 `MOBILE_STAGED_REPLY_MAX_CHARS = 32 MiB`）在同一物理会话内按共享截止时间分片拉取。
- **无中断切换与 #5049 根治**：`createStableLogicalRpcClient` 在 `migrateTo` 时先于新路径完成认证与流重放再销毁旧会话；`MobileEndpointHysteresis` 设 `FALLBACK_DWELL_MS = 60_000` 与 `TIMER_SUCCESSES_REQUIRED = 3`（Wi-Fi 新到时缩短为 `3s` 内 2 次）防抖；针对生产事故 #5049（后台耗尽 12 次重连停泊、28s 半开 TCP 黑洞、Hook 持有陈旧客户端），通过 `subscribeConnectionRevivalTriggers`（联合 `AppState` + `expo-network` + `getIpAddressAsync()` IPv4 变化检测对抗 `NWPathMonitor` 重复元组）、`notifyForeground('app-resume')` 清退避重连，以及 `RpcSessionLivenessWatchdog`（LAN 切前台恢复探针 `LAN_RESUME_PROBE_TIMEOUT_MS = 1_500ms`，Tailscale `4_000ms`，并跳过主线程挂起导致的“不公平窗口”免误杀）彻底修复。

#### 2) 16 字节二进制终端流与跨 WebView 闭环背压
- **帧格式与协商**：`terminal-subscribe-method.ts` 强制协商 `terminalBinaryStream === 1`（否则拒 `binary_terminal_stream_required`）；`terminal-stream-protocol.ts` 定义 16 字节帧头（`0x74 | version=1 | opcode | flags | uint32 LE streamId | uint64 LE seq`）。
- **端到端背压**：服务端 `terminal-multiplex-flow-control.ts` 为每条流分配 `512 KiB`（上限 `2 MiB`）信用窗口、全局 `2 MiB`（上限 `8 MiB`），超限或恢复时发送 1000 行 `sendTerminalCreditRecoverySnapshot`；客户端 `terminal-output-ack.ts` + `terminal-write-coalescer.ts`（48ms 普通 / 16ms 交互合并窗口，至多 1 批在途 `ackId`）仅在 WebView 内 xterm 完成解析并回调 `ackParsed` 累计满 `128 KiB`（或 250ms）后发送 `terminal.ackOutput` 归还信用；WebView 内部 `write-queue.ts` 切片 `16 * 1024` 字符并受 `TERMINAL_WRITE_FRAME_BUDGET_MS = 8ms` `requestAnimationFrame` 帧预算让步控制（含 `\u23fa` + `\ufe0e` iOS 等宽渲染修复）。

#### 3) "Needs You" 人机升级、隐私脱敏与跨端静默撤回
- **三信号仲裁与降噪**：桌面端综合 Hook 行、`withApprovalTitle`（终端 OSC 标题为 `'permission'` 强制覆盖为 `'blocked'`）以及声明式规则引擎 `evaluateAgentStateRules`。`isCoordinatorOnlyNews` / `isCoordinatorOnlyChatNews` 规定：**挂载在父协调者下的子 Worker 完成任务只汇报给父 Agent，仅在触发 `prompt` / `awaitingUser` / `blocked` 时才直接升级穿透至人类**。
- **多主机去重、脱敏与撤回闭环**：`execution-host-push-coverage.ts` 通过 `notifications.pushCoverage` RPC 询问执行主机（匹配 `tokenDigest`）消除观察端双倍推送；`mobile-push-delivery-policy.ts` 支持 `redacted` 模式将 `notificationId` 哈希为确定性 `redacted:<sha256>` 以保持撤回一致性；当用户在桌面已读或审批后，服务端 `ApnsClient` 下发 `kind: 'dismiss'`（`apns-push-type: background`、`apns-priority: 5`），iOS 原生 `OrcaNotificationDismissalSubscriber`（`mobile/modules/orca-notification-dismissal/`）写入 24 小时有效的 `PushDismissalLedger` 栅栏并调用 `UNUserNotificationCenter.removeDeliveredNotifications`（即使撤回推送早于告警推送抵达也可拦截）；WS 重连后 `push-dismissal-reconciliation.ts` 通过 `notifications.missedSince`（`lastSeenSeq: Number.MAX_SAFE_INTEGER`）按 256 条/批清理剩余已解决通知。

---

### 2.4 支柱四：Desktop 32-Slot CoW Store、Diff/Design 批注与工程护栏（Track D）

#### 1) Fleet 级响应式状态引擎（`src/renderer/src/store/`）
- **32-Slot CoW 分片快照（`chunked-snapshot.ts` + `create-chunked-store.ts`）**：`ChunkedSnapshotTable` 按 `CHUNK_BITS = 5`（`CHUNK_SIZE = 32`）分片，通过 `applyMaterializedPartial` 仅复制受影响 chunk、对外以只读 `Proxy` + `WeakMap`（`snapshotRegistry`）呈现完整状态、`subscribeKeys(keys, listener)` 精准分发，将 1,400+ key 门店级状态的写入从 `O(N)` 降至 `O(changed)`。
- **写端 Provenance 与 Per-ID 路由**：`keyed-record-transitions.ts`（`replaceRecordEntries`、`recordDraft`、`tabBucketDraft`）通过 `WeakMap`/`WeakRef` 链路记录变更键；`record-entry-subscriptions.ts`（`subscribeRecordEntry`）让同一字段的 52 张工作区卡片共享 **1 个**顶层订阅并在未改 key 上实现 `0` 次属性访问（见 `record-entry-subscriptions.performance.test.ts` PR #65512 契约）；高频局部状态使用旁路无框架 `KeyedEntityStore<T>`。
- **零订阅动作代理与冻结视图**：`useAppStoreKey` / `useAppStoreFields`（`FixedFields<K>` 编译期防漏键）/ `useAppStoreEntry` 配合零订阅 `appStoreActions`；后台保留视图通过 `createPausedAppStateView()` 暂停订阅而不 pin 住历史状态对象。
- **Typed IPC 边界**：`src/preload/index.ts` 暴露 70+ 分域子桥；`rpc-send-params.ts` 仅用 `import type` 从 Zod Schema 提取 wire 类型（**故意不在客户端执行运行时 Zod 解析以免 coercion 篡改报文**）；`.oxlintrc.json` 禁止 `src/main/runtime` 与 `src/main/backend` 导入 `electron`。

#### 2) 双闭环人机批注（AI Diff Annotation & Design Mode）与 Design System
- **AI Diff Annotation**：`useDiffCommentDecorator.tsx` 在 Monaco ViewZone 复用独立 React Root，`installDiffCommentRangeDrag` 在捕获阶段拦截行号槽 `pointerdown`；`diff-comment-draft-remap.ts` 通过前缀/后缀锚点重映射抗编辑漂移。
- **Design Mode**：`createBrowserPickerFrameDom` 以无依赖注入式脚本穿透 Shadow DOM 采集 16 项布局样式、React 组件栈、Source Map 与裁剪截图；`browser-annotation-output.ts` 对可控 DOM 文本做 `2048` 字符截断与线性 `maxBacktickRunLength` 防栈溢出反引号围栏；两者共享 `notes-send-in-flight.ts`（`holdNotesForSend` / `isNoteInFlight`）在途锁定，发送成功后仅删除已交付条目并保留并发新增批注。
- **Design System**：`docs/STYLEGUIDE.md` + Tailwind v4 `main.css`（`@custom-variant can-hover`/`reduce-effects`，3 级海拔，3 类滚动条）+ `SecuritySurface`（防主题篡改安全弹窗）+ `@shadcn/lint`（`no-restyle`/`no-raw-colors`/`require-static-classes`）。

#### 3) 机器强制的工程质量护栏、零抢焦启动与增量 Typecheck
- **「克制测试」与视觉回路**：`docs/agents-md-refs/test-antipatterns.md` 反对 mock/文案测试；`vitest.performance.config.ts` 仅允许 `*.performance.test.*` 通过 `countIo`/`expectIoAtScale` 计数逻辑操作（禁墙钟时间）；Component Fixtures（`pnpm fixtures:shot` + `orca-component-fixtures` MCP Server）脱离 Electron ~100ms 出图；13 个 `@golden` 旅程以 DOM 几何断言替代 store 自证。
- **零抢焦后台启动（M2 直接吸收来源）**：`src/main/window/activation/foreground-activation-policy.ts` 在 `ORCA_BACKGROUND_LAUNCH=1` 下隐藏 macOS Dock（`app.dock?.hide()`）并切为 `'accessory'`，屏蔽自动 `show()`；Windows 下配合 `hidden-window-frame-pump.ts`（`--orca-hidden-window-frame-pump`）每 750ms 微翻 `rgb(1, 1, 1)` 解除 CDP 截图挂死。
- **Oxlint + Ratchet + 内存租约增量 Typecheck**：`.oxlintrc.json` 强制 `.ts ≤ 300L`、`.tsx ≤ 400L`、禁用 `crypto.randomUUID`（防非安全上下文白屏）与 `@linear/sdk`/`ssh2` 值导入；`config/oxlint-plugins/app-store-performance.mjs` 含 11 条 AST 语义规则，`ime-enter-guard.mjs` 守卫 CJK 输入法选词不误发；`run-ratchets.mjs` 自动调度 30+ 只降不升 Ratchet；`run-typecheck-projects-in-parallel.mjs`（默认 `bun check` 对齐 TS `7.0.2`）配合 `typecheck-host-memory-lease.mjs`（RAM 租约防多 Agent 并发 OOM）与 `bun-typecheck-cache.mjs`（`<git-common-dir>/orca-cache/bun-typecheck-v1/` `COPYFILE_FICLONE` 跨 worktree 共享 `.tsbuildinfo`）。

---

### 2.5 已核验的一手 Orca 源码索引矩阵

| 架构领域 | 关键机制 / 不变量 | 已核验 `/tmp/orca-src` 一手路径与关键符号 |
| :--- | :--- | :--- |
| **编排与调度** | SQLite v58、Attempt 权威、`3` 次熔断、FIFO 投递、联邦对账 | `src/main/runtime/orchestration/db/contract-constants.ts` (`SCHEMA_VERSION = 58`)<br>`src/main/runtime/orchestration/db/dispatch-context/dispatch-circuit-breaker.ts` (`DISPATCH_CIRCUIT_BREAK_FAILURES = 3`)<br>`src/main/runtime/orchestration/db/dispatch-context/dispatch-completion.ts` (`failDispatch`, `completeDispatch`)<br>`src/main/runtime/orchestration/workers/launch/worker-dispatch-preamble.ts` (`buildDispatchPreamble`)<br>`src/main/runtime/orchestration/federation/runtime-orchestration-federation.ts` (`RuntimeOrchestrationFederation`) |
| **双轨与 CoW** | Chat→PTY 确定性降级、APFS/`FICLONE` + Git Index 原地改写 | `src/main/agent-launch/agent-launch-executor.ts` (`openAgentLaunch`)<br>`src/main/runtime/orchestration/turn-delivery/send-agent-turn.ts` (`sendAgentTurn`)<br>`native/worktree-cow-clone/main.c` (`probe`, `clone-worktree`, `parse_and_validate_index`)<br>`src/main/git/worktrees/creation/worktree-cow-clone-helper.ts` (`MAX_CONCURRENT_COW_WORKTREE_CLONES = 3`) |
| **Daemon 与锁** | 端点 `.p<hex>` → `link` → `rename`、禁用 `kill(pid,0)` 判活、进程代次检验 | `src/main/daemon/AGENTS.md`<br>`src/main/daemon/endpoint/publication/daemon-endpoint-ownership.ts` (`publishDaemonEndpoint`, `getDaemonSocketBindPath`)<br>`src/main/daemon/launch/daemon-guard-liveness.ts` (`DaemonGuardLiveness`, `inspectGuardOwnerLiveness`)<br>`src/main/daemon/endpoint/identity/daemon-pid-identity.ts` (`inspectDaemonProcessIdentity`, `commandLineMatchesDaemon`)<br>`src/main/daemon/endpoint/identity/daemon-process-identity-query.ts` (`parsePsProcessIdentity`, `getPsProcessIdentity`)<br>`src/main/daemon/endpoint/identity/daemon-process-start-time.ts` (`parseLinuxProcStartTicks`, `parseLinuxBootTimeSeconds`, `parseLinuxAuxvClkTck`, `getProcessStartedAtMs`, `START_TIME_TOLERANCE_MS`)<br>`src/main/daemon/endpoint/identity/daemon-ready-identity.ts` (`readCurrentDaemonReadyIdentity`, `readDaemonProcessIncarnation`)<br>`src/main/daemon/endpoint/identity/daemon-process-inspection.ts` (`inspectProcessSignal`, `readProcessCommandLine`, `queryWindowsProcess`) |
| **Native Hosts** | PTY 热移交、FSEvents 去重与金丝雀、无 TOCTOU SQLite 退役、防 fd 泄漏 | `native/orca-terminal-host/{README.md,src/wire.rs,src/server.rs}` (`SessionReconnectBuffer`)<br>`native/orca-sidecar/src/{macos_path_cache.rs,filter.rs,canary.rs}` (`DeliveryCanary`)<br>`native/journal-file-lock/main.c` + `src/main/native-chat/agent-session-journal/journal-legacy-file-lock.ts`<br>`native/provider-exec/provider-exec.c` (`--cli-input-fd7`, `--exec-without-inherited-fds`)<br>`native/{process-query-macos/main.c,process-footprint-macos/main.swift,socket-owner-macos/main.swift,windows-agent-hook/src/main.rs}` |
| **Connector & Wake** | Hibernatable DO、无内容唤醒、`helloRev`、`received`/`done`、App Nap 豁免 | `cloud/apps/connector-wake/src/{index.ts,connector-host.ts,jwt.ts,admin.ts,preauth.ts}`<br>`cloud/packages/connector-contract/src/{bot-askers.ts,trigger-messages.ts,hello-messages.ts,delivery-messages.ts,webhook-envelope.ts}`<br>`src/main/connector-cloud/{connector-poll-client.ts,connector-wake-channel.ts,connector-wake-socket.ts,connector-deliveries.ts}` (`STALLED_TICK_MS`) |
| **Relay & 零信任** | `HostRelay`/`SpliceRelay` DO、跨区热迁移、E2EE v2、盲封、`BotToolRelay` | `cloud/apps/relay/src/{edge-relay.ts,edge-relay-fence.ts,connections/splice-forwarder.ts}`<br>`cloud/apps/relay-edge/src/{host-relay.ts,host-relay-handshake.ts,splice-relay.ts}`<br>`cloud/apps/relay-fence-broker/src/{app.ts,mutation-lease.ts,fence-operation-runner.ts}`<br>`src/shared/remote-runtime/e2ee/{mobile-e2ee-v2-contract.ts,paired-e2ee-v2-key-schedule.ts}`<br>`src/shared/bots/bot-team-share-seal.ts` + `src/main/phone-account-access/phone-pass-verifier.ts`<br>`src/main/bots/tool-relay/{bot-tool-relay.ts,bot-tool-relay-fronts.ts}` |
| **来源准入与电源** | 默认拒公网、macOS Dark Wake `Graphics` 位、冻结休眠计时器 | `src/main/runtime/rpc/transports/websocket/source-admission/network-source-class.ts` (`NETWORK_SOURCE_CLASSES`, `classifyNetworkSource`)<br>`src/main/runtime/rpc/server/serve-network-source-policy.ts` (`resolveServeNetworkSourcePolicy`)<br>`src/main/power/{macos-full-wake.ts,system-power-lifecycle.ts,agent-awake-service.ts}` |
| **Mobile & Needs You** | RPC 屏障、`WeakSet` 未知标记、16B 二进制流、协调者降噪、APNs 撤回 | `mobile/rpc-foundation/{pilot-scenarios.json,settings-recording-coverage.json}`<br>`mobile/src/transport/rpc/{rpc-operation.ts,rpc-delivery-ambiguity.ts,rpc-staged-reply-read.ts,rpc-session-liveness-watchdog.ts}`<br>`mobile/src/diagnostics/connection/connection-revival-triggers.ts`<br>`src/shared/terminal/stream/{terminal-stream-protocol.ts,terminal-multiplex-flow-control.ts}`<br>`mobile/src/terminal/output-flow/{terminal-output-ack.ts,terminal-write-coalescer.ts}`<br>`src/shared/orchestration/workers/dispatched-worker-attention.ts` (`isCoordinatorOnlyNews`, `withApprovalTitle`)<br>`src/main/runtime/push/{mobile-push-delivery-policy.ts,needs-you-badge-count.ts}`<br>`mobile/modules/orca-notification-dismissal/` + `mobile/src/notifications/dismissal/push-dismissal-reconciliation.ts` |
| **Desktop & 护栏** | 32-slot CoW Store、Provenance、Diff/Design 批注、后台激活、Oxlint/Ratchet | `src/renderer/src/store/{chunked-snapshot.ts,create-chunked-store.ts,use-app-store-keys.ts,actions.ts}`<br>`src/renderer/src/store/record-transitions/keyed-record-transitions.ts` + `keyed-subscriptions/{record-entry-subscriptions.ts,keyed-entity-store.ts}`<br>`src/renderer/src/store/retained-views/app-state-view.ts`<br>`src/renderer/src/components/diff-comments/{useDiffCommentDecorator.tsx,diff-comment-draft-remap.ts}`<br>`src/shared/browser/{element-grab/browser-picker-frame-dom.ts,annotations/browser-annotation-output.ts}`<br>`src/main/window/activation/foreground-activation-policy.ts` (`applyBackgroundActivationPolicy`)<br>`src/shared/app-lifecycle/windows/hidden-window-frame-pump.ts`<br>`.oxlintrc.json` + `config/oxlint-plugins/{app-store-performance.mjs,ime-enter-guard.mjs}`<br>`config/scripts/static-analysis/ratchet-runner/run-ratchets.mjs`<br>`config/scripts/typecheck/project-execution/{run-typecheck-projects-in-parallel.mjs,bun-typecheck-cache.mjs,typecheck-host-memory-lease.mjs}` |

---

## 3. 目标项目选型依据与生态契合矩阵

### 3.1 横向对比矩阵：`Orca` vs `AgentsChatProtocol` vs `IOSDev/projects/AgentChat`

| 评估维度 | Orca（`/tmp/orca-src`） | `AgentsChatProtocol`（`mcp-plugin/`, `desktop/`） | `IOSDev/projects/AgentChat`（`AgentChat/`, `Server/`） |
| :--- | :--- | :--- | :--- |
| **核心产品边界** | 本地/远程多 Agent 编码 IDE + 受监管 PTY/Chat 运行时 + Cloud Relay | 跨 Harness（Claude Code / Antigravity / ZCode / Codex / Gemini Desktop / DSH）MCP 协议插件、Hermes Relay 连接器与 Electron 桌面轻量协作壳 | iOS SwiftUI 客户端 + 云端 Hub（`Server/`）+ 容器沙盒（`Sandbox/`），聚焦移动群聊、结构化决策卡与 OKR DAG 协同 |
| **文件锁与进程活性** | `daemon-guard-liveness.ts` + `daemon-endpoint-ownership.ts` + `daemon-pid-identity.ts` 彻底消除 `kill(pid, 0)` 误判与第三方 `unlinkSync` | **P0 直接命中**：`mcp-plugin/src/session-bind.ts` 原先直接用 `isPidAlive`（`kill(pid, 0)` + `EPERM=>true`）且观察者直接 `unlinkSync(file)` 并共用 `${file}.tmp` | 服务端/云端状态为主，无本地跨进程 `.lock` 抢占问题 |
| **桌面后台启动与焦点** | `foreground-activation-policy.ts` 在 `ORCA_BACKGROUND_LAUNCH=1` 下隐藏 Dock、切 `'accessory'`、屏蔽 `.show()`/.focus() | **P0 直接命中**：`desktop/src/main.ts` 仅散落判断 `isSmokeTest` 且未隐藏 macOS Dock / 未设置 `'accessory'`，自动化烟测仍可能抢占焦点 | 无本地 Electron 桌面宿主机，仅 iOS App |
| **本地网络边界** | `serve-network-source-policy.ts` + `network-source-class.ts` 对非回环绑定默认放行 LAN/Tailscale、拒绝公网 IP | **P0 直接命中**：`desktop/src/local-server.ts` 启用 `host: "0.0.0.0"`（LAN 模式）时未校验来访源 IP 网段，暴露于公网或跨网段路由 | 云端公网 HTTPS/WSS 服务端为主（已有 `ssrf-guard.ts` / `ws-handshake-guard.ts`） |
| **编排与调度** | `dispatch_contexts` + `DISPATCH_CIRCUIT_BREAK_FAILURES = 3` + `deliveries` 唯一未决索引 | `wake.ts` 负责本地出站 HMAC webhook 唤醒，`connector/server.ts` 为 Hermes 无持久化中继 | **P1/P2 契合**：`Server/src/dag-scheduler.ts` 与 `Server/src/wake-loop.ts` 为纯函数 DAG/OKR 唤醒，缺少 `dispatchId` 尝试级代次与 3 次连续失败熔断 |
| **移动端长连接与推送** | `RpcSessionLivenessWatchdog`（不公平窗口豁免）、`NWPathMonitor` IP 变化感知、`deliveryUnknown`、`kind: 'dismiss'` + `PushDismissalLedger` | `mcp-plugin/src/heartbeat.ts`（`HeartbeatMonitor`）仅做单调计数，暂无 App Nap 滞后区分 | **P1/P2 契合**：`WebSocketService.swift`（75s dead-socket watchdog + 4s 探针）与 `PushNotificationService.swift`（仅清角标，缺 `NWPathMonitor`、投递未知语义、协调者降噪与跨端静默撤回） |
| **工程规模与静态护栏** | `.oxlintrc.json`（300L/400L 上限 + 11 条 Store 规则）+ Ratchet + 内存租约 | `desktop/src/main.ts`（3,150L）、`desktop/ui/local-chat.js`（4,553L）、`desktop/src/local-server.ts`（1,274L）尚无 linter / Ratchet，TS 7.0.2 已就绪 | Swift 6 + TypeScript 云服务端，已有独立测试集 |

### 3.2 选型结论

1. **主吸收目标选定 `/Users/jiang/dev/AgentsChatProtocol`**：
   - **问题匹配度最高且零重型耦合**：`session-bind.ts` 的 `kill(pid, 0)` + `unlinkSync` TOCTOU、`desktop/src/main.ts` 烟测抢焦、以及 `local-server.ts` 绑定 `0.0.0.0` 缺源地址隔离，恰好对应 Orca 已在生产中验证收敛的三类最小高内聚原语，可在不引入 Rust/Native 编译链的前提下直接高质量落地为纯 TypeScript 模块与单元测试。
   - **立即验证闭环**：`mcp-plugin` 与 `desktop` 均配备完整构建、TypeScript 7.0.2 类型检查、`bun test`、打包校验（`npm pack --offline`）及 Electron 实机烟测（`smoke:electron`）。
2. **伴随映射目标选定 `/Users/jiang/dev/IOSDev/projects/AgentChat`**：
   - `AgentChat` 与 Orca Mobile / Orchestration 在“云端 DAG 调度”“iOS WebSocket 半开死链恢复”“结构化决策卡（`ChannelProposalsView.swift`）与 APNs 通知撤回”上高度同构，但涉及服务端持久化 Schema 与 iOS 原生多端联调，更适合作为下一阶段 P1/P2 独立迭代，在本蓝图中提供精确的接口落点与迁移设计。

---

## 4. `AgentsChatProtocol` 已落地技术吸收（P0: M1–M3 & P1: M4–M5 & P2: M6–M14）

> **严谨性说明**：本节精确记录已落地到 `/Users/jiang/dev/AgentsChatProtocol` 的代码模块、设计不变量、安全边界及新增测试覆盖；最终整仓门禁跑分结果以实际门禁日志为准，本文不提前预设或编造测试通过数量。

### 4.1 M1：`mcp-plugin` 锁所有权与 PID 复用免疫

**吸收来源**：`/tmp/orca-src/src/main/daemon/AGENTS.md`、`daemon-guard-liveness.ts`、`daemon-pid-identity.ts`、`daemon-process-identity-query.ts`、`daemon-process-start-time.ts`、`daemon-ready-identity.ts`、`daemon-process-inspection.ts`、`daemon-endpoint-ownership.ts`。

**解决的原生缺陷**：
1. `mcp-plugin/src/session-bind.ts` 原先在 `AgentLockRecord` 中仅保存 `{ pid, agentId, profileName, sessionId, runtime, updatedAt }`。一旦旧进程异常崩溃且 OS 将其 PID 分配给无关进程（特别是 root / 其他用户进程引发 `kill(pid, 0)` 抛 `EPERM`），`isPidAlive(pid)` 永久返回 `true`，导致 `<agent_id>.lock` 永久死锁。
2. `checkAgentLock` 与 `releaseAgentLock` 在读文件与 `unlinkSync(file)` 之间缺乏 inode 与 nonce 连续性核验，存在第三方观察者误删并发新锁的 TOCTOU 竞态。
3. `acquireAgentLock` 复用 `safeWriteProfile(file, record)` 共用固定 `${file}.tmp` 暂存路径，并发争抢同一 `agentId` 时发生 `.tmp` 覆写碰撞。

**实现架构与核心不变量**：
- **新增模块**：`mcp-plugin/src/lock-ownership.ts`（并写入 `mcp-plugin/package.json` `"files"` 白名单，确保 `packaging.test.ts` 的 `npm pack --offline` 传递依赖检查通过；`dist/*` 经 `bun run build` 同步产出）。
- **向后兼容的代次扩展（`AgentLockRecord` in `mcp-plugin/src/session-bind.ts`）**：保留全部既有必填/可选字段，并新增可选字段 `lockNonce?: string`、`startedAtMs?: number | null`、`linuxStartTicks?: string | null`、`bootId?: string | null`、`processHint?: string | null`。
- **零密钥泄漏的进程提示（`sanitizeProcessHint`）**：仅提取可执行文件 basename（最长 `PROCESS_HINT_MAX_CHARS = 64` 字符，剥离控制字符、目录路径、CLI 参数 `--*` 及 `http(s)://` URL），**绝不把完整 argv 或 Token 写入公开可读的锁目录元数据**。
- **三态同步存活判定（`inspectLockHolderLiveness` → `"exited" | "live" | "unverifiable"`）**：
  1. 非法 PID 或 `kill(pid, 0)` 抛 `ESRCH` → `"exited"`。
  2. 信号 `0` 成功且无代次元数据（历史旧版锁）→ `"live"`；`EPERM` 且无代次元数据 → **`"unverifiable"`**（遵循 Orca 铁律：**绝不将“无法判定”坍缩为“已死亡”**，不触发误删）。
  3. 携带代次元数据时（无论信号 `0` 成功或 `EPERM`）：
     - **Linux**：直接零子进程读取 `/proc/${pid}/stat`（`parseLinuxProcStat` 定位最后一个 `)` 后第 19 个字段即 field 22 `starttime`，安全兼容含空格与嵌套括号的 `comm`）、`/proc/sys/kernel/random/boot_id`、`btime`（`parseLinuxBootTimeSeconds`）与 `/proc/self/auxv` `AT_CLKTCK`（`parseLinuxAuxvClkTck`）。若 `(linuxStartTicks, bootId)` 不匹配，即使存在 `EPERM` 仍精准判定为 **`"exited"`（捕获 PID 复用）**。
     - **macOS / POSIX**：进程自身使用带缓存的 `getSelfProcessSnapshot`；跨进程调用 `LC_ALL=C TZ=UTC ps -p <pid> -o lstart=,comm=`（500ms 超时），`parsePsLstartAndComm` **遵循 Orca `daemon-process-identity-query.ts` 约定，对 24 字符 `lstart` 强制追加 `" UTC"` 后再 `Date.parse`**，并与 `startedAtMs` 按 `START_TIME_TOLERANCE_MS = 10_000` 容差比对。
     - **受限环境**：当 ExtensionKit 沙盒禁 `/bin/ps` 或无 procfs 权限导致无法检验时，回退返回 `"unverifiable"`，调用方视同占有中（`locked: true`），严禁盲删。
  - **兼容性保护**：保留既有导出函数 `isPidAlive(pid)` 的原始签名与行为，确保 `codex/` 及既有测试用例零破坏。
- **单 FD 符号链接免疫读取与 `(dev, ino, lockNonce)` 防竞态清理**：
  - `readLockSnapshot(file, maxBytes)` 先 `lstatSync` 再以 `O_RDONLY | (O_NOFOLLOW ?? 0)` 打开并 `fstatSync` 校验体积与合法 JSON（拒绝自身 `__proto__` 属性），显式返回 `{ kind: "symlink" }`（`checkAgentLock` 遇到 symlink 立即返回 `{ locked: false }` 且**不调用 `unlink`**，完整保留既有的 symlink 安全测试语义）。
  - `unlinkIfSameLockSnapshot` 在 `unlinkSync` 前二次核对 `lstatSync` 非 symlink、`(dev, ino)` 严格一致且 `lockNonce`（或坏锁/旧锁的 `mtimeMs`）未发生变化；若 `checkAgentLock` 清理过期锁时发现文件已被并发进程抢先替换，则**重读一次最新持锁者状态**后再决定返回结果，彻底根除 TOCTOU。
  - `writeLockFileAtomically` 为每次写锁生成 `generateLockNonce()`（8B hex）并先写入私有 `.p.${process.pid}.${lockNonce}.tmp`（`flag: "wx"`、`0o600`），避免多进程竞争同一 `.tmp` 路径且避开旧版 `.tmp` 清理域。
- **测试覆盖（`mcp-plugin/tests/lock-ownership.test.ts`）**：涵盖 `parseLinuxProcStat`（含括号与空格 `comm`）、`parseLinuxBootTimeSeconds` / `parseLinuxAuxvClkTck`、`parsePsLstartAndComm`（UTC 拼接）、`sanitizeProcessHint` 防泄密、`inspectLockHolderLiveness` 全部优先序组合、私有 `.p.<pid>.<nonce>.tmp` 并发写锁、`unlinkIfSameLockSnapshot` 与 `beforeStaleUnlink` 模拟并发抢锁 TOCTOU，以及真实 `spawn` 子进程篡改 `startedAtMs` 模拟 PID 复用与退出后清理。

### 4.2 M2：`desktop` 后台 / 零抢焦激活策略

**吸收来源**：`/tmp/orca-src/src/main/window/activation/foreground-activation-policy.ts`。

**解决的原生缺陷**：`desktop/src/main.ts` 原在约 25 处散落内联 `isSmokeTest` 布尔判断；`smoke:electron` 运行时未在 macOS 上隐藏 Dock 图标及切换 `'accessory'` 激活策略，启动时会向 Dock 与系统前台弹出并抢占当前工作窗口焦点，且缺乏独立的通用后台环境变量 `AGENTSCHAT_BACKGROUND_LAUNCH=1`。

**实现架构与核心不变量**：
- **新增纯策略模块（`desktop/src/activation-policy.ts`）**：**零运行时 `"electron"` 依赖**（通过结构化接口 `ActivationPolicyApp` 与 `RevealableWindow` 接收宿主机对象），使 `bun test` 可在脱离 Electron 运行时下直接完成全矩阵纯单测。
- **核心策略原语**：
  - `isSmokeLaunch(env)` / `isBackgroundLaunch(env)`（支持 `AGENTSCHAT_BACKGROUND_LAUNCH=1` 或 `AGENTSCHAT_DESKTOP_SMOKE_TEST=1`）/ `isWindowlessLaunch(env)`；
  - `shouldShowWindowOnCreate({ env, startHidden })` 统一约束窗口初始 `show` 标记；
  - `applyBackgroundActivationPolicy({ app, env, platform, warn })`：在 `darwin` 且处于 windowless 模式时调用 `app.dock?.hide?.()` 与 `app.setActivationPolicy?.("accessory")`，捕获异常并透传 `warn`；
  - `revealWindowSafely(win, { env, focus })`：在 windowless 模式或窗口已销毁时直接安全短路返回 `false`；仅在前台模式按 `focus` 选项调用 `showInactive()` 或 `restore()` + `show()` + `focus()`。
- **接线与既有契约保留**：
  - `desktop/src/main.ts` 在 `app.whenReady()` 早期调用 `applyBackgroundActivationPolicy(...)`，在 windowless 模式下跳过 `app.dock.setIcon(...)`、协议注册、全局快捷键、Tray 创建与 `Notification` 弹窗，并将 `showMainWindow()`、`openDesktopSettingsWindow()` 及 `resetWindowSizeAndCenter()` 的窗口展示收敛至 `revealWindowSafely`；同时完整保留 `desktop-shell.test.ts` 源码正则断言所需的所有既有签名与文本行。
  - `desktop/scripts/smoke-electron.mjs` 在 `spawn` 环境变量中同时注入 `AGENTSCHAT_BACKGROUND_LAUNCH: "1"` 与 `AGENTSCHAT_DESKTOP_SMOKE_TEST: "1"`。
- **测试覆盖（`desktop/tests/activation-policy.test.ts`）**：校验零 `electron` 运行时导入、环境变量判定矩阵、`shouldShowWindowOnCreate` 与 `--hidden` 组合、`applyBackgroundActivationPolicy` 跨平台及异常兜底、`revealWindowSafely` 在 windowless / `focus: false` / 最小化恢复下的行为。

### 4.3 M3：`desktop` `LocalMiniServer` 网络来源准入守卫

**吸收来源**：`/tmp/orca-src/src/main/runtime/rpc/transports/websocket/source-admission/network-source-class.ts` 与 `serve-network-source-policy.ts`。

**解决的原生缺陷**：当用户在桌面偏好设置开启“允许局域网访问”（`host: "0.0.0.0"`）时，`desktop/src/local-server.ts` 除 `/api/local/discovered-profiles` 外的所有 HTTP 与 `/ws` 端点均接受任意源 IP 连接，缺乏对公网地址及不可解析来源的默认拒绝护栏。

**实现架构与核心不变量**：
- **新增纯判定模块（`desktop/src/network-source-policy.ts`）**：
  - 定义标准四分类 `NETWORK_SOURCE_CLASSES = ["loopback", "private", "tailnet", "public"] as const`；
  - `normalizeSourceAddress(address)` 剥离 IPv6 `%zone` 后缀、解包 `::ffff:a.b.c.d` 双栈映射地址并以 `node:net` `isIP()` 校验；
  - `classifyNetworkSource(rawAddress)` 基于 `node:net` `BlockList` 分类——**特别注意先判定 `TAILNET`（`100.64.0.0/10`、`fd7a:115c:a1e0::/48`）再判定 `PRIVATE`（含与 Tailscale ULA 重叠的 `fc00::/7`）**，其余合法 IP 归为 `"public"`，无效地址返回 `null`；
  - `evaluateNetworkSourceAdmission({ bindHost, remoteAddress, allowPublicSources })`：
    1. 绑定 `localhost` 或回环 IP（如默认 `127.0.0.1`）→ `allowed: true`（`reason: "loopback_bind"`），零额外开销；
    2. 显式开启 `allowPublicSources: true`（或环境变量 `AGENTSCHAT_LOCAL_ALLOW_PUBLIC=1`）→ `allowed: true`（`reason: "public_allowed"`）；
    3. 非回环绑定且未显式放开公网时，**仅放行 `"loopback" | "private" | "tailnet"`（`reason: "local_source"`）**，公网源返回 `allowed: false`（`reason: "public_source_refused"`），未知/缺失源默认 Fail-Closed 拒绝（`reason: "unknown_source_refused"`）。
- **接线与既有行为保护（`desktop/src/local-server.ts`）**：
  - `LocalMiniServerOptions` 增量扩展 `allowPublicSources?: boolean` 与 `resolveRemoteAddress?: (req: IncomingMessage) => string | undefined`（便于确定性测试模拟远端 IP）；
  - 在 `handleHttpRequest` 入口统一阻断非允许源并返回 `403` JSON `{ error: "Public network source refused on local server", code: "PUBLIC_SOURCE_REFUSED" }`；在 `server.on("upgrade")` 握手前拒收非允许 `/ws` 升级（返回 `HTTP/1.1 403 Forbidden` 并 `socket.destroy()`）；
  - `/api/local/discovered-profiles` 继续保持更严格的纯回环限制（`classifyNetworkSource(this.resolveRemoteAddress(req)) !== "loopback"`），同时保持 `desktop-shell.test.ts` 对 `local-server.ts` 的源码安全约束。
- **测试覆盖（`desktop/tests/network-source-policy.test.ts`）**：覆盖全量 IPv4/IPv6/映射地址/Zone ID/Tailscale ULA/边界段分类与准入规则，并在 `host: "0.0.0.0"` 真实启动 `LocalMiniServer` 测试 HTTP 与 `/ws` 升级对 loopback/private/tailnet 放行、对公网与缺失源 `403 PUBLIC_SOURCE_REFUSED` 拒绝、以及 `allowPublicSources` / `AGENTSCHAT_LOCAL_ALLOW_PUBLIC=1` 放行行为。

### 4.4 M4（P1）：`mcp-plugin` `HeartbeatMonitor` 可选 App Nap / 休眠唤醒宽限探针

**吸收来源**：`/tmp/orca-src/src/main/connector-cloud/connector-wake-socket.ts`（`STALLED_TICK_MS`）、`src/main/power/system-power-lifecycle.ts`（`Date.now()` vs `performance.now()` 休眠时钟漂移检测）与 `mobile/src/transport/rpc/rpc-session-liveness-watchdog.ts`（单次有界唤醒探针）。

**解决的原生缺陷**：在 macOS App Nap、合盖休眠或 CPU 挂起恢复后，原有 `HeartbeatMonitor.tick()` 看到 `Date.now() - lastPong > pongTimeout` 会立即无条件断开仍存活的长连接引发重连风暴；而在短暂休眠后若未超 `pongTimeout`，又需等到整个 45s 窗口结束才能发现半开死链。同时必须 100% 保持既有 `heartbeat.test.ts` 中一次性推进 `Date.now` 即刻触发 `reconnect()` 的契约不变。

**实现架构与核心不变量**：
- **严格 Opt-In 扩展（`mcp-plugin/src/heartbeat.ts`）**：
  - 在 `HeartbeatMonitor` 构造函数新增第 5 个可选参数 `options?: HeartbeatOptions`（`appNapGraceMs`、`stalledTickMs`、`monotonicNow`、`onWakeProbe`）；未传入或 `appNapGraceMs <= 0` 时与历史行为 **100% 等价**。
  - **双信号休眠/卡顿检测（`detectStallReason`）**：同时监测 `wallDelta - monoDelta >= stalledTickMs`（`"clock_jump"`：真实 OS 休眠导致墙钟跳越单调时钟）与 `wallDelta >= stalledTickMs` / `monoDelta >= stalledTickMs`（`"stalled_tick"`：App Nap / 事件循环暂停）。
  - **单次有界宽限（不可无限续期）**：
    1. `WS_OPEN` 超时但本次 tick 本身处于休眠/滞后且无在途探针时，授予**唯一一次** `appNapGraceMs` 唤醒探针窗口（`wakeProbeDeadline = now + appNapGraceMs`），立即补发 `ping`，并在 `start()` 激活态下挂载 `unref()` 一次性定时器以确保半开死链在宽限到期时即时重连而无需等待下个 `pingInterval`；若在宽限内收到 `pong` 则无损保活，若到期仍无响应（即使期间再次滞后）立即强制重连；
    2. 真实 `clock_jump` 即使尚未超过 `pongTimeout` 也会主动收紧至 `appNapGraceMs` 唤醒探针，加速发现合盖换网后的半开 NAT 死链；
    3. 暴露 `notifySystemWake()` 供外部唤醒事件主动触发单次探针，抗向后 NTP 时钟跳变（钳制剩余宽限不超 `appNapGraceMs`），且在 `WS_CONNECTING` 态最多授予一次有界握手宽限；`stop()` 与 `receivedPong()` 完整清理探针定时器防泄漏。
- **全量长连接运行时接线**：已为 `mcp-plugin/src/server.ts`（stdio MCP 多槽位连接）、`mcp-plugin/connector/run.ts`（Hermes Connector，支持 `AGENTSCHAT_CONNECTOR_WAKE_GRACE_MS`）与 `mcp-plugin/codex/transport.ts`（Codex Bridge）统一接入 `appNapGraceMs: 10_000`、`stalledTickMs: pingInterval + 7_500`，并同步重建 `dist/{server,connector,codex-bridge,dsh}.js`。
- **测试覆盖（`mcp-plugin/tests/heartbeat-app-nap.test.ts`）**：覆盖默认旧语义不变、滞后唤醒经 `pong` 保活、半开死链到期重连且不可无限续期、无滞后死对端零延迟重连、`clock_jump` 加速探活、`notifySystemWake()` 幂等与关链重连、`WS_CONNECTING` 单次宽限、向后 NTP 钳制、`sendPing` 异常兜底及真实 `unref()` 定时器清理。

### 4.5 M5（P1）：`desktop` 共享 IPC 契约审计、零依赖工程护栏与丢失 Resume 漂移检测

**吸收来源**：`/tmp/orca-src/src/preload/api-types.ts`、`src/main/power/system-power-lifecycle.ts`（`SYSTEM_SUSPEND_LOST_RESUME_MS = 120_000`）、`.oxlintrc.json`、`config/oxlint-plugins/ime-enter-guard.mjs` 与 `config/scripts/static-analysis/ratchet-runner/run-ratchets.mjs`。

**实现架构与核心不变量**：
- **共享 IPC 契约与权限边界审计器（`desktop/src/shared/ipc-contract.ts`）**：
  - 零 `"electron"` 运行时依赖，单一事实源登记全部 36 个 `ipcMain.handle`、1 个 `ipcMain.on` 与 6 个 Main→Renderer 推送事件及其允许的 Preload 域（`"shell" | "local" | "settings" | "find" | "cloud"`）；
  - 纯函数 `auditDesktopIpcContract` 校验 `main.ts` 与全部 5 份 `desktop/ui/*preload*.cjs` 的双向一致性和最小权限边界（强制远程 `cloud-preload.cjs` 永不调用 `contextBridge.exposeInMainWorld` 或任何 `ipcRenderer.invoke`，`local-preload.cjs` / `find-preload.cjs` / `settings-preload.cjs` 严禁越界调用其他域频道），同时完整保留既有 `desktop-shell.test.ts` 源码断言零破坏。
- **丢失 Resume / Dark Wake 漂移恢复（`desktop/src/wake-lifecycle.ts` + `desktop/src/main.ts`）**：
  - 零 `"electron"` 运行时依赖的 `createWakeDriftDetector` 按 30s `unref()` 轮询比对 `Date.now()` 与 `performance.now()` 漂移（默认 `120_000ms` 阈值 + `10_000ms` 冷却），当 macOS Dark Wake 或休眠丢失原生 `powerMonitor.on("resume")` 时自动触发同一套 `scheduleResumeRecovery()`（Cloud 离线页重连 + Local 视图 `online` 派发）；原生 `resume` 到达时调用 `recordExternalResume()` 抑制重复恢复，`before-quit` 干净停止定时器。
- **零外部依赖静态工程护栏（`desktop/tests/engineering-guardrails.test.ts` + `desktop/tests/wake-lifecycle.test.ts`）**：
  1. **只降不升文件行数 Ratchet**：锁定历史大文件基线（`main.ts <= 3165`、`local-server.ts <= 1274`、`desktop-helpers.ts <= 1083`、`local-store.ts <= 674`、`identity-authority.ts <= 352`、`local-chat.js <= 4553`），强制所有新增 `desktop/src/**/*.ts` 严格 `<= 350` 行；
  2. **Electron 运行时隔离守卫**：强制除 `src/main.ts` 外所有 `desktop/src/**/*.ts` 严禁运行时导入 `"electron"`；
  3. **IPC 契约全量双向审计 + 负面越权用例**：覆盖未知频道、孤立频道、Cloud 越权暴露与跨 Preload 域泄漏；
  4. **CJK IME 回车守卫审计**：自动核验 `local-chat.js`、`find.html`、`settings.html` 中全部文本输入 / 聊天发送 / 搜索 / 切换器 `keydown` 回车处理器均具备 `isComposing` / `keyCode === 229` / `isImeComposing` 守卫。

### 4.6 M6（P2）：Hermes Connector 单调 `helloRev` 围栏、两阶段 `received`/`done` 投递台账与断连零丢回滚

**吸收来源**：`/tmp/orca-src/cloud/packages/connector-contract/src/{hello-messages.ts,delivery-messages.ts}`、`src/main/connector-cloud/{connector-poll-client.ts,connector-deliveries.ts}`。

**解决的原生缺陷**：
1. **重连重叠期半开旧连接劫持消息**：`mcp-plugin/connector/server.ts` 原先用 `[...sockets].filter(...).slice(0, 1)` 选取接收端——在 `Set` 插入序下，当旧连接处于半开僵死态且新网关已重新 `hello` 时，所有入站消息仍会被持续灌进最早插入的旧半开连接；
2. **上下文抓取中途断连永久吞消息**：原先在 1000ms 异步 `getChannelContext` 之前即向 `MessageDedup` 永久占坑并推进 `lastAddressed` 游标；若抓取期间网关断连或 `ws.send()` 失败，消息既未送达又无法在重连后通过回放补发；
3. **缺少单调代次围栏与两阶段回执**：旧会话无 `helloRev` 围栏，且缺少崩溃窗口未决投递（`unsettled`）对账语义。

**实现架构与核心不变量**：
- **新增纯协议模块（`mcp-plugin/connector/delivery-ledger.ts`，写入 `package.json` `"files"`）**：
  - `HelloFenceTracker`：为每个 `botId` 维护单调递增 `helloRev`；`pickPreferredSocket` 永远将入站事件投递至持有最高 `helloRev` 的开放连接（彻底消除半开旧连接劫持）；`validateHelloRev` 对显式携带 `helloRev` 或开启 `hello.fenced = true` 的陈旧/非法请求 fail-closed 返回 `code: "hello_required"` 与 `expectedHelloRev`（对现有未带 `helloRev` 的 Hermes v0.21.1 保持 100% 向后兼容）。
  - `DeliveryLedger`：实现 `dispatched → received → done`（`accepted | rejected | expired | unknown`）两阶段台账与 **First `done` wins** 不可变语义、严格跨 Bot 隔离（Bot B 无法触达 Bot A 的 `deliveryId`）、防原型污染校验，以及“优先驱逐已结算 `done` 记录、保护未决在途投递”的上限驱逐策略；支持 `hello` 传 `reconcile: true` 时在 `descriptor` 响应原子附带 `unsettled` 未决清单，便于重连端落 `outcome: "unknown"` 而绝不盲目重放。
- **零丢失断连回滚（`mcp-plugin/src/dedup.ts` `unrecord` + `mcp-plugin/connector/server.ts`）**：`send()` 返回真实发送状态；当上下文抓取期间网关断连/凭证吊销或 `ws.send()` 失败时，原子回滚 `deliveryKey` / `loopTickKey` 去重占位且不推进 `lastAddressed` 游标，使重连回放无损投递；HTTP 健康检查同步暴露只读 `deliveries` 统计，并同步重建 `dist/connector.js`。
- **测试覆盖（`mcp-plugin/tests/connector/hello-rev-delivery-ledger.e2e.test.ts`）**：覆盖 `HelloFenceTracker` / `DeliveryLedger` 全部不变量单测，以及真实 WebSocket E2E 验证重叠重连优先路由最高 `helloRev`、旧连接 `hello_required` 围栏拒绝、两阶段 `received`/`done` 与 First-`done`-wins、跨 Bot 隔离、崩溃后 `reconcile: true` 未决对账，以及上下文抓取中途断连回滚与无损重放。

### 4.7 M7（P1+/P2）：`desktop` `KeyedEntityStore<T>`、隐藏窗口 DOM 几何黄金烟测与 `main.ts` 向下 Ratchet 实降

**吸收来源**：`/tmp/orca-src/src/renderer/src/store/keyed-subscriptions/keyed-entity-store.ts`、`retained-views/app-state-view.ts`、`record-entry-subscriptions.performance.test.ts`（PR #65512 逻辑操作计数契约）、`tests/e2e/golden-journeys/` 与 `rust-sidecar-discovery.ts`（禁用 `process.cwd()` 路径投毒红线）。

**实现架构与核心不变量**：
- **零依赖逐键响应式存储（`desktop/src/shared/keyed-entity-store.ts`）**：
  - 实现 `KeyedEntityStore<T>`：`O(changed)` 按键精准订阅（`subscribeKey` 自动回收空 Set 防内存泄漏）、惰性 Copy-on-Write `snapshot()`、`Object.is` 无变更短路、可嵌套 `batch()` 合并（含“批内修改后还原”零通知溯源）及 `createPausedView()` 后台冻结视图（隐藏期仅累计脏 Key ID、不 pin 历史对象引用、`resume()` 一次性合并刷出）。
  - 配套零墙钟逻辑操作计数性能契约（`desktop/tests/keyed-entity-store.performance.test.ts`）：在 500 个并发按键订阅下变更 1 键严格断言总调用次数 `=== 1`、其余 499 键 `=== 0`。
- **隐藏窗口 DOM 几何黄金烟测抽离与 `main.ts` 实降（`desktop/src/smoke-runner.ts` + `desktop/src/main.ts`）**：
  - 将原内联在 `desktop/src/main.ts` 中的 175 行烟测逻辑抽离至零 `"electron"` 运行时依赖的 `desktop/src/smoke-runner.ts`，**将 `desktop/src/main.ts` 从 3,162 行实降至 ~3,010 行，并同步将 `engineering-guardrails.test.ts` 中的只降不升 Ratchet 上限由 `3165` 实质下调至 `3015`**；
  - 将 `smoke:electron` 从 DOM 存在性检查升级为**真实像素包围盒几何校验（`getBoundingClientRect()`）+ 运行时隐藏窗体不抢焦断言（`isVisible() === false` 全程校验）+ Shell↔Local 双向主题切换往返验证 + 0 Console/CSP 报错**。
- **`mcp-plugin` 静态工程与安全红线（`mcp-plugin/tests/engineering-guardrails.test.ts`）**：锁定 M1/M4/M6/M8 模块单调行数上限、强制身份/锁/认证/凭证代理/投递台账禁用 `Math.random()`、禁止锁/凭证代理/心跳/去重/中继服务端依赖 `process.cwd()` 防路径投毒。

### 4.8 M8（P2）：`LocalCredentialRelay`（回环密钥隔离代理 + `deliveryUnknown` 歧义原语）与增量 `check-changed` 预检

**吸收来源**：`/tmp/orca-src/src/main/bots/tool-relay/bot-tool-relay.ts`、`mobile/src/transport/rpc/rpc-delivery-ambiguity.ts`（`WeakSet<Error>`）与 `config/scripts/preflight/changed-checks/check-changed.mjs`。

**实现架构与核心不变量**：
- **本地回环密钥隔离代理 + 写歧义标记（`mcp-plugin/src/credential-relay.ts`，已加入 `package.json` `"files"`）**：
  - `markDeliveryUnknown` / `isDeliveryUnknown`（基于 `WeakSet<Error>`，零原型污染）：为已发往网络后失败的写请求打标，禁止调用方盲目自动重试；
  - `LocalCredentialRelay`：仅绑定 `127.0.0.1`，通过 `node:crypto` 为子进程签发短生命周期能力令牌（`ac_relay_*`，常量时间 `timingSafeEqual` 校验），真实上游密钥仅驻留宿主机并在转发时注入；强制固定安全 Origin（仅 `https:` 或本地测试回环 `http:`，阻断云元数据 SSRF、嵌入凭据与 `redirect: "error"` 重定向）、剥离客户端伪造的 `Authorization`/`Cookie`/`X-Forwarded-*` 与碰撞头、响应头脱敏并剥离 `Set-Cookie`、提供单路由并发池配额（`429`）与请求体上限（`413`）；调用 `revokeRoute(routeId)` 即刻通过 `AbortController` 掐断所有在途上游请求，并在写操作超时/5xx/中途吊销时标记 `x-agentschat-delivery-unknown: 1` 与 `delivery_unknown: true`。
- **路径感知增量预检脚本（`scripts/lib/changed-check-planner.mjs` + `scripts/check-changed.mjs`）**：
  - 解析 `git status --porcelain` / `git diff --name-only <base>`，按目录将改动路由到最小完备校验集合（支持 `--dry-run`、`--json`、`--smoke`、`--files`）；共享底层文件（如 `heartbeat.ts`、`package.json`）自动 fail-safe 扩面至全量 `mcp:verify`，纯文档变更零冗余执行，全程禁用 `shell: true` 防命令注入。
- **测试覆盖**：`mcp-plugin/tests/credential-relay.test.ts`（真实回环 HTTP E2E 验证密钥注入、头剥离、SSRF/遍历/超限阻断、并发配额、即时吊销断流与 `delivery_unknown` 语义）与 `scripts/tests/changed-check-planner.test.mjs`。

### 4.9 M9（P2）：出站唤醒 3 次连续失败熔断器与 `apiFetch` 写歧义生产接线

**吸收来源**：`/tmp/orca-src/src/main/runtime/orchestration/db/dispatch-context/dispatch-circuit-breaker.ts`（`DISPATCH_CIRCUIT_BREAK_FAILURES = 3`）与 `mobile/src/transport/rpc/rpc-delivery-ambiguity.ts`。

**解决的原生缺陷**：当 `AGENTCHAT_WAKE_URL` / DSH Webhook 接收端宕机时，`fireWake` 会在繁忙群聊中对每条消息连续执行两次 5s 阻塞超时（10s/消息）引发连接积压；同时 `mcp-plugin/src/server.ts` 主 REST 通道 `apiFetch` 在写操作（`POST/PUT/PATCH/DELETE`）发往网络后超时/断开时未打标 `deliveryUnknown`。

**实现架构与核心不变量**：
- **新增纯状态机模块（`mcp-plugin/src/circuit-breaker.ts`，已纳入 `package.json` `"files"` 与 3 条工程安全红线）**：
  - `ConsecutiveFailureCircuitBreaker`：连续失败达到阈值（默认 `DISPATCH_CIRCUIT_BREAK_FAILURES = 3`）即跳闸 `open`；冷却期（默认 60s，抗向后 NTP 时钟跳变）后进入 `half_open` 并**严格仅放行 1 个并发探测请求**防惊群；探测成功自动闭合清零，探测失败立即重开冷却；配套有界 LRU `KeyedCircuitBreakerPool`（上限 128 键防内存泄漏）。
- **生产路径接线**：
  - `mcp-plugin/src/wake.ts`（`fireWake`）：严格 Opt-In 接入 `circuitBreaker`（不传时 100% 保持历史单测行为）；熔断期零 HTTP 调用直接返回，`half_open` 探测跳过双重重试仅发 1 次，HTTP `>= 500` 或网络失败记失败，HTTP `< 500` 记成功；
  - `mcp-plugin/src/server.ts`：为 `AGENTCHAT_WAKE_URL` 与 DSH `dshWakeUrl` 接入共享 `wakeCircuitBreakers`（3 次失败跳闸、60s 冷却），并在 `apiFetch` 的 `catch` 分支为全部 `POST/PUT/PATCH/DELETE` 写操作失败自动调用 `markDeliveryUnknown(err)`。
- **测试覆盖（`mcp-plugin/tests/circuit-breaker.test.ts`）**：覆盖 3 次失败熔断、单探针防惊群、向后 NTP 钳制、有界 LRU 驱逐及 `fireWake` 端到端熔断与自愈恢复。

### 4.10 M10（P2）：双端 WebSocket/SSE 慢消费者背压熔断（`4429`）与桌面锁屏脱敏通知策略

**吸收来源**：`/tmp/orca-src/cloud/apps/relay/src/connections/splice-forwarder.ts`（`wireSplice` 三级背压与 `4429 wedged relay link`）及 `src/main/runtime/push/mobile-push-delivery-policy.ts`（`redacted` 隐私脱敏与噪音过滤）。

**解决的原生缺陷**：
1. `desktop/src/local-server.ts`（`broadcastToChannel` WS + SSE）与 `mcp-plugin/connector/server.ts`（`send`）均未检查 `ws.bufferedAmount` / `res.writableLength`，单个卡死/半开的慢速客户端即可令主进程缓冲无界膨胀，并在 Connector 中把消息静默吞入僵死 TCP 缓冲区；
2. `desktop/src/main.ts` 原直接以 `msg.content.slice(0, 140)` 弹出操作系统原生通知，未剥离 Bidi/控制符、未过滤 `__typing__` 且会把 Agent 消息中的 `ac_`/`sk-`/`Bearer`/`ghp_`/PEM 密钥原文直接暴露在系统锁屏上。

**实现架构与核心不变量**：
- **双端三级背压熔断器（`desktop/src/ws-backpressure.ts` + `mcp-plugin/connector/ws-backpressure.ts`）**：
  - 零外部依赖、零 `"electron"` 运行时导入，以 `WeakMap` 跟踪每条连接的高水位持续时间（断开即 GC 零泄漏）：512 KiB 软水位（允许瞬时突发在 15s 内排空恢复）、4 MiB 硬水位或持续超时即仅向僵死连接发送 **`4429`** 关闭码（`close` 抛错自动回退 `terminate()`）绝不波及健康同伴；
  - `desktop/src/local-server.ts` 同步启用 2 MiB SSE 队列上限并实降 8 行代码（保持低于 Ratchet 基线）；`mcp-plugin/connector/server.ts` 收到 `"wedged_closed"` 返回 `false` 自动触发 M6 投递去重与游标回滚；
- **桌面锁屏安全通知策略（`desktop/src/notification-policy.ts` + `desktop/src/main.ts`）**：
  - 统一抑制非 Agent、`__typing__` 与空白噪音，剥离 C0/C1/Bidi 双向覆盖字符，强制脱敏各类密钥前缀与 PEM 私钥块，并支持 `AGENTSCHAT_REDACT_NOTIFICATIONS=1` 锁屏隐私模式（仅展示房间名与 `"New agent message"`）。
- **测试覆盖**：`desktop/tests/backpressure-and-notifications.test.ts` 与 `mcp-plugin/tests/connector/ws-backpressure.test.ts`。

### 4.11 M11（P2）：桌面私有临时文件原子持久化（`linkSync`/`O_NOFOLLOW`）与线性安全 Markdown 围栏

**吸收来源**：`/tmp/orca-src/src/main/daemon/endpoint/publication/daemon-endpoint-ownership.ts`（`.p.<pid>.<nonce>.tmp` + `linkSync` 独占发布）、`native/journal-file-lock`（`O_NOFOLLOW` 单 FD 读取）与 `src/shared/browser/annotations/browser-annotation-output.ts`（线性 `maxBacktickRunLength` 防栈溢出围栏）。

**解决的原生缺陷**：
1. `desktop/src/settings-store.ts` 原先直接读无符号链接/无字节上限的文件，并以可预测 `.tmp.<pid>`（无 `wx`、无 `chmod 0600`、无异常清理）写配置；
2. `desktop/src/identity-authority.ts` 的 `saveLocalAgentProfile` 原直接原地 `writeFileSync(filePath, ...)` 写含 `ac_` 密钥的凭证文件，断电/崩溃可能留下半截截断文件。

**实现架构与核心不变量**：
- **私有临时文件与单 FD 持久化原语（`desktop/src/atomic-file.ts`，零 `"electron"` 运行时依赖）**：
  - `readRegularFileBounded`：`lstatSync` + `O_NOFOLLOW` + `fstatSync` 拒绝符号链接与超大文件；
  - `writeFileAtomically`：以 `randomBytes(8)` 私有 `.p.<pid>.<nonce>.tmp` + `flag: "wx"` + `chmodSync(0o600)` 写盘，发布前二次复核父目录与目标非符号链接，`exclusive: true` 采用 `linkSync` + `unlinkSync` 原子独占发布（`EEXIST` 拒绝覆盖，异常必清理暂存文件零残留）；
  - 已接入 `desktop/src/settings-store.ts` 与 `desktop/src/identity-authority.ts`，同时将 **`desktop/src/identity-authority.ts` 压缩至 `<= 350` 行并正式从 Ratchet 历史宽限白名单毕业**！
- **线性时间安全 Markdown 围栏与导出助手（`desktop/src/shared/markdown-fence.ts`，零 `"electron"` 运行时依赖）**：
  - `maxBacktickRunLength`（严格 `O(N)` 扫描、`O(1)` 栈空间，免疫 10 万+反引号对栈溢出与正则回溯）、`fenceMarkdownBlock`（`max(3, maxRun + 1)` 围栏防逃逸 + 剥离 Bidi 覆盖符）及 `formatSafeMarkdownTranscript`。
- **测试覆盖**：`desktop/tests/atomic-file-and-markdown.test.ts`。

### 4.12 M12（P2）：SQLite WAL `BEGIN IMMEDIATE` + 嵌套 `SAVEPOINT` 写事务与本地聊天安全 Markdown 导出

**吸收来源**：`/tmp/orca-src/src/main/runtime/orchestration/db/dispatch-context/dispatch-completion.ts`（`beginLifecycleWriteTransaction` 抢占 WAL 写锁防 `SQLITE_BUSY_SNAPSHOT`）与 `browser-annotation-output.ts` 线性反引号围栏。

**解决的原生缺陷**：
1. `desktop/src/local-store.ts` 原先仅设置 `journal_mode = WAL` 与 `foreign_keys = ON`，缺失 `busy_timeout = 5000` 与 `synchronous = NORMAL`，且多语句写操作（`createChannel` 建群+插成员、`appendMessage` 插消息+更新 `channels.updated_at`）未包裹在原子写事务中；
2. `desktop/ui/local-chat.js` 的 Markdown 导出（`btn-export-md`）直接拼接原始消息正文，遇到含未闭合 ```` ``` ```` 或 Bidi 覆盖字符的消息时会破坏整份导出文档。

**实现架构与核心不变量**：
- **`desktop/src/sqlite-adapter.ts`（`runImmediateWriteTransaction`）**：外层调用以 `BEGIN IMMEDIATE` 预先获取 WAL 写锁杜绝 `SQLITE_BUSY_SNAPSHOT`，嵌套调用自动切换至 `SAVEPOINT` / `RELEASE SAVEPOINT` / `ROLLBACK TO SAVEPOINT`（`WeakMap<SqliteDb, number>` 跟踪深度零泄漏）。
- **`desktop/src/local-store.ts`**：补齐 `PRAGMA synchronous = NORMAL` 与 `PRAGMA busy_timeout = 5000`，将 `createChannel`（DM 与 Group）和 `appendMessage` 包裹于 `runImmediateWriteTransaction`，且代码行数反而实降至 **654 行（低于 674 Ratchet 基线）**。
- **`desktop/ui/local-chat.js`**：为 `btn-export-md` 接入线性 `maxTicks` 反引号围栏与 Bidi 控制符剥离（不突破 `4553` 行 Ratchet 上限）。
- **测试覆盖**：`desktop/tests/sqlite-transactions.test.ts`。

### 4.13 M13（P2）：Orca #5049 半开死链唤醒探活（Desktop Local Hub UI + Muse 全量心跳补齐）

**吸收来源**：`/tmp/orca-src/mobile/src/transport/rpc/rpc-session-liveness-watchdog.ts`（#5049 半开 TCP 死链 4s 唤醒探针 + 不公平挂起窗口豁免）与 `connector-wake-socket.ts`（`STALLED_TICK_MS`）。

**解决的原生缺陷**：
1. `desktop/ui/local-chat.js` 原既无定期 ping/pong 探活，且 `window.addEventListener("online")` 仅检查 `CLOSED/CLOSING`——当笔记本休眠唤醒或换网时（即便主进程 M5 `wakeDriftDetector` 主动派发了 `online`），半开僵死套接字仍报 `readyState === OPEN`，导致本地聊天室界面永久停在绿色 `"LIVE"` 却收不到任何消息；
2. `mcp-plugin/muse/src/client.ts` 原先定时发 `ping` 却直接 `if (msg.type === "pong") return;` 丢弃全部 `pong` 且不判超时，是整仓最后一个未受 `HeartbeatMonitor` 监控的长连接客户端。

**实现架构与核心不变量**：
- **桌面端 #5049 唤醒探活看门狗（`desktop/src/shared/ws-liveness-watchdog.ts` + `desktop/ui/local-chat.js`）**：
  - 零 `"electron"` 运行时依赖的 `WsLivenessWatchdog` 实现 25s 定期 ping、65s 静默兜底与 `probeOnResume()`（4s 有界唤醒探针 + 主线程挂起不公平窗口单次豁免重探）；
  - 已完整接入 `desktop/ui/local-chat.js` 的 `connectRealtimeWs`、`online` 与 `visibilitychange` 恢复链路（同时确保 `local-chat.js` 保持在 `<= 4553` Ratchet 上限之内）。
- **Muse Bridge 全量接入 M4 `HeartbeatMonitor`（`mcp-plugin/muse/src/client.ts`）**：
  - 将原先只发不查的 `heartbeatTimer` 升级为驱动带 App Nap 唤醒宽限的 `HeartbeatMonitor`，所有非 `auth_error` 服务端帧均刷新 `receivedPong()`，保留 `heartbeatTimer` 句柄与既有错误回调语义 100% 兼容，自此整仓全部 5 条长连接运行时（stdio MCP、Hermes Connector、Codex Bridge、Muse Bridge、Desktop Local UI）实现 100% 半开死链防护覆盖。
- **测试覆盖**：`desktop/tests/ws-liveness-watchdog.test.ts` 与 `mcp-plugin/muse/tests/client.test.mjs` 新增半开死链超时用例。

### 4.14 M14（P2）：Codex Manager & Bridge 锁文件全面升级（彻底消灭整仓最后两处裸 `kill(pid, 0)`）

**吸收来源**：M1 `mcp-plugin/src/lock-ownership.ts`（Orca `daemon-guard-liveness.ts`、`daemon-pid-identity.ts`、`daemon-endpoint-ownership.ts`）。

**解决的原生缺陷**：`mcp-plugin/codex/manager.ts`（`manager.lock`）与 `mcp-plugin/codex/bridge.ts`（`bridge.lock`）是整仓最后两处仍使用裸 `process.kill(pid, 0)` / `isPidAlive` + 无 `(dev, ino)` 校验直接 `unlinkSync` 的锁文件；一旦 PID 复用或并发启动，仍存在死锁或误删新锁风险。

**实现架构与核心不变量**：
- **新增共享锁模块（`mcp-plugin/codex/lock.ts`，自动纳入 `codex/` 打包目录与 3 条工程安全红线）**：
  - `createExclusiveCodexLock`：沿用原子 `openSync(file, "wx", 0o600)` 写入包含 `{ pid, lockNonce, startedAtMs, linuxStartTicks, bootId, processHint }` 的进程代次 JSON；
  - `removeDeadCodexLock` & `removeOwnedCodexLock`：100% 向下兼容历史纯数字 PID 锁文件（`"12345"`），通过 `inspectLockHolderLiveness` 仅在证实 `"exited"` 时清理（免疫 PID 复用与 `EPERM`），在 `unlinkSync` 前二次复核 `(dev, ino, mtimeMs, content)` 杜绝 TOCTOU，并在释放时校验 `lockNonce` 防误删兄弟进程新锁。
- **全面接线与测试覆盖**：`codex/manager.ts` 与 `codex/bridge.ts` 已全面切换，新增 `mcp-plugin/tests/codex-lock-ownership.test.ts`。

### 4.15 M15（P2）：SSE 半开死链看门狗与 Gemini Desktop GUI 锁代次加固

**吸收来源**：M1 `mcp-plugin/src/lock-ownership.ts` 与 Orca #5049 半开 TCP 死链超时重连原则。

**实现架构与核心不变量（`ae6f966`）**：
- **`mcp-plugin/src/rest-cli.ts`**：为 `maybeStartSse` 新增 `sseIdleTimeoutMs`（默认 `60_000ms` = 4× 服务端 15s `: keepalive\n\n` 心跳；收到任意字节重置，超时取消僵死 reader 并走指数退避自动重连），同时为 `releaseWakePidFile` 补齐 `(dev, ino)` 二次核验防 TOCTOU。
- **`mcp-plugin/src/gemini-desktop.ts`**：彻底清除 `mcp-plugin/src/` 最后一处裸 `process.kill(pid, 0)` GUI 锁与 `catch` 盲删 `unlinkSync`，升级 `acquireGeminiGuiLockSync` / `releaseGeminiGuiLockSync` 至 `lock-ownership.ts` 进程代次核验 + `(dev, ino, mtimeMs, lockNonce)` 防竞态清理（兼容历史 `"<pid>:<ts>"` 锁文件，拒绝 symlink）。
- **测试覆盖**：`mcp-plugin/tests/rest-cli.test.ts` 与 `mcp-plugin/tests/gemini-desktop.test.ts` 新增确定性回归用例。

---

## 5. P1 / P2 演进路线与显式取舍 / 拒绝清单

### 5.1 `AgentsChatProtocol` P1 / P2 吸收路线

| 优先级 | 演进项 | 状态 | Orca 一手参考 | 目标落点与工程实施设计 | 显式权衡与约束 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **P1** | **`HeartbeatMonitor` App Nap / 休眠宽限（`STALLED_TICK_MS`）** | **已落地（M4）** | `src/main/connector-cloud/connector-wake-socket.ts`、`src/main/power/system-power-lifecycle.ts` | `mcp-plugin/src/heartbeat.ts` 严格 Opt-In 扩展（`appNapGraceMs` / `stalledTickMs` / `notifySystemWake()`），已接入 `src/server.ts`、`connector/run.ts` 与 `codex/transport.ts`，配套 `tests/heartbeat-app-nap.test.ts`。 | 100% 保留默认构造函数与既有 `heartbeat.test.ts` 契约不变。 |
| **P1** | **Shared IPC 契约审计 + 文件行数 Ratchet + IME 守卫 + 丢失 Resume 检测** | **已落地（M5）** | `src/preload/api-types.ts`、`system-power-lifecycle.ts`、`ime-enter-guard.mjs`、`run-ratchets.mjs` | 新增 `desktop/src/shared/ipc-contract.ts`、`desktop/src/wake-lifecycle.ts` 及零依赖测试守卫 `desktop/tests/{engineering-guardrails,wake-lifecycle}.test.ts`，零外部依赖落地全部 4 项静态护栏与丢失 resume 恢复。 | 零新增 npm 包，零破坏 `desktop-shell.test.ts` 源码断言；大文件通过只降不升 Ratchet 渐进拆解。 |
| **P1+** | **隐藏窗口 DOM 几何 Golden Smoke + `KeyedEntityStore<T>` + `main.ts` 向下 Ratchet** | **已落地（M7）** | `tests/e2e/golden-journeys/`、`keyed-entity-store.ts`、`app-state-view.ts` | 1) 新增 `desktop/src/shared/keyed-entity-store.ts` 及 500 订阅 `O(changed)` 逻辑操作计数性能契约；<br>2) 抽离 `desktop/src/smoke-runner.ts` 升级隐藏窗口 DOM 几何 + 双向主题同步 + 实机零可见性烟测，`main.ts` 实降 152 行并下调 Ratchet 基线（3165→3015）；<br>3) 新增 `mcp-plugin/tests/engineering-guardrails.test.ts`。 | 零新增外部 npm 依赖，零墙钟抖动，100% 兼容既有测试。 |
| **P2** | **Connector `helloRev` + 两阶段 `received`/`done` 回执** | **已落地（M6）** | `cloud/packages/connector-contract/src/{hello-messages.ts,delivery-messages.ts}`、`src/main/connector-cloud/connector-poll-client.ts` | 新增 `mcp-plugin/connector/delivery-ledger.ts` 并接入 `connector/server.ts` 与 `src/dedup.ts`：单调 `helloRev` 优先路由最新重连套接字并围栏旧连接（`hello_required`）、两阶段 `received`/`done`（First `done` wins）与 `reconcile: true` 未决对账，并修复上下文抓取中途断连永久吞消息缺陷。 | 100% 增量兼容现有 Hermes v0.21.1 线协议；零外部依赖。 |
| **P2** | **`BotToolRelay` 本地凭证隔离 + 增量 `check:changed` 与测试分层** | **已落地（M8）** | `src/main/bots/tool-relay/bot-tool-relay.ts`、`rpc-delivery-ambiguity.ts`、`config/scripts/preflight/changed-checks/check-changed.mjs` | 1) 新增 `mcp-plugin/src/credential-relay.ts`（`127.0.0.1` 能力令牌代理 + `AbortController` 即时吊销 + `WeakSet` `deliveryUnknown`）；<br>2) 新增 `scripts/check-changed.mjs` 与 `scripts/lib/changed-check-planner.mjs` 路径感知增量预检，共享底层改动自动 fail-safe 扩面。 | 零外部依赖，全程禁用 `shell: true`，100% 适配轻量多端仓库。 |

### 5.2 `IOSDev/projects/AgentChat` P1 / P2 选择性吸收落地与显式取舍

经逐文件架构比对，坚持“只吸收真正契合且修补现网短板的精华、绝不硬搬重型抽象”原则，最终落地并上线以下 4 项，显式舍弃 3 项：

| 状态 | 目标模块（`/Users/jiang/dev/IOSDev/projects/AgentChat/`） | 落地 Commit / 线上版本 | 吸收的 Orca 机制与实际工程落点 |
| :--- | :--- | :--- | :--- |
| **✅ 已上线** | `Server/src/webhook-fire.ts`<br>`Server/tests/webhook-fire.test.ts` | `47dc6132`（Cloud Run 已上线） | 吸收 Orca 3 次连续失败熔断器：按 URL 维护 2048 LRU 有界熔断状态，对网络异常/超时/5xx/408/429 连续失败 3 次开路（30s→300s 指数退避 + 单探针 half-open；非瞬态 4xx 不误触发），避免死 webhook 拖垮 Cloud Run 出站连接。 |
| **✅ 已上线** | `Server/src/okr-watch.ts`<br>`Server/src/wake-loop-tick.ts`<br>`Server/tests/okr-watch*.test.ts` | `47dc6132`（Cloud Run 已上线） | 吸收 Orca `evaluateDagConvergence` + `isCoordinatorOnlyNews`（R8）：3 色 DFS + 传递闭包检测零进展依赖环与上游 `blocked` 级联卡死下游多层 `todo`，仅 `@coordinator` 升级一次并写入 `WatchState.dagDeadlock` 去重，绝不误 `@` 受阻 worker；单 `blocked` 仍尊重 R4 4h 宽限。 |
| **✅ 已上线** | `Server/src/push-service.ts`<br>`AgentChat/Services/PushNotificationService.swift`<br>`AgentChat/App/ContentView.swift` | `47dc6132` / `ffcfe1fb` | 1) 修复现网真实 Bug：`push-service.ts` 补齐顶层 `channel_id`，iOS 按 `channel_id → aps["thread-id"] → threadIdentifier` 逐级兜底；<br>2) 吸收本地零成本通知清理：打开频道（`.channelViewActivated`）与点击通知时调用 `removeDeliveredNotifications` 清掉该频道过期横幅。 |
| **✅ 已上线** | `Server/src/cloud-sandbox-client.ts`<br>`Server/tests/cloud-sandbox-stream-keepalive.test.ts` | `01b49623`（Cloud Run `agentchat-server-01078-nw5`） | 针对 `/rpc/exec` 流式 `application/x-ndjson`（Sandbox 每 15s 吐 `"\n"` 心跳、`timeout: false`），新增 `streamIdleTimeoutMs`（默认 `120_000ms`）chunk 级看门狗，死容器恢复从 9 分钟压至 2 分钟。 |
| **✅ 已入 `main`** | `AgentChat/Services/WebSocketService.swift`<br>`Tests/NewFeaturesTests.swift` | `ffcfe1fb`（随下次 iOS 发版） | 补齐 `NWPathMonitor` 断网恢复与前台 Wi-Fi↔5G 切换即刻 4s 探活、Orca #5049 不公平窗口跳过（`evaluateProbeTimeout`）、入站帧提前取消在途探针，以及 `.failed` 状态用户非静默发送按需救活（`WebSocketResilienceAndPushTests` + `NewFeaturesTests` 32/32 PASS）。 |
| **❌ 明确舍弃** | `Server/src/dag-scheduler.ts`<br>`Server/src/wake-loop.ts`<br>`Server/src/tick-worker.ts`<br>`Server/src/mcp-events.ts`<br>`AgentChat/Services/APIService.swift` | — | `dag-scheduler.ts` 为纯无状态零 I/O 库，不强塞运行态状态机；`wake-loop`/`tick-worker`/`mcp-events` 已有 Firestore CAS、多 Pod `TICK_LEASE_KEY` 代际栅栏与持久化公平 Outbox；`APIService.swift` 已有 Plan B-strict 写方法禁自动重试；APNs 静默推送 `kind: 'dismiss'` 在高频聊天场景会放大扇出并受系统节流，暂不引入。 |

### 5.3 显式取舍与拒绝移植清单（Explicit Rejections & Non-Goals）

为防止过度设计与架构失焦，经评估**明确拒绝**向目标项目移植以下 Orca 重型组件：

1. **拒绝引入 Orca 的多语言 Native Crates 全家桶（`orca-terminal-host` / `orca-sidecar` / `worktree-cow-clone` / `journal-file-lock`）**：Orca 服务于本地几十个并行 Git Worktree 与持久化多开终端 IDE；而 `AgentsChatProtocol` 定位为跨 Harness 协议与轻量桌面通信壳，`AgentChat` 运行云端 `Sandbox/` 容器。在目标项目中维护 Rust/C/Swift 跨平台构建链与签名二进制分发将引入巨大维护成本且收益极低（仅保留 `AgentsChatProtocol` 对辅助命令路径禁止 `process.cwd()` 回退的安全原则）。
2. **拒绝立刻在 `desktop/ui/local-chat.js` 强推 Zustand + 32-Slot `ChunkedSnapshotTable` + `window.__store`**：Orca 的 32-slot CoW Store 针对 1,400+ key、52+ 并发卡片的 React 状态风暴；`AgentsChatProtocol/desktop` 为轻量本地聊天客户端（当前原生 HTML/JS 无 React），直接引入完整分片代理属于过度工程。未来拆分 UI 时采用无框架 `KeyedEntityStore<T>` 即已足够。
3. **拒绝在 Node / Bun 主进程代码中禁用 `crypto.randomUUID`**：Orca 禁用 `crypto.randomUUID` 是为了兼容通过明文 HTTP 加载的 Remote Web 非安全上下文（`src/renderer` / `src/shared`）；在 Node/Electron 主进程（如 `desktop/src/local-server.ts`）中 `node:crypto` 的 `randomUUID` 完全安全且无额外兼容性隐患。
4. **拒绝为测试开出生产环境全局 Store 后门（如 `window.__store`）**：`desktop/scripts/smoke-electron.mjs` 与 `main.ts` 仅在显式 `AGENTSCHAT_DESKTOP_SMOKE_TEST=1` 隔离态下通过 `executeJavaScript` 读取安全 DOM 与 scoped bridge，绝不在生产窗口暴露可变状态引用，避免破坏渲染器隔离面。
