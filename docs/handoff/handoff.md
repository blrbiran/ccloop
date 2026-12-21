# ccloop Handoff — Orca 会话驱动的各轮在「当前状态」里滚动（最新一节在前，旧轮压成结论）

> ⚠️ **一律自查，别信本文。** 只有两个门锚点 `e42e062`（GATE-PKG3）与 `86d3bd6`（GATE-PKG2）是固定历史值。
> *** **本文不写任何当前哈希** —— 指代某一笔引**提交主题行**（`git log --grep`），指代材料引**路径**。 ***
> 本文是活文档。2026-10-13（会话 `808feb6a`）整篇压缩；2026-10-18（Orca 会话 `a3b2a7a7`）把已合推各轮的分支流水压成「已在 main 的能力＋仍成立的结论」。压缩前全文：`/usr/bin/git log --oneline -- docs/handoff/handoff.md` 挑一笔再 `git show <那一笔>^:docs/handoff/handoff.md`。
> **铁律的权威副本是 `CLAUDE.md` Rule 13–18**；本文只补 CLAUDE.md 没写的东西。

---

## 先跑这些，以输出为准

```bash
cd /Users/biran/code/skills/orca/ccloop          # 2026-10-13 起的新路径；/Users/biran/code/skills/loop/ccloop 已不存在
git merge-base --is-ancestor e42e062 main && git merge-base --is-ancestor 86d3bd6 main; echo $?   # 期望 0
git ls-remote origin refs/heads/main              # 开工一次、收尾【必须】再一次 —— 人会自己推远端
git status --short; git worktree list; git branch -vv
export ECC_GATEGUARD=off DISABLE_OMC=1
which node; node --version                        # 期望 nvm 的 v22.23.4 在前（2026-11-07 起的 nvm default；见「环境」）
rtk proxy npm run typecheck; rtk proxy npm run build
./node_modules/.bin/vitest run --reporter=json --outputFile=<scratchpad>/vitest.json > <scratchpad>/vitest.log 2>&1; echo $?
node scripts/check-known-reds.mjs <scratchpad>/vitest.json; echo $?   # RC 0 才算基线绿
```

- 2026-11-24 起 `npm test` 只跑改动部分（`scripts/test-affected.mjs`，人裁）；整套是 `npm run test:full`（它也会在红时自动跑 check-known-reds）。上面那条直接的 `vitest run` 仍是基线跑法。
- *** **测试条数、红名单长度都【现测，不信任何文档里的数】。** *** 名单住在 `scripts/check-known-reds.mjs`
  （按全名、在祖先边界做子集判定；文件头的 ERRATUM 链记录了名单怎么增删的）。
- ⚠️ **判断远端只能 `git ls-remote`**；`git status` 的 `ahead N` 是缓存 ref。结果只在跑出来那一秒为真。
- ⚠️ *** **rtk 过滤层会骗你**：`git status --porcelain` 空时打印 `ok`，`git diff | wc -c` 把 0 报成 1，长 grep 截成「[+N more]」，
  含括号的正则报错。还原证明／字节比较一律 `rtk proxy … > 文件` 再 `cat`／`wc -c`。 ***
- ⚠️ **`git clone --local` 副本必须先 `npm run build`**（`dist/` 被 gitignore，否则 `endToEnd.test.ts` 以 `ENOENT … dist/cli.js` 假红）；
  副本建在**会话 scratchpad** 下（人裁 137）；变异与全量一律 `cd` 进副本再跑（按 cwd 找夹具的判据在别处会假红）。


## 环境（2026-10-18 现测；node 与 codex 两条 2026-11-07 由 Orca 会话 `b5e3c5a8` 重测）

- `/opt/homebrew/bin/node` **坏的**（缺 libsimdjson）；nvm default 是 **22.23.4**（人 2026-11-07 升级；同 ABI 127、有 fts5、npm 10.9.9）；22.13.1 仍装着，**旧终端开的会话里它仍在 PATH 最前**；`/usr/local/bin/node` 是 24.13.0。
- 本机 `rm`、`cp` 是 `-i` alias：`rm -rf` 会**静默挂在确认提示上**，`cp` 会**静默拒绝覆盖** ⇒ 用 `/bin/rm -rf`、`cat src > dst`；删软链用 `unlink`。
- **本仓 CLAUDE.md Rule 13（2026-10-18 已与 Orca 闸门对齐，人裁，Orca 会话 `1710772d`）**：`merge --ff-only` 合进 main、`branch -d`、不带 force 的 `worktree remove` agent 可以直接做；**push 仍由人做（不要提醒）**；开门与强制形式仍每次单独授权。
- codex-cli **0.167.0**（2026-11-07 `codex --version`，装在 `~/.nvm/versions/node/v22.23.4/bin/codex`；Orca 的 agents 表已改到它）；`hooks` 在 `codex features list` 里仍是 stable。**0.167.0 下 loop 路径已付费真跑通过**（2026-11-07，Orca 会话 `b5e3c5a8`，跑的是 Orca 装的 pin a49ab7b）：plan、execute、verify 三个阶段都 `completed`，run 状态 `succeeded`，各阶段 stderr 0 B。隔离 `CODEX_HOME`、`--output-schema`、`notify=[]`、`features.hooks=false` 和 MCP 关闭都照常起作用，`auth.json` 前后不变；数字记在 Orca handoff §3 最新一节。0.167.0 会对人 config 里失效的 `features.rmcp_client` 发 `error` item（每个阶段 2 个），只当诊断看。single call 没在 0.167.0 下测过。真 Codex 只用 `gpt-6-luna`（在 0.160.0 下验过），**付费，每次先问人**；额度 2026-10-22 恢复。OMP 用的 LiteLLM 端点由人起停（真跑同样先问人）。

---

## 当前状态

> **Orca 滚动说明（就地替换，不累加；最近一次：Orca 会话 `e0f05c56`，2026-12-21 第八轮）：** 本仓 12-18 有 `docs(agents): make AGENTS.md the single English rule source (#708)`；之后 `952abb46` 到 `1b20109f` 共十一轮（Orca #719–#754）本仓无改动，`63ee0d51`、`ad3b363e`、`e0f05c56` 三轮也无改动；`26f94fae` 一轮只有 `chore(agents): Rule 6 thresholds are the person's checkpoint triggers; run Orca's level hook when Orca is installed (Orca #709)`：AGENTS.md Rule 6 与 Orca 统一（阈值在人的 `~/.orca/dev/level.json`，到了写检查点、继续干；检查点落在本仓 `.git/orca/checkpoints/`，不进提交），`.claude/settings.json` 加 Orca 的水位 hook（PATH 上没有 `orca` 就静默）。#748 不改 envelope：没有记忆时 Orca 不发空包也不发原因，ccloop 协议不变。#720 的 attempt commit 编号（ccloop 侧）按设计不做。`.git/hooks/post-checkout`（Qoder tracker）已改名为 `post-checkout.qoder-backup.20261218`（改回即恢复），commit 前仍先 `ls .git/hooks`；`CLAUDE.md` 是一行 `@AGENTS.md`。无产品改动、Orca **无需 repin**，pin 仍为 `8f520378…`（历史锚点 `fix(control): collect judges the worker's liveness before it reads the run … (#273)` 之后的那笔）。远端以 `/usr/bin/git ls-remote` 现测；github.com 经本机代理 fake-IP，push/ls-remote 间歇 `SSL_ERROR_SYSCALL`／`Connection closed`，重试即可。Orca 合入与面板状态见 Orca handoff §3.最新。仍成立：Orca 真 ccloop E2E 的 `ORCA_CCLOOP_BIN` 用 **pin 检出构建的 realpath**（`/tmp` 软链会被拒；`/private/tmp/...` 可用）；重建：本仓 `git clone --local`、checkout pin、Node 22 下 `npm ci && npm run build`。Orca 从 `ccloop/test-outcomes` 读取失败身份。worktree 里给 `node_modules` 建软链后不要 `git add -A`（本仓忽略规则仍是 `node_modules/`，不匹配软链）。历史推送与旧 pin 从本文历史取回。

### 最新（2026-12-11，Orca 会话 `cf39e14b`）—— #644：handoff 后继续观察源目录；单次调用与 loop 共用失权和封存规则

- `fix(control): keep worker source ownership through settlement (Orca #644)` 已快进本地 main。替换原来两份截止/收尾：handoff 一旦确认或进入发布就不再读请求，但同一 observer 到退出仍检查源 dev:ino。已失权后归还原目录也不再写；迟到的登记仍拒发 prompt，但不能重开 deadline 或改已定终态。无协议、账本、provider 与既有判据改写。**边界**：只在具名 worker 写入步骤核身份，不是跨多文件 helper 的原子围栏，不保证清理所有 provider 自有输出。
- 先在旧 worker 见两红：替换根收到 phase count／证据／usage、handoff 已 abort 后不报失权。复审另打红 loop count 后的用量写、迟到登记改失败为 partial、初始不存在还去 claim；均绿。五条克隆变异各打红自己的判据，两份 diff 字节数均为 0。最终冻结候选 39 文件／226 过；合后 225 过／1 条红，`ompVerificationOnlyRecovery`「rejects a fake published parent or tree…」30 s 超时。保留该红；本地 main 与父树分别定点重跑同一判据各过，**是重跑、不是整门**。日志 `/tmp/644-worker-lifecycle-{final,main}-gate.log`、`/tmp/644-worker-baseline-ktjbqgyl/{main,baseline}-omp.log`。
- 此修复未混入 S14 pin。Orca 这轮独立用已发布 `feat(control): serve bounded ordered reads for one evidence report (Orca #644)` 做本地 repin 与真实制品资格；默认 unary，不上线。Orca §3.最新／master §9.18 记录配对与余项。

### 上一轮（2026-12-09 第九轮，Orca 会话 `5a6f4859`）—— source 目录消失的 worker 自行退出；测试套件泄露守卫；`npm test` 先 build；测试构造器；Orca 已 repin

- **为什么**：Orca 现场看到 34 个孤儿 `worker.js`（ppid 1，各 0.5–0.8% CPU，最老 6 天），全部来自本仓 `tests/control/taskResultFixture.ts` 的 `/private/tmp/results-task2-*`，且 source 目录都已删除。另一 agent 用 inspector 现场取证：它们加载的 `worker.js` **不含** `fix(control): a failed worker stops its handoff-request watcher and exits`（2026-12-08）——测试跑的是**过期 dist**（门不重建 dist）。人已 `pkill` 掉，现存 0。
- **改了什么**（提交主题行）：
  - `fix(control): a worker whose source directory goes away stops and exits (Orca #644 R9-1)`：claim 时记下 source 目录 dev:ino；watcher 每次轮询与 worker 每次自写之前比对；不一致抛 `control-source-dir-gone`、abort 当前 phase、不写 `worker-error.json`、不 seal；入口挂 1.5 s unref 强退兜住不响应 abort 的 phase。另修：目录被**换掉**时 `onPhaseSettled` 原本会把 `usage.json`/evidence 写进别人的目录。
  - `test(control): a worker held in a phase that ignores its abort exits after the grace when its source goes away (Orca #644 R9-1)`：强退路径的判据（删掉强退 → 红）。
  - `test(setup): a test file that leaves a live process under its roots fails and the process is killed (Orca #644 R9-1)`：从 Orca 移植的泄露守卫；`taskResultFixture` 的根用 `trackTestRoot` 登记。
  - `fix(scripts): npm test builds dist/ before it runs tests (Orca #644 R9-1)`：约 9 个测试经 `dist/cli.js` 起真 worker，以后测的就是当前源码。
  - `refactor(...)`（分支 `refactor/644-r9-test-builders`，已合）：`fileStore`、`runLoop.integration`、`leaseLifecycle.integration` 的重复 setup 抽成 `tests/persistence/ownerTransferFixture.ts`、`tests/controller/runLoopBuilders.ts`；用例数与断言逐字不变，构造器变异见红；测试重复率 17.9→14.8%，三文件 −1,281 行。
- **Orca 已 repin**（Orca 主题行 `chore(deps): repin ccloop to f49f748 -- a worker whose source directory goes away exits; ccloop's gate builds dist (#644 R9-1)`；Node 22.23.4/npm 10.9.9 下 `pin-ccloop.mjs` 全部检查通过——npm 11 会改写 lock 元数据而不过「只改 ccloop」那条）。测试构造器只动测试，未再 repin。
- **门（诚实边界）**：R9-1 分支 `npm test`（改了 `tests/setup/**` → 全套 321 文件）在负载 44–68 下 16 条红：`savedResultRecovery.native` 9 条＋`ompVerificationOnlyRecovery` 1 条，与 main 副本同负载同数（11/11）；其余 6 条单独重跑 95/95 绿（重跑，不是门）。泄露守卫整个门内未触发。构造器分支 `npm test` 203/203 绿。**低负载全绿的全套门仍没见到**。
- **未覆盖**：`savedResultRecovery.native.test.ts` 的 finally 只杀已记 pid（本轮没改判据文件，靠 worker 自退＋守卫兜底）；`worker-claimed` crash point 时 watcher 未启动，只能靠守卫；ENOTEMPTY / "worker did not seal" 在 main 上同样出现，是既有问题未查。

### 上一轮（2026-12-09 第八轮，Orca 会话 `20e64d09`）—— 每次调用写上下文用量；loop 阶段报 `contextObservation` realtime；Orca 已 repin

- **改了什么**（设计在 Orca 仓 `docs/superpowers/specs/2026-12-09-context-observation-and-handoff-delivery-design.md` §2、§4–§6；提交主题行）：
  - `feat(context): per-call context usage files and collect's contextUsage (Orca #644 round eight)`：每次调用写一个 context-usage 文件。claude 取主 agent 消息（按 id 去重）的 input＋cache_read＋cache_creation；codex 取 `last_token_usage.input_tokens`（在 4,742 条真实行上核过，cached 和 cache_write 都包含在 input 里）；omp 取 input＋cacheRead＋cacheWrite。
  - `feat(context): collect reports contextUsage only when the envelope asks (Orca #644 round eight)`：只有 envelope 带 `work.contextUsage: "v1"` 时 collect 才返回 `contextUsage`，不带时字节不变。
  - `fix(context): create run/context-usage at call start, never on a write (Orca #644 round eight)`＋`test(context): a late write never recreates a removed run directory (Orca #644 round eight)`：目录在调用开始时建；迟到的写入不会把已删的 run 目录建回来。
  - `test(context): the TS writer keeps a call's peak across a smaller reading (Orca #644 round eight)`：同一次调用里读数变小时保留峰值。
  - `feat(agents): report contextObservation realtime for loop phases (Orca #644 round eight, K3)`：三个 agent 的 capability 在 loop 阶段报 `contextObservation: "realtime"`。改写的既有判据旁有 ruling 注释，引用人本轮的授权原话（Orca 会话 `20e64d09`）。本仓 Rule 15 要人逐条点名；那份授权是概括授权，算不算逐条点名，交人确认。
- **Orca 已 repin 到这一笔**（Orca 主题行 `chore(deps): repin ccloop to 1c429d6 -- loop phases report context usage (#644 round eight)`），本仓 main 与 Orca 都已推。
- **门（诚实边界）**：`npm test` 只红在已登记的负载 flake 上：`phasesCompleted` 5 s 超时、`savedResultRecovery.native` ENOTEMPTY，两条在未改动的 main 上同样红。`test:full` 在负载 50→96 下 11 个文件／18 条红，全是时序和进程类。**低负载全绿的门本轮仍没见到**。

> 第七轮（Orca 会话 `43877970`）只做了死代码清理（`chore(dead-code): drop unreferenced exports, imports and a dead store (Orca #644 round seven)`，10 文件净 −47 行，不 repin）；第九轮压成本行，原文取本压缩提交的父提交。

### 上一轮（2026-12-08，Orca 会话 `67427850`）—— worker 失败后退出；稳态轮询 250 ms；Orca 已 repin 并发版

- `fix(control): a failed worker stops its handoff-request watcher and exits (Orca #644)`：run 抛错后 watcher 不停、worker 永不退出（实测 8 个泄漏 worker 活了 5 天）。判据 `tests/control/workerExitOnFailure.test.ts`（真进程，变异见红）。
- `perf(control): a run's three steady file polls wait 250 ms, not 20/50/50 (Orca #644)`＋`test(control): a run's steady polls do not spin`：`src/control/steadyPoll.ts` 一个常量管 worker watcher／live ceiling／codex live usage；活 worker 空等 1.65% → 0.15% CPU（`docs/research/2026-12-08-worker-idle-cpu.mts`、`…-poller-cpu.mts`）。
- 门：`npm test` 39 文件 264 过 exit 0（第一次 3 条超时，同树负载降后整门重跑全绿；`phasesCompleted` 5 s 超时在未改 main 上同样出现过）。Orca 已 repin 到此并发版（Orca handoff §3.最新、master spec §9.10）。
- 2026-12-09（Orca 会话 `39dac7db`）：本仓零改动、pin 未动。该轮量「人在等什么」，最大的等待在 ccmem 的 prompt hook（Orca master spec §9.11）；ccloop 每个 run 的空等成本上一轮已降过（§9.10），这一轮没有新的 ccloop 热点。

### 上一轮（2026-12-05，Orca 会话 `8f752ce6`）—— #634 已按四条具名授权合入 main

- **#634 已合入 main**（`fix(codex): a commandOutputs given as one string is kept as one entry, not a discarded execute (#634)`，随后 `test(codex): preserve the existing #316 rejection criterion…`、`test(codex): the four #634 criteria the human named now refuse a shape no reading accepts (Rule 15)`、`docs(test): keep the #274 header sentence verbatim and append its named ERRATUM (Rule 16)`）。四条按 2026-12-05 具名授权逐条改写、未放宽，均带 `// Ruling:`；Claude/OMP 与共享 `SHAPES` 未动。上一轮 `npm test -- --base main -- --minWorkers=1 --maxWorkers=2` 25 文件／280 过，合入后同计数，`npm run build` 0。**2026-12-05 Orca 已 repin 并推送，证据见下方滚动节**。Go/Cargo 归属仍开放，未合入。
- **实操坑（本轮实测）**：新建 worktree 若不先 `npm run build`，claude 组会因 `scripts/claude-phase-runner.mjs` 找不到 `dist/src/runtime/taskResult.js` 而假红（`claude-exit-error`），与判据无关。
- **#654/#655 资格实验已跑**（Orca `docs/research/2026-12-05-orca-journal-and-ccloop-storage-harness.mjs`，全量 `/tmp/orca-653-full.jsonl`）：同 10,000 条数据三形态字节一致；游标 9990 读 NDJSON+offset 0.31 ms／SQLite 1.08／整份 JSON 11.4；单条 append SQLite 0.14 ms vs 文件 22–27 ms（含 fsync，负载 16–22 下偏大）；500 条顺序 SQLite 81 ms vs JSON 14 s。**未选型、未改 run 格式、未动 pin**；掉电与 fencing 未测。

### 上一轮（2026-12-03 晚，Orca 会话 `74135111`）—— #273 存活探针先于状态读（2026-12-09 第八轮压成结论：#634 那四条判据已由 2026-12-05 一轮按人的具名授权改写并合入，见上；过程原文取本压缩提交的父提交）

- **#273**：`collectExecution` 先判 worker 存活，再取 candidate／seal／stop proof，避免把正常结束的 worker 配上旧快照误报 lost。在 clone 里恢复原读序，`workerLost` 判据实测红。
- **Go/Cargo #543 不合入**：`fix/collect-liveness-runner-parsers` 只作证据。Go 文本无法认证 runner 的 `FAIL` 行，也证明不了模块根；Cargo 不能凭同名源文件猜 Rust 模块，块计数矛盾时给不出完整总数。下一版先设计并独立评审可验证的来源，不明就不给身份。

### 上一轮（2026-12-03 上午，Orca 会话 `c9926f89`）—— node:test spec 失败身份（#543）、未完成 codex 调用用量下界（#520）、EPERM 复核；该轮发布锚点 `c79d3f0`

- **人的授权**：开头 `allow-push`；「需要 repin 时可 push ccloop」「批准改写所有必要的判据」。本轮的 ccloop 推送在这条授权下做。
- `fix(test-outcomes): node:test's spec reporter names the failing tests it can place (#543)` ＋ `test(test-outcomes): a spec suite line at the wrong depth, or one path listed twice, names no test`：spec 失败清单里每个 `test at <file>:L:C` 给出文件（必须在树里出现），下一行 `✖ <leaf> (<duration>)` 给测试名，describe 路径取树里唯一印出同叶子同时长的那一行及其上层 `▶` 行；身份形状与 TAP 相同，加载失败的文件给空路径。任何对不上的情况（多个 summary、cancelled、叶子印两次或没印、缩进坏、缺时长、文件不在树里、条数≠`ℹ fail`）一律 `ambiguous` 且**不给任何身份**。fixtures 新增三份真实捕获（24.22.3 与 22.23.4 多文件、24.22.3 带 hook／cancelled／多行名），oracle 由同一次运行的 junit 报告计出。变异 13 条全红。
- `fix(codex): every unfinished call keeps its live rollout floor unless runLoop booked it as a live-token stop (#520)`：**比审计说的更宽**——codex 调用因自身 `timeout` 或被 runLoop 的 per-attempt 计时器裸 `abort()`（实际更常见）停下、又没有 `turn.completed` 时，不写 `usage-lower-bound.json`，而 runLoop 只为 live-token／ceiling 停止记账，于是这部分用量丢了。现在与 omp 同规则：凡没完成的调用都保留下界（live 总数减去 stdout 报过的），除非 runLoop 以 `LIVE_TOKEN_STOP_REASON` 停下它。claude 不用改（未完成的阶段错误上已带观测 token）。变异 5 条全红。顺带影响：handoff／stop 中止的 codex 阶段现在也留下界。
- `fix(ownership): a dead, unreaped group answering kill(-pgid, 0) with EPERM is gone when ps lists no live member`：新 `src/ownership/probeProcessGroup.ts`——ESRCH＝没了；EPERM 只有在 `ps -A -o pgid=,stat=` 列不出该组的非僵尸成员时才算没了；ps 列出活成员（pgid 被他人复用、setuid 程序）或 ps 答不上来，一律仍是错误（绝不把活组判没）。改用它的有 `exhaustedCompletion.ts`、`executionFormatFailure.ts`、`ompWithoutFinal.ts`、`reapRunProcesses.ts`、`stopProof.ts`；**`fileStore.ts` 的锁持有者 pid 探针不改**（人裁 83/86/106/132：EPERM 是「未知、未死」，误判会删锁）。扫描判据保证 `src` 里没有绕过 helper 的 `kill(-x, 0)`。变异 7 条全红。门：高负载两次 exit 1（与 main 同类超时）；**负载 ~70 那次 54 文件 630 条全绿**。
- **判据改写（本仓 Rule 15；2026-12-03 晚 Orca 会话 `74135111` 人已逐条点名「phaseIsolationAdapter.test.ts 两条、testOutcomes.test.ts 一条 => 同意」，三处 `// Ruling:` 旁已注明）**：`tests/runtime/codex/phaseIsolationAdapter.test.ts` 两条（「does not create a rollout floor for a live-observation abort」、stall-race）原用裸 `abort()`，现改用 `LIVE_TOKEN_STOP_REASON`，期望不变；`tests/testOutcomes/testOutcomes.test.ts` 逐 fixture 的 spec 测试原要求「无身份」，现要求与 junit 一致。三处都有 `// Ruling:` 注释。
- **更正上一轮**：上一轮写「node 22.23.4／24.x 默认在管道里印 spec」——本轮实测 **22.23.4 印 TAP**，只有 24.x 印 spec；旧的 22.23 spec fixture 是显式 `--test-reporter=spec` 捕获的。
- **门（诚实边界）**：三次 `npm test`（选中 52 文件，无推迟）都 exit 1，每次是不同的一条超时（负载 120–190）：新加的 stall-race 测试一次（已把 idle 上限调到 2 s 并重跑其变异）、未改动的「keeps only the unbooked difference…」一次、`taskResultOutcome.test.ts` 3 条 5 s 超时一次；对应文件单独重跑都绿（**是重跑，不是门**）。typecheck、build 0。**低负载全绿门没见到**。Orca 侧 repin 的门：107 文件 1 红（`schedulerBridge` 2 条超时，负载 199），`--rerun-failed` 绿（重跑）。

### 2026-11-25 晚 → 12-03 各轮仍成立的结论（2026-12-03 Orca 会话 `f2558b8e` 压缩；同日会话 `c9926f89` 把 `f2558b8e` 那轮的「最新」压成下面第一条——删的是门计数与变异清单，原文取本次提交的父提交：这些轮次都已推、Orca 的 pin 已在它们之后；删的是门的计数与变异清单，原文取本压缩提交的父提交）

- **kill EPERM 与 node-spec 计数**（会话 `f2558b8e`）：macOS 上进程组成员已死未回收时 `kill(-pgid)` 返回 EPERM，两个 runner 的 kill 辅助函数现把 EPERM 也当「已没了」，不再把已定的 stalled／timeout／aborted 改写成 `io-error`；存活探针 `kill(…,0)` 遇 EPERM 偏向拒绝（`exhaustedCompletion.ts` 等五处），登记未改。node-spec 方言读计数（`tests` 取最后一个、`fail` 求和，有 tests 无 fail 判截断）；本轮（`c9926f89`）起也给失败身份，见「最新」。node 20.19.5、22.13.1、22.23.4 在管道里印 TAP，24.x 印 spec。
- **#519**（会话 `9dc99821`）：codex `--json` 流里的 error 行，只要以 `Reconnecting... k/N`（1≤k≤N）开头就算可恢复，后面写什么不看；门槛不变——同一 turn 之后必须有 `turn.completed`，且 exit 0、final 合法，否则三个阶段仍判 `codex-event-error`。判据改写是人点名的：原话「ccloop #519 那条测试，回「同意改写，按 (a)+(b)」」，见 `tests/runtime/codex/protocol.test.ts` 旁的 `// Ruling:`。
- **V1-c flaky 判定与库导出**（会话 `69b03fab`，设计在 Orca 仓 `docs/superpowers/specs/2026-12-02-test-outcomes-across-runners-and-flaky-design.md`）：合同可选字段 `verification.intermittentChecks: "rerun-v1"`，缺省时字节不变。开启后，主仓 required check 红了就原样整条重跑 ≤2 次；通过当且仅当某次重跑 exit 0、失败测试都不归本 run 改动所有、且没碰测试支撑文件。归属从 git 读，**从不读 agent 报的 changedFiles**；run base 写在 `<runDir>/intermittent-check-base.json`。判为 flaky 不消耗 attempt；`verify.json` 只在有判定时带 `checkOutcomes`；额外仓、setup、saved-result 恢复路径不判定。`package.json` 的 `exports` 只有 `./package.json` 与 `./test-outcomes`，Orca 从 `ccloop/test-outcomes` 读测试结果，没有本地副本。
- **#493**（Batch 70）：codex 相位隔离发现私有 `CODEX_HOME/hooks.json` 或私有 `HOME/.codex/hooks.json` 时拒绝启动；链接进来的 `config.toml` 与其它 hook 来源另看。
- **模型目录探针上限 16 MiB**（会话 `dee8a34f`）：本机 `codex debug models` 输出 1,450,999 B（`model_catalog_json` 指向 magpie 目录），旧的 1 MiB 上限让每个 codex 阶段都起不来。现在 `PROBE_STDOUT_LIMIT = 16 MiB`，仍是硬上限。复核命令：`CODEX_HOME=<软链 auth.json+config.toml 的临时目录> codex debug models | wc -c`。

### 上一轮（2026-11-25，Orca 会话 `5d3d0c09`）—— #478 撞 live ceiling 的 run 带上续跑证据，续跑从被打断的阶段、同一个 attempt 接着做

- 设计在 Orca：`Orca/docs/superpowers/specs/2026-11-25-ceiling-stop-keeps-work-design.md`（独立审阅后修订，§9 记审阅与处理）；计划 `Orca/docs/superpowers/plans/2026-11-25-ceiling-stop-keeps-work.md`。本仓主题行 `feat(control): a resumable live-ceiling stop carries its continuation and resumes the interrupted phase in the same attempt (#478)`、`docs(spec): a resumable live-ceiling stop carries its continuation -- Correction (#478)`（Correction 追加在 `docs/superpowers/specs/2026-11-12-live-ceiling-design.md`）。
- **行为**：七个 ceiling 出口（attempt 前边界、plan 中途、execute 前边界、execute 中途无结果、partial execute 结果、完整 execute 结果／verify 前边界、verify 中途）在「可续跑」时仍以 `exhausted`＋`LIVE_CEILING_STOP_REASON`＋`liveCeilingStop` 结束，但 handoff packet 带 `allowanceContinuation {nextPhase, plan, execution, verification, state, usage}`（与 allowance park 同形），中途打断写事件 `ceiling_interrupted`（`<phase> in attempt N`），`enteredPhaseFiles` 去掉该阶段的文件 ⇒ candidate `missing:[]`。**partial 的 execute 结果 ⇒ `nextPhase:"execute"`**（`savedExecutionSchema` 不收 `completionStatus`），只有完整结果才到 verify；runner 造的可续跑 partial 现在以 `exhausted` 而不是 `failed` 结束（`failureCause` 不变）。
- **可续跑** = 非 recovery、protocol 4 带 `tokenPolicy`、单目录、`cause !== "task-cap"`、用量已知、`attemptsUsed ≥ 1`、`timeRemainingMs > 0`、无 handoff 请求；否则与改前逐字节相同。
- **续跑读者**（`materialize.ts` `savedCeilingStateSchema`）：无 `waitingCause`、`status:"exhausted"`；`tokenBudgetRemaining` 用真值（整数或 null，`known|unlimited`）；`attemptsRemaining ≥ 0`；`plan` 无 verification 只在 `{phase:"plan",at:"mid-call"}` 且 attempt 1。续跑提示：中途打断的阶段经 live-note 通道带 `CEILING_RESUME_NOTE`。
- **attempt 不多扣（人本轮「有问题先按你的建议执行」下的控制器裁定，待人审）**：后继的 `inheritedUsage.attempts` 少继承一次，续跑以普通 1-attempt 授予跑同一个 attempt；`resumesAttempt` 在 `{phase:"plan",at:"boundary"}` 时为 0（那是新 attempt）。Orca 侧对应实现见 Orca handoff。
- **判据**：`tests/controller/ceilingContinuation.test.ts`（25）＋`tests/control/ceilingContinuationWorker.test.ts`（1）；在旧码上 17 红／9 绿（9 绿＝8 条回归护栏＋attempt commit 一条）；17 个变异各只打红自己（变异在会话 scratchpad 的 clone 里）。未改写既有判据。
- **门（现测）**：`npm run build` RC 0；`npm test`（改动部分，112 文件）在 load≈190 时 18 红／5 文件，五个文件各单跑过；`savedResultRecovery.native.test.ts` 对负载敏感：同一套 `node_modules` 的 A/B 克隆里，**未改动的 main 在 load 78 时红 7 条，分支在 load 46 时红 1 条，低负载下两边都 28/28** ⇒ 判负载（症状：worker 7.5 s 内未封存退出 → 收尾 `ENOTEMPTY`）。`npm test -- --rerun-failed` 在本仓不存在（vitest 拒绝该选项），手动逐文件重跑。
- **登记未修**：plan 在最后一个 attempt（N ≥ 2）中途被打断没有会被其变异打红的判据；从一次拒绝续来的 run 在 attempt 1 的 plan 中途被打断时只带继承的 `recentFailures`、不带证据原文；真 codex 付费验收见 Orca handoff。

### 2026-11-13 → 11-25 凌晨各轮仍成立的结论（2026-11-25 会话 `5d3d0c09` 压缩；过程原文按文首方法取回）

- **测试分档**：`npm test`＝改动部分（`scripts/test-affected.mjs`），`npm run test:full`＝全量（红时自动跑 `check-known-reds`）。
- **#465**：codex MCP 名单缺失时重读一次再拒，拒绝原因不再被吞；真 codex 付费复测未跑。
- **#369 live ceiling tick**：配置了 ceiling 时每阶段 1 s `setInterval` 用同一谓词检查，完全静默的 provider 也能在约 1 s 内被停；未配置时逐字节不变。
- **#397**：转录每个完整行一次 `writeSync`（256 KiB 与 close 时 flush），`finish()` 后到达的 chunk 不落盘（登记）。
- **去复制 P1（Orca #363 #366）**：一切由 envelope `work.attemptDelivery:"ref-v1"` 开关（只 protocol 4、与 `mode` 互斥）；尝试结束记成 commit（临时 index，未跟踪文件也在内）；`attempt.base` 是 `attempt^`；agent 自己在 worktree 提交过的 run 可续跑、不可按 saved-result 恢复；续跑读 Orca snapshot v2；`features.attemptRef:"v1"`。
- **omp 启动隔离（Orca #369 a、#375）**：按次 `--config` 覆盖、不改 profile；非 408/429 的 4xx 20 s 宽限后 `provider-error`；omp 404＝`model-unavailable`。
- **#347／#349**：执行答案被拒细分 `narration-only`／`execution-not-json`／`execution-shape`；codex 会话删除失败只记录并重试一次，不判阶段失败（删除带 `-c model_catalog_json=<abs>`）。
- **#320**：转录行后追加 `ccloop.line-observed` 接收时间标记。
- **J 轮（Orca follow-up J）**：单次调用允许前言消息；死持有者的 `accepted.lock` 可回收（无身份旧锁要手删）；从未认领的 launch 报 `never-claimed` 并可重发 accept；`dist/build-info.json` 记构建 commit；provider 不服务模型 ⇒ `model-unavailable`；每模型原始用量明细与 usage event 的 `phase`。挂账：`stalledCauseAndFloor`、`updates.test.ts` 等在负载下名单外红（单跑绿）是否进 `check-known-reds` 归人；备份分支 `j-backup-before-reword` 要 `branch -D`（归人）。
- **登记**：live ceiling 被调低后只在下一次观测或阶段边界比较（tick 已缓解完全静默的情况）。

### I、G、E 轮与 #225 轮的结论（I 轮于 2026-11-13 Orca 会话 `c8b75eac` 压入：已推、Orca 已 repin；G／E／#225 轮 2026-11-13 Orca 会话 `7e164691` 压入；过程原文按文首的 `git show <那一笔>^:docs/handoff/handoff.md` 取回）

- **I 轮**（Orca 会话 `d467cbd2`）：#262 时间预算只算干活时间（空档超过 `IDLE_CHARGE_LIMIT_MS = 120 s` 的部分不计；setup、检查、ccloop 自己的工作全计；协议不变、`used.activeMs` 只改含义）；#273 复审修复（candidate 写后死掉也报 `worker`、`settle-lost-worker` 处理已封存未证停、**worker 写下的 candidate 永远保留为结果**、`ps lstart` 按 UTC、settle 重跑补记未知用量）；saved-result 校验认 handoff 目录（G 轮 `afb9a51` 起的真回归，runtime 与校验共用 `codexHandoffArgs`／`ompHandoffArgs`）。I 轮的可逆决定人已「同意」（Orca 会话 `c8b75eac`）。

- **G 轮**：#252 转录列表带每次调用的 `startedAt`；#116 已存结果恢复接受 Orca 显式的 observed-floor 结算；#122 provider 拒 `--output-schema` 时那次调用以 prompt 模式再发一次（旁写 `structured-output-fallback.json`，**未报给 Orca**）；#262 execute 超时保留 stall 原因、codex 有回合用量时写 `usage-lower-bound.json`；**实时上限**：v4 信封可带 `liveCeiling {protocol:1,revision,tokens,cause}`（work 授予 tokens 为 null、无 mode），控制方法 `live-ceiling` 写 `control/live-ceiling.json`（0600、revision 递增），worker 每 50 ms 重读，claude／omp 调用中途停、codex 在回合之间停，停下 `exhausted`＋`RunState.liveCeilingStop`，collect 顶层给 `liveCeilingStop`（spec `docs/superpowers/specs/2026-11-12-live-ceiling-design.md`）；**handoff 与 Live 笔记**：`work.handoff {inputDir,outputDir}`（accept 校验、与 mode 互斥），plan／execute 读、execute 末写 `handoff.md`／`summary.md`，claude／omp 两个 `--add-dir`、codex 只在 execute 加 outputDir；Live 笔记由 Orca 写 `<sourceDir>/live-notes.json`、阶段开始取未确认的、写 `run/live-notes-delivered.json`；collect 顶层 `handoffFiles`、`liveNotes` 只在触发条件存在时出现；假 claude 认 `--add-dir`。#193 只量未改（events／transcript 两份都有人读）。没做：上限对 spend cap 的联动、单次调用与 reconcile 的上限。
- **E 轮 #249**：`decodePhase` 两个 catch 抛出带 `observedTokens: outcome.stream.turnUsage.value()` 的错误 ⇒ 流里有 `error` 行但后面有成功 `turn.completed` 的阶段仍记已完成回合的用量（阶段照样失败、分类不变）；调用自己的 `outcome.json` 仍 `observedTokens:null`；`savedResultRecovery.ts` 对这种流仍拒 `codex-event-error`。判据 `tests/runtime/codex/usageAfterErrorRow.test.ts`。
- **#225（人裁 R4「同意软上限」）**：claude／omp 阶段内观测用量超过 `ceil(阶段前剩余 × 1.2)`（`LIVE_TOKEN_THRESHOLD_FACTOR`，非合同字段）⇒ 走与超时相同的 abort，以 `exhausted`／`budget-exhausted` 收尾、记观测下界；codex 不动（只在 `turn.completed` 报用量）。人 2026-11-11 审过两处实现决定「同意」：受 `group`／`spend-cap` allowance 约束的 run 不停；omp 因预算被停时直接记观测 token、不再写 `usage-lower-bound.json`。spec `docs/superpowers/specs/2026-11-10-live-token-threshold-design.md`。诚实边界：阶段内自带重试会把计数归零；single call 不在范围。

### 2026-10-24 → 11-10 各轮仍成立的结论（2026-12-02 Orca 会话 `69b03fab` 压缩；过程原文取本压缩提交的父提交）

> 压掉的是这些轮的过程（门的条数、变异清单、推送／repin 请求、清理记录）：各轮都已合入、已推，Orca 此后已多次 repin（2026-12-02 `ls-remote` 现核远端 main 含下列各主题行）。原文：`git show <本压缩提交>^:docs/handoff/handoff.md`。日期是结论被记下的日期，不是现测。

- **零用量正向事实（#215／#210，人裁选 A；2026-11-10）**：终态失败原因可选 `usageKnownZero:true`，只在 `observedTokensOf` 证明为 0 时写（`neverStarted` 与 429 `before-work`；`rate-limit-after-item` 不写）；collect strict schema 与 `RunFailureCauseV1` 同步。Orca 结算「已证明为零」只认它。
- **#206 prompt-mode exhausted**：`initializedBase`／`resolvedSourceBase` 的初始化条件含 `exhaustedCompletionCapture`（此前 prompt-mode codex 拿 null base ⇒ `saved-result-capture-authority-invalid`）。
- **#223 stop-proof 去重**（主题行 `fix(control): the same stopped execution set keeps one stop-proof artifact`）：`proveStopped` 仍每次两轮真实探测；证据字节去掉 `probedAt`、只含稳定身份（executionId、generation、graceMs、注册进程含 `registeredAt`）⇒ 同一停机状态同一内容地址；已存在且哈希已验证则不替换（`atomicCreatePrivateFile` 的 `link()`，目录 mtime 不变，避免 Orca 并行归档判 `changed:control/evidence`）。**诚实边界**：跨文件系统 hard-link 失败会抛错（故意不降级为覆盖，那会恢复本 bug）；没在真实面板长期 held run 上重放 #223 的 853 份现场。Orca 读取器只校验 proof 四个身份键 `{executionId,generation,isolated,source}`，不解析 body。
- **#158 OMP 坏 final 的只验证来源**（主题行 `feat(recovery): an omp execute whose final is malformed keeps a verification-only source (#158)`）：合同可选 `verification.commandChecksDecideGoal`（仅 command verifier／单仓／无 setup）是**作者声明**；有它且 OMP execute 干净退出而严格解码失败时，生产者在租约内取证并在清理前绑定真实发布 ref／sha／tree／parent，写胶囊 `ccloop-execution-without-final-v1`（**无 execution、taskResult、decisions、`normalizedExecutionHash`**）。消费端 `recoveryOf` 新支 `{…, kind:"verification-only-v1"}`、source package `authorityKind` 为 `execution-without-final-v1`；读取时核验 bundle 与每个投影文件，**只跑合同声明的 command checks**（不调 provider verify）；成功候选 `verificationOnly:true`、`missing:[]`；重启不重复跑已完成的检查。严格解码器与旧 Codex format-failure 拒绝路径未改。Orca 跨仓验收 V11 通过。未 opt-in 的 OMP 坏 final 仍不可恢复。
- **Claude execute 走共用严格解码**（主题行 `fix(claude): an execute answer passes the shared strict result decoder`，2026-11-08）：先剥 runner 记账键（`tokenUsage`／`usageEvidence`／`modelUsage`／`partialOrigin`）再 `normalizeExecutionFinal`（与 OMP 同一解码器；Codex 先 wire schema 再同一解码）；扁平 `taskResult`、多义或隐藏的最终消息 ⇒ `claude-result-invalid`（带观测用量）；停止后回写的 partial 走同一解码。
- **exhausted 来源恢复**（主题行 `feat(recovery): a successful execute the budget gate stopped keeps a verified completion source` 一族＋其配对修复，2026-11-07）：post-execute 预算门（`runLoop.ts` 的 `hasBudgetExceeded` 之后、`persistTerminalState` 之前）在 worktree 还在时写 `<runDir>/saved-result/exhausted-candidate.json`（完整正常退出、唯一严格解码、plan 解码一致、用量观测、未进 verify、临时 index `write-tree`）；清理路径里唯一的 `publishAttemptCommit` 之后把 `{sha,base,ref}` 绑回；读侧派生 `ccloop-execution-complete-before-verification-v1`（要求 `exhausted`＋预算原因、`proveStopped` 成立、ref／tree／parent 对上）；**租约结束后不写任何东西**，胶囊确定性重算，`stop` 只带 `executionId/generation/isolated`。配对要点：`control/worker.ts` 在封存前追加第 3 条机械 handoff 事件，`finalizeExhaustedCandidate` 在租约内补最终 ledger、handoff 证据副本与 highWater，`deriveExhaustedCapsule` 拒绝未补齐的候选；读取不变量 `ledger.nextSeq=highWater+1` 且事件数＝highWater **没有放宽**；追加额度后新 verifier runtime 只在资金证明后精确等于 fresh grant（来源胶囊仍按旧上限严格校验）；恢复取 bundle 里核验过的 ref（真实是 `refs/ccloop/run/attempts/1`）；索引按验证过的发布提交树生成、逐文件核对；index 解析按 NUL 分隔（含换行的文件名）。Orca 用 pin 克隆跑通配对 `V10`（新 run 零 plan/execute、只 verify 一次并 settled）；边界记在 Orca spec `2026-11-07-verify-only-work-top-up-design.md` Correction 2。**诚实边界**：OMP 成功执行只有代码路径、无真 OMP 回归；partial、超时无结果、handoff、allowance parking 按设计排除；**历史没有胶囊的 exhausted run 仍不可恢复**；资金／会计检查未松。
- **D2 `pathPolicyMisses`**（主题行 `feat(control): report Git-observed allowlist misses in collect`）：allowlist `blocked_waiting_human` 的 collect 可选顶层 `pathPolicyMisses` 一次列全；主仓只信 Git 实测，额外仓给 repo key；denylist／文件数／不可观测／超 128 项不发授权证据；protocol-3/4 terminal 投影不带新键。Orca retry 只按这些结构化路径扩合同（`Orca/docs/superpowers/specs/2026-11-06-observed-path-retry-design.md`）。
- **O19**（主题行 `fix(control): recover phase-isolated saved results after approximate settlement`）：已存结果读取器核对真实 Codex phase-isolation、MCP／model catalog 与合同 toolRules 参数，兼容旧 execute schema 与当前 wire schema；`rawExecutionTokens:null` 只表示原始完成事件缺用量或报零，损坏的正数用量拒绝。完整恢复要 Orca 的 `approximate-floor` marker＋`{principal:"orca-auto",client:"panel",verb:"settle-approximate-usage"}` 收据，人的剩余额度收据不能代替。预算来源 `model` 由夹具模拟，非生产估算器验收。
- **近似下界收据**（主题行 `feat(control): an orca-auto receipt backs an approximate-floor marker under a finite ceiling (Orca soft loop settlement)`；计划 `docs/superpowers/plans/2026-11-06-soft-loop-approximate-floor-receipt.md`）：marker 多 `approximate-floor`（principal 只能 `orca-auto`）；work 上限为 null ⇒ `saved-result-settlement-invalid`（人裁 Q6）；`reservationDisposition` 仍只认 `committed|released`（Q5）。spec 的 C3 变异（只比 principal 不比 verb）**打不红**（结果 method 检查已挡住，两条都删才红，记在计划里）。**登记**：中断前任路径（共用 `validateAccounting`）也接受 approximate-floor；Orca 按 Q7 从不给恢复 run 写它，没加护栏、没判据（控制器裁定，可逆）。
- **单次调用 `failureCause`**（主题行 `feat(single-call): a failed codex or claude single call records its classified failureCause`）：codex／claude 失败记录带可选 `failureCause`（与 loop 同一分类）；omp 不带、字节不变；aborted／output-invalid 不带。Orca 额度探针靠它认 quota。completed 的 claude 单次调用不留 signals 文件（W5 零写入不变）。
- **OMP 答案形状与诊断（#123、#121、#122、#138，2026-11-05／06）**：OMP execute 系统提示写出完整答案形状（`taskResult` 嵌套）；三种 kind 共用的执行提示改了两句（`taskResult` 嵌套；change-nothing 决定的 undo 按文件点名被拒的改动），金样 fixture `tests/fixtures/toolRules/executorPromptGolden.ts`（`golden-2a2ae53` 文件一字未动）；codex MCP 探针原因进拒绝文本；OMP 格式失败的 zod 问题进 `failureCause.detail`（≤512 B），并写 `<runDir>/execute-format-failure.json`（attempt refs、base、问题）；导出 `attemptRefNames()`。codex 隔离 spawn 都带 `-c model_catalog_json=<abs>`（相对路径按 CODEX_HOME 解析，引用文件缺失按名拒）。codex 安装可选 `structuredOutput: "schema"|"prompt"`（缺省字节不变；prompt 模式不传 `--output-schema`、schema 进提示、**不捕获已存结果**、不进 `agentConfigHash`；无付费验收）。**登记未修**：诊断文件不含 attempt commit SHA（人「同意」不改）；多仓 `dirs[]` 的 refs 不列；换 prompt 模式后旧 capsule 会在 provider 处响亮失败；其它相对路径配置键不处理。
- **task setup（`context.setupCommands`，2026-11-04／05；计划 `docs/superpowers/plans/2026-11-04-task-setup-ccloop.md`，As built 在文末；Orca spec `2026-11-04-task-setup-and-check-retry-design.md` §4.4、§10）**：1–8 条、无默认、缺省字节不变，与 `additionalRepos` 同时出现即拒；每个 attempt 在 agent 首阶段前跑（`sh -lc`、stdin 关、自己的进程组并注册、命令结束 SIGKILL 组、退出后最多 2 s drain、日志 `attempts/<n>/setup-<i>.log` 16 MiB 帽、`setup-<i>/process.json` 供 reap）；前后指纹比较，改了非忽略文件即失败；失败 ⇒ `failed`＋`setup-failed`／phase `setup`／detail `<cmd> exit=|signal=|timeout|changed:|error=`（512 B），不重试；被剩余时间截断 ⇒ `exhausted`；时长计入剩余时间；每次跑过写 `attempt-N-setup` 用量观测（`setup-ended-attempt-v1`）；setup 中／后的 handoff 走 handoff 边界；带 setup 的已存结果恢复拒（`control-setup-recovery-unsupported`，eligibility 报 unavailable）；带 setup 时结果仓库从活 worktree 复制跳过 git 忽略路径。结论在 shell 退出那一刻定（限时计时器落在 2 s 收尾里不再把 exit 0 判成 timeout），收尾截断时日志写 `SETUP_DRAIN_CUT_MARKER`（主题行 `fix(setup): the verdict is taken at the shell's exit, and a cut drain is marked in the log`）。**登记未修**：剩余时间截断时 stop reason 一律 budget 措辞；refused-registration catch 里写 outcome 失败会盖住拒因。
- **quota 的 `detail` 有 Orca 读者**（2026-11-05）：Orca failover 复用 `failureCause: "quota"` 并从 `detail`（CLI 自己的报错文本）读重置时间（`try again at Oct 22nd, 2026 2:13 PM`／`try again at 16:12`）。**改 codex/claude 的 quota 行或 `detail` 截断规则前先同步 Orca**（`src/control/quotaRest.ts`）。
- **OMP `changedFiles` 以 git 为准（Orca #111、#116，2026-11-01）**：`OmpAdapter.execute` 不再因 `changedFiles` 与 git 不符判 `omp-changed-files-mismatch`，返回 `observedChangedPaths`，差异写 `<runDir>/changed-files-difference.json`（`runLoop` 用这个列表判路径策略与 verifier 主目标，只放松比对会让漏报文件绕过黑名单）。collect 顶层可选 `usageLowerBound:{tokens}`（`src/control/usageLowerBound.ts`，累加各调用 `usage-lower-bound.json`，坏文件不让 collect 失败），只展示、不记账。无真 OMP 付费验收。
- **socket 结算收据（2026-10-29）**：`receiptSchema` 中 Web 行按 `principal` 对，其它行（如 Orca `orca task settle-usage` 的 `client cli`／`principal agent:cli`）按可选 `personPrincipal` 对；Web 收据字节不变。
- **被中止的单次调用保留下界（Orca review m5，2026-10-28）**：被 handoff 请求中止的单调用，记录里照样带适配器给的 `usageLowerBound`，work 用量仍 null；人裁保留（Orca spec `2026-10-27-single-call-unknown-usage-settlement-design.md` §11 更正）。判据 W10 在 `tests/control/singleCall.test.ts`；工作树没 `npm run build` 时该文件 5 条假红（`dist/` 缺失）。
- **#62 `omp-stalled`（2026-10-28）**：omp 自己的流 watchdog 退出命名为 `omp-stalled`，单次调用记录带用量下界（主题行 `fix(omp): name omp's own stream watchdog exit omp-stalled and carry the usage lower bound in the single-call record`）。
- **codex strict 单调用投影**（主题行 `fix(codex): project a caller's schema into the strict dialect before the wire` 与 `fix(codex): the strict fold follows every branch the projection closed…` 一族，2026-10-26／27）：provider 只收 strict 方言 ⇒ 只在线上投影（可选键变必填可空、嵌套对象封闭），答案按调用方 schema 折回（可选键 null 视作缺键；`output` 与 Orca 校验的 artifact 保持调用方形状；请求自带 schema 对象不被改写——Orca 要对它取哈希）；投影与回折读同一份展平的 `anyOf` 分支；`admitsNull` 按 JSON Schema 语义；两个对象分支或两个数组分支的 `anyOf`、`prefixItems`、`if/then/else`、`dependent*`、`unevaluated*`、与 properties 并列的 `anyOf`、`required` 无对应 property、自由 `additionalProperties` 记录、`oneOf`、`$ref` 等在读 catalog 与 spawn 前以 `codex-single-call-schema-unsupported` 拒（ask kind 的候选 map 即此类）。当时 Orca 12 个单调用 schema 投影后 sha256 与改前逐个相同。
- **omp fold 与 plan 工具（#60，2026-10-27；spec `docs/superpowers/specs/2026-10-27-plan-phase-tools-design.md`）**：single call 的空停续跑照 phase fold 只记 token 不记消息（不再算第二个请求）；`ompPhaseTools(phase)` 一份名单喂 `--tools`、fold 与 plan 提示；plan 只有 read／grep／glob，plan 里调缺的工具 ⇒ `failureCause: tool-rule-violated`（detail 带工具名与 `args.path`），**不重试**——复用已有 cause 是因为 Orca 面板把名单外 cause 显示成 unknown；`src/runtime/failureCause.ts` 有 ERRATUM，工具规则 spec 有 Correction 节。
- **omp 空停续跑与 perf L7（2026-10-26；计划 `docs/superpowers/plans/2026-10-26-omp-empty-stop-and-perf-l7.md`）**：omp 18.10.1 把只有无签名 thinking 的 `stop` 当空停、丢掉后重试并再发 `agent_start`；`OmpPhaseFold` 只在「`stop` 且有可行动内容」置 `ended`（签名 thinking 也算），答案后的第二答案／工具／第二终态仍拒。Node 24 下 `--max-old-space-size=64` 单独时 `heap_size_limit` 仍 256 MB，被测 spawn 加 `--max-semi-space-size=1`，阈值 32 MiB 不动。
- **实时转录**（Orca spec `docs/superpowers/specs/2026-10-23-live-transcript-design.md` §10.2–§12；计划 `docs/superpowers/plans/2026-10-24-live-transcript-ccloop.md`）：每次调用一份 `transcript.jsonl`（0600；claude 由 runner 经 `CCLOOP_CLAUDE_TRANSCRIPT_PATH` 写，不记 `content_block_delta`；>10 MiB 行留 `ccloop.line-dropped`）；transcript 128 MiB 截到整行＋`ccloop.transcript-truncated`（先写标记再 ftruncate）；`events.jsonl` 16 MiB 只停记录；codex/omp stdout 1 GiB ⇒ `output-limit`（人裁 O5 硬上限）；全部解码按行 fold（0x0A 切行，跨块多字节安全）；collect 顶层 `transcripts`、features `transcripts:"v1"`；`work.operatorNote`（只进 plan/execute，`verify-saved-result` 时拒）。
- **多仓 run**（Orca spec `2026-10-24-multi-dir-projects-design.md` §11；计划 `docs/superpowers/plans/2026-10-24-multi-repo-ccloop.md`）：契约 `context.repoKey`／`additionalRepos`、envelope `work.additionalRepos`、collect `dirs[]{key,resultRepo,changedPaths,attemptSha}`，缺省时逐字节不变；人确认 P1–P7、M9（`extra-repo-head-moved` 保持人闸 `blocked_waiting_human`）；真跑验收当时只开放 codex。
- **真 codex strict wire schema 验收已通过**（2026-10-24／26，gpt-6-luna，带 `debug.located`＋`flow`：provider 接受、三阶段 completed）。
- **每契约工具规则**（spec `docs/superpowers/specs/2026-10-22-per-contract-tool-rules-design.md`）：契约可选 `executionPolicy.toolRules`；缺省时 argv／prompt／collect 与 `2a2ae53` 逐字节相同（goldens `tests/fixtures/toolRules/golden-2a2ae53/`）；每条规则回报 `enforced|detected|recorded-only|refused`，写 `run/tool-rules.json`（0600），collect 顶层 `toolRules`。claude 前缀 `Bash(<v> *)`；codex `network:false` ⇒ execute `-c sandbox_workspace_write.network_access=false`＋每阶段 `-c web_search="disabled"`、`-c features.apps=false`；omp 执行后检查（含 `write`/`edit` 到 `xd:` 路径）⇒ `tool-rule-violated`（终止、不重试）。人的 claude 安装是 `bypassPermissions` ⇒ 本机 claude 的 `commands-closed` 恒为 `recorded-only`（人裁「不要改」）。**登记未修**：M2 报告在 worker 开始时读一次 `config.toml`、执行时每阶段再读；M7 omp 输出超限后违规以 output-limit 收尾（仍 failed）。
- **`debug.located` 与不透明 `flow`**（spec `2026-10-22-debug-located-design.md`、`2026-10-22-flow-answer-key-design.md`）：codex wire `debug` 加可空 `located`，`debug`/`flow` 内嵌对象的 null 成员剥掉；`flow` 照 `debug` 不透明携带，codex wire 形状封闭、**不含 `candidates`** ⇒ codex 跑时 Orca 回退到模型候选；claude execute argv 必然多 `"flow":{}`。
- **2026-10-21 一轮（Orca 会话 `9ec98639`）**：
  - verifier 看到检查结果＋上次失败带给重试＋首次必需检查失败重试一次（spec `docs/superpowers/specs/2026-10-20-verifier-sees-checks-and-last-failure-design.md`，§13 as-built 优先；人选 (b)：只在 lineage 第 1 次 attempt 且非恢复路径 `safeToRetry: true`）。
  - **`verifySavedResult`「r1 command interruption」是真缺陷，已修**（主题行 `fix(recovery): a saved-result check's group answering kill() with EPERM is gone, not a failed check`）：macOS 对「成员已退出、尚未回收」的进程组 `kill()` 回 EPERM 不是 ESRCH。
  - `declaredContextWindow`（spec `2026-10-21-declared-context-window-design.md`）：codex／omp 安装可声明，只在目录读到了却没给窗口时生效，`contextWindowSource: "installation-declared"`；不进 `agentConfigHash`。
  - 失败原因与瞬时重试（spec `2026-10-21-failure-causes-and-transient-retries-design.md`）：12 个 `failureCause`（collect 顶层可选 `{cause, phase, retries, detail}`，protocol-4 terminal 剥掉）；`rate-limited`／`provider-5xx`／`network`／`stalled` 阶段内最多重试 3 次（30／60／120 s，时限＝`min(installation.timeoutMs, perAttemptTimeoutMs, timeRemainingMs)`），claude 只在 `workObserved===false` 时重试；重试 token 求和记账（成功阶段另记 `retry-usage.json`）；codex 429 仍只认 before-work。
  - 活动 watchdog（spec `2026-10-21-activity-watchdog-design.md`）：每安装 `idleTimeoutMs`（缺省 600000，`null` 关，不进 `agentConfigHash`）；有工具在跑时暂停空闲计时，最多 3×；空闲停 ⇒ `stalled`，claude 改过文件后的 partial ⇒ `failed`＋`stalled`；新检测安装墙钟 2 h（已有安装不改，仍 30 min）。
  - `priorFailures`（spec `2026-10-21-prior-failures-start-input-design.md`）：loop work 可选 1–3 条（最旧在前；`{runId, rejectCategory ≤200 B, failingCommand ≤4096 B|null, evidence 1–16×≤4096 B|null, failureCause? ≤64 B}`，UTF-8 字节 refine），只在本次 run 还没有自己的失败时进 plan／execute，verify 永不；与 `verify-saved-result` 互斥；不传时 envelope 逐字节不变。
  - ⚠️ 本仓 agents 表解析是 strict：旧 pin 见到未知字段（如 `idleTimeoutMs`／`declaredContextWindow`）会拒整张表 ⇒ 往 `~/.orca/agents.json` 加新键前确认 Orca 的 pin 已认识它。
  - **残余（2026-10-21 记，未复核）**：claude 额度／溢出措辞与 codex 非 429 行只来自二进制字符串、无真样本；codex 上下文溢出、omp provider 报错无样本（归 `unknown`）；阶段被重试过的 attempt 不能走 saved-result 恢复（接受的损失）；codex `xhigh` 推理的静默时长未量；未测 runner「errorText 只取带类型错误的那条消息」、omp 空闲停、plan 卡一次后重试成功；`priorFailures` 的崩溃原地恢复测试不做（`resumeLoop` 拒 Orca 控制 run）。
  - **登记未修（2026-10-21 记）**：`CodexAdapter.execute` 在 abort 时只重抛 `codex-skills-*`；`runCodexPhase.ts:86` 把 ESRCH 以外的 kill 错误映射成 `io-error`（**疑似** `io-error` 断言形状候选的成因，同 EPERM 机制；行号当时测）；主仓 prunable 工作树 `…/ccloop-cli-scripted-*/worktrees/attempt-1`（`worktree prune` 归人）。
- **负载下全套当门不可靠**（2026-10-21 起多轮观测）：`savedResultRecovery.native`（`ENOTEMPTY`）、`runCodexPhase`「timeout vs output-limit」、`ompPhase`（「stopped phase's completed-message tokens」「reaps a TERM-ignoring grandchild」）、`phasesCompleted`、`updates.test.ts` 超时在未改动的 main 上同样会红——红了先和未改动 main 交错对比。名单外 n＝1 形状（未豁免）：`runSetupCommands`「a command over its time limit is killed」、`codexWatchdog`「double-space start identities」、`abortedUsage`「expected null to be a CodexPhaseAborted」、`multiRepoPathPolicy`「reports an extra-repository-only miss after a blocked run is persisted and collected again」（`control-path-invalid`，2026-11-07 在未改动副本上单跑同样红）。`ompPhase` 那条是否进 `check-known-reds` 未定（归人）。
- **这些轮里人授权改写过的既有判据**（D6 的提示金样、实时转录、`debug.located`／`flow`、10-21 一轮等）逐条记在各自提交里；带文件行号的清单在本压缩提交的父提交原文中。

### 已在 main 的能力（各轮都已由人合推；细节按主题行 `git log --grep` 取）

- **agent catalog 文件缓存**：`$CCLOOP_CACHE_DIR`（缺省 `~/.cache/ccloop`），0700／0600，键含二进制与配置 stamp，30 分钟，版本号也缓存；检测、`agents validate`、`updates.ts` 版本探测与 Apply 复核**按设计保持实时**。探测进调用方时限与 abort、失败报阶段。`control models`／`agents models [--refresh]`。
- **codex single call**（`singleCallExecution: "v1-soft"`、窗口取 `codex debug models`）：每个安装键复用一对私有 `HOME`／`CODEX_HOME`（`<cache>/codex-home/<sha256>/`，软链 `~/.codex/{auth.json,config.toml}`；私有目录是软链即拒；**从不删正规凭据**，挪成 `<名>.displaced-<ms>`）；`error` item 当诊断（其余未知 item fail closed）；MCP 按名 `-c mcp_servers.<名>.enabled=false`（`mcp_servers={}` 无效；未定义或带引号的名字让配置加载失败）、**名单在同一隔离下列**；其余默认开的工具 flag 按已装 `features list` 关、另加 `notify=[]`。登记：Orca spec `2026-10-15-every-agent-requirement-chain-design.md` §11.1（§12 预登记阶段隔离为第三个写入方）与 `src/agents/codexIsolation.ts` 注释。
- **claude 的 execute／verify 只放行契约点名的必需检查**（主题行 `fix(claude): execute and verify allow exactly the contract's required checks`，Orca 会话 `3d229487`）：`--permission-mode acceptEdits` 在 `-p` 下拒任何非只读 Bash（实测 `node check-median.js` 被拒，verify 以 `required_check_not_run` 否决，而 ccloop 自己跑的检查是过的）⇒ 每条必需检查一条精确 `Bash(<cmd>)`，放在 `--model` 之前（列表选项会吞掉后面的 prompt）；空、含 `*`／括号／反斜杠／控制字符、首尾空白的不放行并记 `outcome.json` `requiredChecksNotAllowed`；复合命令（`&&`、`|`）claude 会拆开逐段匹配 ⇒ 精确规则永远匹配不上，仍跑不了；plan 不放行。依据：code.claude.com permissions／headless 文档＋claude 2.1.304 二进制。真 claude 付费一次 $0.0412702 证实；Orca 验收 `--scenario decision` 用这笔的 build 全绿（$0.3652988）。判据改写：`tests/runtime/claude/claudeSkillPluginDir.test.ts` 的 `goldenArgv` 加 `allowArgs`（人授权）。（verifier 原来不知道 ccloop 自己的检查已过——已由「verifier 看到检查结果」那一轮解决。）
- **execute 答案可带 `decisions`／`debug`**（spec `docs/superpowers/specs/2026-10-20-reported-decisions-and-debug-design.md`，**§10 as-built 更正优先**；首笔主题行 `feat(runtime): every kind's execute answer may carry decisions and debug, opaquely`，Orca 会话 `3831d12f`，2026-10-20，**未 push**）：执行提示要 agent 报少而重要、分级（major／minor）的决定，`undo.how` 不靠 `git revert`，`debug` 只在任务要求时报；三种 kind **不透明携带**（坏内容不让 run 失败；扫描器把 `taskResult`／`decisions`／`debug` 当不透明子树）；codex wire schema 两字段必填可空（`anyOf`，仍 2×2）；共用一步删掉 null／空 `debug`（没报时字节不变、saved-result 哈希不变）；单值 64 KiB 上限；verifier 看不见它们；`control collect` 在有候选时带回候选那次 attempt 保留副本里的值（按内容哈希找）。fake：codex／claude 新 `reported` 模式，omp 读 `<marker>.reported.json`，默认模式与参数约定不变。改过的既有判据只有 `tests/runtime/claude/claudeSkillPluginDir.test.ts:31` 的 argv 金样（加两个可选属性，人授权，Orca 会话 `3831d12f`）。登记：collect 每次轮询多读一遍 execution.json、非 ENOENT 读错让 collect 失败、普通 handoff 续跑的前任决定落不了地。
- **`control` 读 stdin 整块解码**（主题行 `fix(control): decode control stdin once over all bytes`，Orca 会话 `f3a75a90`，2026-10-19，人已推）：原来逐块 `String(chunk)`，>64 KiB 的中文 prompt 在管道块边界切开多字节字符 ⇒ U+FFFD ⇒ `promptSha256` 与 Orca 必然不一致（Orca 外部反馈 #80，重试无效）。判据在 `tests/control/command.test.ts`（真 CLI、第 65536 字节落在 3 字节字符中间）。同形的逐块解码还在 `versionProbe.ts`、`updateReceipt.ts`、`verifySavedResult.ts` 的 wrapper、`materialize.ts`——输出短或不承载长文本，登记未改。
- **claude** 默认档窗口报 200000。**attempt 提交**不跑目标仓钩子（`ATTEMPT_IDENTITY` 加 `-c core.hooksPath=/dev/null`）。
- **OMP**：安装（只收绝对二进制）、每机模型发现与精确解析、更新保护、plan／execute／verify adapter（禁扩展；execute 拒 OMP 自行提交）；skill 注入走 `ompSkillsDir`（与 `skillPluginDir`／`codexSkillsDir` 互斥；**OMP 永远 `--no-skills`／`--no-extensions`**，ccloop 在私有 system prompt 末尾加 `<skills>` 清单）；single-call（上限与窗口**信 `omp models --json` 所选行**，含 omp 编的 128000/16384 默认值，人知情；spawn 前复核；`--config` 叠加关重试／回退／loop guard／advisor／压缩；解码 fail-closed；框架开销约 2047 token）；#58 诊断。设计在 Orca 仓（`2026-10-12-oh-my-pi-agent-integration-design.md`、`2026-10-13-omp-skill-injection-design.md`、`2026-10-14-omp-single-call-design.md`）。
- **Codex 429 退避**（spec `2026-10-13-codex-rate-limit-backoff-design.md`）：只认 `last status: 429`；零 item 的 `before-work` 阶段内退避 30/60/120 s，用尽 ⇒ `codex-rate-limited: <dir>`、用量记 0；`after-work` 不重试。**strict execute schema**（complete／partial × 有／无报告的严格候选）。

### 仍成立的结论与残余

- **真 codex 付费的发现**（gpt-6-luna、0.160.0，Orca 会话 `a852f96a`）：P1 失败因人的 `config.toml` 触发 `error` item 且 MCP 被启动；P1b 失败因名单在真 `~/.codex` 下列；P1c／P1d 通过（input 10811／10109）。**一行提示的框架开销 10109–11590 input token**（profile 值归人）。全程 `~/.codex` 凭据 0 字节差。
- **残余**：refresh token 经软链轮换未验（新 token 若 rename 进私有目录，下次被挪成 displaced 并重链旧文件 ⇒ 人 `codex login`）；keyring 存凭据 ⇒ fail closed；control worker 的 `ccloop-agent-catalog:` 日志无生产 sink；omp 旧 `config.yaml`／`PI_CONFIG_DIR` 不进键；`notify=[]` 是否真挡住 notify 程序未量；点号 MCP 名拒；lstat 与建链之间同用户 TOCTOU；两条 7500 ms 冷复核判据余量约 0.7–1 s；provider 层首 token 前重试关不掉；`omitMaxOutputTokens` 模型与 OpenRouter 不发上限。历史 spec／plan 里「claude 窗口 null」是 ERRATUM 候选（`docs/superpowers/specs/2026-09-24-g1-control-wire-contract-design.md:134,165-166`、`docs/superpowers/plans/2026-09-24-g1-capability-vocabulary.md:76,123,173,288,293`），未改。
- **known-reds 名单**：只加了 `codexAdapter`「outer watchdog kills…」；`verifySavedResult`「r1 command interruption…」已查清并修掉（EPERM，见「当前状态」）。**n＝1 断言形状候选**（未豁免，下次红先对照）：`phaseTimeoutUsage` codex「plan, execute and verify time out…」得 `codex-io-error`；`skillsController`「preserves plan skill cleanup failure across handoff-abort」`fixture marker missing`；`runCodexPhase`「kills a TERM-ignoring process…」`expected 'io-error' to be 'aborted'`；`runLoop.integration`「persists phase usage evidence…」。负载 flake 明细在 Orca `docs/handoff/known-load-flakes.md` 的 ccloop 段。
- **夹具**：`tests/setup/relocateCatalogCache.ts` 给每个测试文件一个空 `CODEX_HOME`（否则判据读到人的真 `~/.codex/config.toml`）；`tests/fixtures/fake-omp.mjs` 是可复用的 OMP 夹具。
- 外部反馈落在本仓的：#62 不采纳「加长退避」（被 `min(timeoutMs, timeRemainingMs)` 截断且占租约）；#50 不采纳「去 `--ephemeral`＋`resume --last`」。零成本探针：omp 18.10.1 对 `127.0.0.1` 也走 `HTTP_PROXY`，启动时探测本地 ollama（fake 上游要吃掉意外请求）。
- **人点名过的既有判据改写**（每条都在提交主题行或旁注 `Ruling:` 里，引用前去那一行看）：2026-10-13 两笔（`test(agents): rewrite the claude/codex-only kind criteria to include omp`、`test(omp): make two criteria independent of PATH's node and omp probe time`）；`ompUpdates`「preserves the unavailable reason…」超时 20 s；`ompSingleCall`「stops the call at the request's time limit…」；Orca 计划 E1–E5 与一揽子授权下的 `agentCatalog.test.ts:42`、`catalogProbe.test.ts:150,153`。**「按你的建议办」不是改判据的授权。**
- Qoder 钩子已从主仓移除（2026-10-15，人授权；Qoder 应用再启动可能重写）；本仓 `core.hooksPath` 未设。

---

## 仍然挂着的

| 挂账 | 现场 |
|---|---|
| **OMP 单次调用的答案质量** | 传输链路通过；estimate 同一别名多次「任务列两遍」；Orca 侧已加修复与一次重试（Orca §3.2） |
| **OMP 其余延期项** | 子代理、交互式审批桥、omp 的 saved-result 恢复；OMP skills 的**真 provider 验收**未做 |
| **`ClaudePhaseAborted` 历史交错（B4）** | 竞态与无效答案分支已修；精确历史交错**仍未证成** |
| **Codex 429** | 5xx 与其他措辞无样本未识别；可用 `gpt-6-luna` 真回归一次（付费，先问人） |
| **`capabilities` 计算化** | 人裁「分两步」的第二步，未设计。今天三个 kind 的 `requestBoundProof` 都恒 `null`（`src/agents/{claude,codex,omp}.ts`） |
| **codex 单次调用没有输出上限** | `"v1-soft"`：事后核对、不封顶 |
| **#193 流写两份** | 量过（G4）：两份都被读；合并成一份要改既有判据（io-error 行为），人点名 |
| **#122 退回 prompt 模式没报给 Orca** | 需要 Orca 的 strict collect 先收一个可选键（提议 `structuredOutputFallback`） |
| **低负载全绿门** | 至 2026-12-09 第八轮仍没见到：12-03 三次 `npm test` 在负载 120–190 下各红一条不同的超时；第七、八轮只红在已登记的负载 flake 上（`phasesCompleted`、`savedResultRecovery.native`），第八轮 `test:full` 在负载 50→96 下 11 文件／18 条时序和进程类红。下一次机器空闲时跑一次 `npm test`（以及发版前 `test:full`） |
| **Linux** | 整套历史上红 5 条；之后只在临时 VM 跑过 `/usr/bin/flock` 两进程串行；**整套未在 Linux 再跑** |

---

---

## 本仓规则的补充（CLAUDE.md 没写、但仍有效）

- **改既有判据前先想「能不能只加不改」**（人裁 119 就是这么绕开改判据的）；**跨 Task 的红证要在两个 Task 都落地后真的重跑一次**。
- ERRATUM **优先放在整个注释块末尾**；**点名，不要计数**（曾写「三格中的两格」，实测三格全部）。
- 删副本前做「副本判据文件 vs 工作树判据文件」字节比对。
- 改代码／注释按**整行锚点 ＋ 断言命中数 == 1 否则退出**；子串 replace 会在句中切开段落。
- 人裁 125 引用时引它本身（人主动开例，不是人裁 100 的适用）；人裁 100 的收口条件是「连续两轮 0 Critical 且 Important 全是文字准确性」，人主动指名要审时不适用。
- skill 与 CLAUDE.md 冲突时 CLAUDE.md 优先；`executing-plans` 要隔离 worktree，但删 worktree 需人授权。

## 方法论（历轮攒下的，压缩保留）

1. *** **一条判据在被【看到】打红之前，它不是判据。** *** 每新增一个分支，点名删掉【它自己】的那条变异并确认看见红；
   「没跑过的那条变异」不是证据，评审员也发现不了它。**代码改了以后，之前跑过的变异要重跑。**
2. **「红在哪条断言」不可靠** —— 前面的断言（甚至 strict schema）会先短路；要量 `toEqual` 本身就单独打它的变异。
3. **断言的【位置】和文字一样承重**：排在被测调用之前、读回测试自己刚写的值的断言永远不会红。钉「什么都没发生」的判据必须配一条正向观测。
4. **一个变量同时被判断又被展示** ⇒ 任一端规范化会静默解除另一端守卫。拆成两个变量；判别法是删掉新守卫看行为变不变。
5. **护栏自己有盲区，盲区看起来和「通过」一样** ⇒ 补护栏先写一条打它盲区的变异。扫描器要有必抓／必不抓两组样本并跑到收敛。
6. **探针没验证前，输出不是证据**（macOS 无 `timeout`；`awk length()` 数的是字符；`clone --local` 只克隆已提交状态）。扫控制字节用 python 读字节，不用 `grep $'\x00…'`（NUL 截断 ⇒ 命中每一行）。
7. **一条先例不要外推**；两类事件碰撞本身就是「不可互换」的证据（人裁 119）。
8. **注释轮先做全树扫描，扫描清单从被更正的句子机械导出**，且覆盖语料的语言（英文词对中文活文档零命中）。半改比不改坏。同一笔里的两处注释会互相打脸，写完做对照。
9. **在「关闭某类缺陷」的那一波里顺手多修一处，正是新引入该类缺陷的地方** ⇒ 看见了就报，不顺手修。
10. 拿 rejection 用 `.then(onFulfilled, onRejected)`（onFulfilled 里 throw），不用 `.catch(e => e)`；`vi.resetModules()` ＋ 动态 import ⇒ `toBeInstanceOf` 用动态模块实例上的类。
11. 评审员的自陈要核，控制器自己的数更要核；spec／plan 的自查真能抓硬错，别跳过。
12. 负载 flake 的判别：是否超时、总耗时是否异常、单独重跑那个文件 —— 再说是不是回归。修 flake 前先在负载下复现。

## 材料索引（引路径，不重新推导）

- 各轮唯一进度源：`.superpowers/sdd/<日期-主题>/progress.md`（**历史一字不改**，CLAUDE.md Rule 16；该目录 `.gitignore` 是 `*`，新产物要 `git add -f`）。
  最近一轮落在本仓的是 `2026-10-08-codex-phase-output-hardening/`；人裁 10–126 在 `2026-08-07-pkg2-data-loss/progress.md`，人裁 139 在 `2026-10-02-crash-resume-and-orphan-reaping/progress.md`。
- 设计／计划：`docs/superpowers/specs/`、`docs/superpowers/plans/`；OMP 两份在 Orca 仓（见上）。
- `README.md` 从源码写、quickstart 实跑过；改它前先现测。
- 成本、预算：只报工具给出的数，单位口径见 CLAUDE.md Rule 6。大动作（派评审、跑真 provider、动 Linux）前先跟人报。


---

# 📌 Orca 那条线（单节滚动 —— 每轮就地更新、不新增 Orca 章节）

- **Orca（2026-12-21 第八轮，会话 `e0f05c56`）**：本仓无改动、无 repin（pin 仍 `8f520378`）。Orca 侧：LLM 估算步骤整体退役（导入不再跑估算调用，Orca 控制库 schema 29 删 `estimates` 表），组的预计花费改由一条历史预测给出；Orca 发给本仓的单次调用（需求、flow、组调用）仍用 `budget-estimate` 工作类型与 `profiles.estimator` 槽名，信封不变。仍成立：部署＝`npm run build && orca release build && orca release use --artifact newest`；命令行不兼容比它旧的面板；Orca 每个任务落地成一个单父 squash commit，attempt 对象由 `refs/orca/runs/<runId>` 保持可达，本仓只读 ref 名。
- **Orca #644（2026-12-08 第二至四轮，会话 `fe168f21`、`35a11b41`、`de02cde1`）**：本仓**产品零改动、未 repin**（pin 仍 `81ab130`）。第三轮同样未动本仓：D（减 `writeRunState` 整份重写次数）按下述数字排在 Orca 读路径与 SyncSkill 之后，未开工。**#654/#655 的 writer 切换已被实测裁定为「不切」**，取代上一轮「排在 Orca 之后、要人裁」的排序结论——理由不是排期，是**数字**：Orca `docs/research/2026-12-08-ccloop-write-cost-at-equal-durability.mjs`（Node v24.22.3）在**同等耐久**下量到本仓今天的两条写路径 `writeFile+rename`（`writeRunState`，无 fsync）p50 0.20–0.27 ms、`appendEvent` 0.04–0.05 ms；SQLite 单事件事务 DELETE+NORMAL 0.37–0.39 ms、WAL+FULL 0.09–0.10 ms。原先引用的「SQLite 0.14 ms vs 文件 22–27 ms」是**含 fsync 的提交对从不 fsync 的写**（`src/persistence/fileStore.ts` 自己注明零 fsync），所以它不是提速证据。若要做，顺序是先减 `writeRunState` 的整份重写次数（**6 个调用点，全部经 `controller/ownedRunStateWriter.ts`**），再谈耐久契约（那是另一个决定、另一套测量与判据）。`storageFormat` 读取器（`src/control/store.ts`）保留为将来那道缝，**不启用**。Orca 侧本轮其余：membership 索引已**默认开**（Orca `f9aa8361`，以已部署发行 944fc9a9 为回退目标的 macOS＋Linux 演练为据）、第四轮 open 增量＋Web 切换与 A0' 一起发版、真面板已换新版（本仓不受影响），S5 旧 round 已退役（净 −3,618 行），详见 Orca handoff §3.最新。

- **Orca #644（2026-12-06，会话 `2d3079f6` 续 `cb24af09`）**：本仓产品零改动、未 repin（发行 pin 仍是 `81ab130`）。Orca 候选分支 `644-artifact-restore-accept` 把基座补齐：制品带 lockfile 生产闭包＋`flows/builtin`/`skills/orca-control`、全文件集校验、精确 ccloop pin 身份（缺 `build-info.json` 拒 `release-pin-missing`）、激活记录原子切换与中断恢复、回退拒开不了当前 schema 的旧制品、restore 持锁＋manifest＋WAL 侧车同迁、验收并集单次组验证（30 任务 32,731→96 SQL）。**Orca main 已合入并已推（`ls-remote` 现核本地＝远端）**；真 launchd/systemd 回退演练、旧 round 退役仍等人。对 ccloop 的依赖不变：Orca 只用 `ccloop/test-outcomes`、`refs/ccloop/*`、精确 pin build；本仓 `build-info.json` 已满足 P0.1。ccloop 自己的 P0（artifact／health）与 #654/#655 writer 切换排序在 Orca 之后，详见 Orca handoff §3.最新与 §八。
  - **#654/#655（2026-12-06，Orca 会话 `5668e95c`）**：`feat(control): qualify the accepted storage format reader (#644 #654)` 已进本地 main，仍不写 tag；未标记和显式 `json-v1` 走旧 reader，合法未知和畸形 tag 具名拒绝。该产品树 `npm run build` 与 `TMPDIR=/tmp npm test -- --base <产品提交父提交> --minWorkers=1 --maxWorkers=2` 均 exit 0，58 文件、486 过／2 跳（未设配对环境；`/tmp/ccloop-main-gate.log`）。候选等值树显式设 `CCLOOP_STORAGE_FORMAT_LEGACY_CLI=<精确旧 pin>/dist/cli.js` 的 `vitest run tests/control/storageFormat.test.ts --minWorkers=1 --maxWorkers=2 --reporter=dot` 48/48（`/tmp/ccloop-reader-legacy.log`），独立 clone 放过未知 tag 的可编译变异见红（`/tmp/ccloop-mut3.log`）；两份夹具只增临时根参数，未改既有判据。旧 pin 对新增 tag 仍 exit 1、`control-accepted-invalid`，忽略旁路 sidecar；详 Orca `docs/research/2026-12-05-mixed-writer-and-deployment-boundaries.md`。尚未发新 pin 或启用新格式。先证 Orca B′、stop、失败清理、归档／恢复及直读不吞拒绝、不误删；再证真命令撤权，不能排除旧 writer 就不得启用。根 `run/events.jsonl` 不是重建权威，collect 仍全读 `control/usage.json` 后切页；保 allowance H−1／saved-result H、landing 直读与旧归档。选型、掉电、跨版本 writer 均未验，未跑真 provider。设计与界线见 Orca 格式 admission spec 和 storage qualification results。

  - **仍有效**：repin 用 node 22／npm 10（node 24／npm 11 曾改出无关 lock 差异）；loop plan v5 使用 `verification.intermittentChecks: "rerun-v1"`，不归本 run 改动所有的 flaky 不花 attempt，代替 #539 的长期声明集合；#605 最终命令由 Orca 从已接纳的 verification 读（Orca spec `2026-12-01-final-required-check-command-design.md`）；#519／#520／#553 基线已在旧 pin。测试支撑配置列表的缺口仍只是建议：`vite.config.*`、`package.json` 的 jest/vitest 字段、pytest 的 `pyproject.toml`/`setup.cfg` 段，Orca #562 只补了自己的闸。旧跨仓流水从本笔父提交取回。
- **2026-11-24 晚（Orca 会话 `d7ca40c0`→`6f9b7b78`）**：本仓两笔，**未推、未 repin**（闸门拒了本会话的 push，见 Orca handoff §4.0 第 0 条）。①`feat(test): npm test runs the changed part; test:full runs every file`：`npm test` 改为 `scripts/test-affected.mjs`（改动的测试、src 镜像目录[>60 只取同名]、直接非 type-only import 者、导入改动的 helper 的测试、点名改动脚本/夹具的测试；config 与 `tests/setup` 选全量；无人引用的文件选全量并明说），`npm run test:full` 是原来的整套 `vitest run`，红了自动跑 `check-known-reds`；判据 `tests/scripts/testAffected.test.ts` 10 条，6 个变异各只打红自己。②Orca #465 `fix(codex): a missing MCP list is read once more before the phase is refused`：MCP 列表为 null 时退避 250–750 ms 再读一次 catalog（剩余时限 >2 s 才读），仍缺照旧拒；拒绝说明在整个探针抛错时带 `catalogError`；隔离不变（不回退成「无 MCP」）。新判据（fake codex `mcpFailTimes: 1`）先红；codex 隔离相邻 4 文件 56/56。**没有改写任何既有判据**。门：`npm run test:full` 在 load≈330 下 2927 过／35 红（11 文件），**同 11 文件在未改动的 main 克隆里 28 红**（本分支 26 红）⇒ 负载，known-reds 名单未改。
- **2026-11-24（Orca 会话 `221948a1` 续做）**：本仓**零代码改动**。Orca 要 repin 到含 `CCLOOP_WORKER_RECEIPT_TIMEOUT_MS` 的 `f8d368e`（主题行 `chore(deps): repin ccloop to f8d368e for the settable worker receipt timeout (#439)`；是否已进 Orca main 以 Orca handoff 与 `ls-remote` 现测为准），并由 Orca 的 `ccloopPort` 给每个 `ccloop control` 子进程传 `10000`（面板环境已有非空值则沿用）。**本仓默认值仍是 2000 ms、判据未改**——要抬默认值需改本仓判据，人点名。Orca 门用的 ccloop 构建在 `/Users/biran/code/skills/orca/.wt-ccloop-f8d368e`（`clone --local`＋`npm ci`＋build，`dist/build-info.json` 现测为 f8d368e）。
- **2026-11-21 → 11-23 的结论（压缩；过程按文首方法取回）**：#439 的 2 s 回执超时是 Orca 现场 `launch-never-claimed` 的成因（负载 6 时空 node spawn 1735 ms），`LAUNCH_RELAUNCH_LIMIT` 仍为 2；`work.memory`（协议 3＋4、sha256 自校验、8192 B、只进 plan/execute、与 `mode` 互斥、`features.memory:"v1"`）已在 main、Orca 已用；Orca #385 拆分指令 v9 只改 Orca 自己的单次调用 schema，本仓契约不变。`stash@{0}`（`On tester-issues-20261123: superseded ccloop handoff line from fc492f1b`）是过期的一行 handoff，可由人 `git stash drop`。
- **2026-11-21 此前（Orca 会话 `cf2d6dfd`）**：本仓本轮零代码改动、未 repin。Orca 侧：#419/#370 有 archived/closed mark 的组，`groupSummary.state` 读作 `archived`／`closed`（`storedState` 留原状态，guard 仍读存储状态）；#328 confirm 对 `workspaceMode=worktree` 且 delivery 需写共享 ref 的组合给 clone／working-tree 提示（不拒绝）；#375 把本仓已记录的 per-call MCP warnings 显示到 `run transcript`／Web，并加 `orca doctor` 的 stored-warning 检查（**omp 19.0.1 二进制里没有 `--no-mcp`**，`--version` exit 0 不构成 flag 证据；ccloop 仍只设 `OMP_MCP_TIMEOUT_MS=2000`）；#366 新增 `orca gc --include-uncleaned`；#418 run/task 回写只写 spec（依赖 `work.memory` bundle，未实现）。此前结论仍成立：`features.attemptRef:"v1"`＋collect `attempt`；#397 `finish()` 之后 chunk 不落盘；`failureCause` 四种细分；`sessionCleanup[]`；登记未修 `savedResultRecovery.ts` 松 `indexOf`；`#346` 不改本仓。
  - 只有带私有 `CODEX_HOME` 的 Codex loop phase 去掉了 `--ephemeral`；single-call 与 legacy 路径保持。`thread.started` 的 `thread_id` 精确绑定 `sessions/**/rollout-*-<thread_id>.jsonl`，每个完成的响应后读 `token_count` 累计值并触发原有软停；终局记账仍只认 stdout `turn.completed`。阶段结束及崩溃/worker-lost 进程回收后按本 run 的 `thread.json` 用已装 `codex delete --force <UUID>` 删除该线程，失败响亮报错；旧 `--ephemeral` archive 仍可验，新 argv 要求私有隔离。
  - collect 可选只读 `liveUsage`（`ccloop-live-usage-v1`，run/attempt/phase/callId/threadId/tokens/observedAt/revision）只在活跃调用有完整观测时出现，outcome 后消失，不写账本；descriptor 的 `usageObservation` 已是 `realtime`，`contextObservation` 仍 `unavailable`（累计响应用量不是下一请求的精确上下文）。**2026-12-09 更正（Orca 第八轮）**：loop 阶段的 `contextObservation` 现在是 `realtime`，读数来自每次调用的 context-usage 文件，不是累计用量（见「当前状态」最新一节）。
  - **保留边界（提交前必须知道）**：Codex 在 `thread.started` 写入证据前已落盘而 worker 崩溃时，无法按 UUID 安全清扫，不能按最新文件/目录时间删共享 home；SQLite 空闲页/WAL 的物理擦除未证。受支持的删除路径已由隔离 HOME＋假端点实测（并发与失败线程各自删除互不影响），证据在 Orca 会话 scratch（会话结束即失）。
  - 历史验证（Orca 会话 `6a54a072`）：该轮 tip typecheck/build RC0，聚焦 99/99 与 73/73；全量 2796/2797，`check-known-reds` RC1 的唯一名单外红 `stalledCauseAndFloor` 同 tip 单跑先红后 4/4 绿、未改 main 对照 4/4 绿，按负载竞态上报、不宣称全量通过。Orca 侧用本仓 `debc1d3` 的独立 clone build 跑 `sleepBlockedResumeE2E`＋`workerLostE2E` **9/9**。本轮 Orca 在**其仍钉的 J 轮提交**的独立 clone build 上，以 `ORCA_CCLOOP_BIN=<canonical dist/cli.js> vitest run tests/control/sleepBlockedResumeE2E.test.ts tests/control/workerLostE2E.test.ts` 跑 **10/10**（新增 C-blocked → dead worker → 手动 recovery retry → 自动 worker-lost 重试 → 下游 done）；Orca 日常门跳过这些配对用例。主工作树没有运行本仓全量门。
  - 以下为更早（Orca 会话 `20ff3baa`）仍成立的结论：失败的 Codex 调用也落盘（隔离端点不可用时 rollout 含完整 prompt 后再 `turn.failed`）；成功调用额外写多个 SQLite 与 lock 目录；rollout 的 `token_count` 与 stdout `turn.completed` 同字段一致；8 个并发 exec 共用一个私有 home 时 thread 各异，取文件必须按 thread_id。设计在 Orca 仓 `docs/superpowers/specs/2026-11-14-codex-live-usage-design.md`（本轮已在 §9 追加更正）。
  - 登记未修：`savedResultRecovery.ts` 的松 `indexOf`（只影响 `execution-without-final-v1` 分支；缺旗标时比 `args[0]`、重复旗标只看第一个；判据需用 `ompVerificationOnlyRecovery` 夹具）。
  - 以下为 L 轮（会话 `6b727312`）的结论，仍成立：
  - L 轮：Orca K／L 两轮只动 Orca；登记未修的两条（上面）。更早：Orca 仍钉 J 轮那一笔（原始用量明细生产者）。
  - 仍成立、修前别忘：命令检查失败时 `safeToRetry` 默认 false，只在第 1 次 attempt 为 true（`runLoop.ts`）⇒ 不能当成「验证者判断不可重试」（Orca #235 的原裁定靠它）。
  - 以下为 E 轮（会话 `e43cd52d`）的结论，仍成立：
  - **组级验收**（Orca #241）：组内所有任务落地后，Orca 在组分支末端的临时 worktree 里跑各任务 setup 的并集＋必需检查的并集（Orca 自己的 `runAsCheck`，**不起 ccloop**）；红了组不 done。合并后检查（R2）现在通过／无需检查也留记录（`drive.postMergeCheck`、activity `post-merge-check`）。
  - **转录列表顺序**由 Orca 服务端按 attempt → plan／execute／verify → seq 排（本仓 `listTranscripts` 按目录名排的顺序不再被直接展示；要真实开始时间排序需本仓在列表里输出 `startedAt`，**未做**）；codex `turn.completed` 的 cached／reasoning 计数进了 Orca 转录的 `num`。
  - 需求调用失败（record outcome 非 complete）在 Orca 记 `clarify-call-failed`／`split-call-failed`，本仓的 `errorCode` 与 `failureCause.detail` 照旧读，**本仓不用改**。
  - 编排 agent 可在 Orca 里以「按剩余 grant 记账」或「已证明为零」结算未知用量；后者仍只认本仓的 `usageKnownZero`。
  - 以下为 `f958ec3f` 轮的结论，仍成立：
  - **预算 A 方案**（Orca spec `2026-11-11-budget-defaults-and-reviewed-acceptance-design.md` §7）：不限额组里估算只作「预期」，不再写成任务 `tokenBudget`／`maxAttempts`／活动时间 ⇒ 本仓在这种组里更常收到 `tokenBudget:null`，于是 #225 的阶段内实时停**不再触发**（它只在任务自己的有限上限是 binder 时生效）；花费上限仍由 `parkAllowance` 在阶段边界停放。有限组与人手设的有限 token 字节不变，#225 照旧。
  - **`orca task accept-attempt`**（人专用，#227）：从 **Orca 自己的归档快照**重建 attempt（不读 `refs/ccloop/run/attempts/N` —— 那是按路径共享、后一个 run 会覆盖的 ref），在合并树上用 Orca 自己的检查跑 setup＋必需检查，过了才落地；**不起 ccloop、不调 agent**，与本仓 verify-only 恢复（只在 `commandChecksDecideGoal` 下重跑检查）是两条路。
  - Orca 需求调用失败时把本仓 `failureCause.detail`（≤512 B）记进 call record；round 的 `lastInvalidReason` 仍是 `no-output`（Orca spec 2026-10-15 错误码 §4.5 钉着，改它待人裁）。
  - #237 人 2026-11-11 裁「先忽略，之后实际测试看看」，不再等测试者证物。
  - 以下为 `29b4e843` 轮的结论，仍成立：
  - **#235 不改**（读码坐实）：verify 的 `safeToRetry:false` 是本仓自己写的——必需检查失败只在 lineage 第 1 次 attempt 给 `true`（`runRequiredChecks` 的 `checkFailureRetryable`，人 10-21 选 (b)），之后恒 `false`；所以测试者读成「verifier 说别重试」是误读。重复失败不进阶梯跳过条件仍是 Orca spec `2026-11-04-task-setup-and-check-retry-design.md` §4.7 的明文决定。
  - **#237 大概率不是本仓问题（推断，未复现）**：测试者机器上 catalog 是 magpie 生成的 `magpie-models.json`，`tokenswitch/…` 是 magpie 的路由 slug、原样传给 `--model` 正确；那两条 400 在 TokenSwitch 里记在 `app_type=openclaw`、同时段 codex 自己的请求都是 200，更像 magpie 往上游转发时映射了 effort（magpie catalog 列 `medium`，TokenSwitch 只收 `low|high|max`）。要定论：测试者在自己的 magpie 开「请求存档」复现一次，看存档请求体的 `reasoning.effort`。
  - Orca 本轮新增「续跑带 operator note」（#226 ii）走的是本仓已有的 `work.operatorNote`／`operatorNoteGate`，**本仓不用改**。
  - 详见 Orca handoff §3 最新一节、§4.0、§八。
  - 仍成立：#158 两侧落地（`ccloop-execution-without-final-v1`，无 execution／normalized hash；消费端只跑合同声明的 command checks）；合同可选 `verification.commandChecksDecideGoal` 是作者声明；#223 proof 去重；#138 本仓账本 schema 未动。
- **给下一轮的实操警告**：用本仓工作树构建的 `dist/cli.js` 当 `ORCA_CCLOOP_BIN` 跑 Orca 测试；**别指 Orca 的 `node_modules/ccloop`** —— 那个包只有 `dist`、没有 `tests/fixtures/fake-codex.mjs`，会造出一批 spawn 假 codex 的假红，另有 `findCcloopRoot` 回溯不到仓库根的红。

- **付费校准（2026-11-09，Orca 会话 `cf294856`，codex `gpt-6-sol`）顺带量到的本仓事实**：plan 阶段一次约 **43k token**（input 14,840＋cacheRead 28,288＋output 532），约 20 s；三笔 run 的 `loop-contract.json` 都冻结 `tokenBudget:11000, maxAttempts:1`，于是 plan 一结束就 `exhausted`。**Orca 的 `task retry --work` 只加账、不抬合同**，所以 finite 合同的任务无从恢复——方向由 Orca 侧定（见其 §8 待人第 3 条）。

- **#191（OMP 单次调用隐藏前缀）免费探针（2026-11-08，Orca 会话 `6eb5df84`，未付费）**：隔离 HOME／假本地上游，用 Orca 当前 estimate prompt 与当前 ccloop `runOmpSingleCall` 构造真实出站请求；本机 OMP 18.17.0 只发一次 `POST /v1/messages`，**body 7,384 B**（system 2,635／messages 4,579／tools `[]`），可见 prompt 4,066 B，ccloop 的 system-prompt.md 1,636 B。**本机隔离配置复现不出约 232k 隐藏前缀**；要定论需测试者那份 `run/omp/1/single-call/*/{usage.json,events.jsonl}`、OMP 版本／profile／model 与 provider 计量口径。**不要据此改 usage 账本。** 证据 `/private/tmp/omp191-probe.xPvYZ2/{result.log,probe.mts}`（会话结束即失）。2026-11-07 的 exhausted 配对 `V10` 结论仍成立（见「当前状态」的「2026-10-24 → 11-10 各轮仍成立的结论」）。

- Orca 侧已读：`phase:"setup"`／`setup-failed`；`failureCause.detail`（quota 重置时间）；OMP 的 `execute-format-failure.json`；单次调用的可选 `failureCause`（额度探针读 quota）；`settle-approximate-usage`＋`approximate-floor` 收据；**本轮新边界**：collect 顶层 `pathPolicyMisses`、saved-result source eligibility 的 `rawExecutionTokens:null`。**改这些形状前先同步 Orca**。
- ⚠️ 真 codex 付费先问人；真 codex 每跑一次往人的 `~/.codex/config.toml` 追加一条 trust 条目（Orca 每轮跑完备份后删）。沙箱里跑本仓必须 export `CCLOOP_CACHE_DIR`。codex `workspace-write` 沙箱里开 unix socket 的测试会超时（Orca 自举 F16）——给 agent 的检查别用开 socket 的套件。
- **Orca 依赖本仓、改之前先同步 Orca 的**：**claude 的 execute 答案也走严格解码**（2026-11-08：扁平／多义的最终消息现在整次失败，不再被 `parsed as T` 放行 —— 改这三个适配器的接受面前先同步 Orca）；`single-call-output-invalid`；单次调用记录的 `errorCode`／`usageLowerBound`／`failureCause`；collect 顶层 `decisions`、`debug`（含 `located`）、`flow`、`failureCause`（含 phase `setup`、cause `setup-failed`、`quota` 的 `detail` 文本）、`toolRules`、`transcripts`、`usageLowerBound`、`dirs[]`；features `transcripts:"v1"`；envelope `work.priorFailures`、`work.operatorNote`、`work.additionalRepos`；契约 `executionPolicy.toolRules`、`context.setupCommands`；required check evidence 的段格式；codex wire `flow` 的封闭形状与 strict 投影（及可选键 null 折回）；`contextWindowSource`；`agent-version-drift` 措辞；`control agent-installation-observe`；`refs/ccloop/*`；`execute-format-failure.json`；agents 表 codex `structuredOutput`；fake 参数约定（Orca 测试的 `ORCA_AGENTS_TABLE` 用 fake-codex `integration` 模式）；`blockRun` 原因串；`isRepeatedFailure`；已存结果恢复收据的 `client`／`personPrincipal` 规则与 `approximate-floor`／`orca-auto` 支。Orca 的 collect/features 解析是 strict——加键先让 Orca 接受。
- ⚠️ Orca 主仓和服务用 `node_modules` 里装的本仓：repin 后主仓先 `npm ci`。Orca 测试的 `ORCA_CCLOOP_BIN` 用 pin 那笔的 clone build（每个会话自己建在 scratchpad）；别指本仓工作树的 `dist`。Orca 的测试规则不外溢到本仓（Orca Rule 16）。
