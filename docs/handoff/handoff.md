# ccloop Handoff —— 当前状态

> ⚠️ **一律自查，别信本文。** 只有两个门锚点 `e42e062`（GATE-PKG3）与 `86d3bd6`（GATE-PKG2）是固定历史值。
> **本文不写任何当前哈希**。指代某一笔引**提交主题行**（`git log --grep`），指代材料引**路径**。
> 2026-12-25 由 Orca 会话 `c0a392e9` 拆成两份：本文只放每个新会话都要知道的；只在某个主题里才用得上的结论在 `docs/handoff/reference.md`（不是 `docs/reference.md`），按文末索引去读。
> 旧全文是标题为 `docs(handoff): split the handoff into current state and a reference by topic` 的提交的父提交：`git show <那一笔>^:docs/handoff/handoff.md`。更早几次压缩前的全文同法取。

**怎么维护本文**

- 本文是活文档，可以就地改、整节替换。上限 40,000 字节（`wc -c`），越小越好。
- 「当前状态」只写现在。新一轮替换旧一轮，不按日期往下堆。
- 旧轮里仍成立的结论搬进 `reference.md` 的对应主题。门的条数、变异清单、推送和 repin 的过程不留，看提交历史。
- 做完或被取代的条目直接删。「不改，因为……」这类裁定不能删，搬进 `reference.md`。
- Orca 只占一节，每轮就地替换，不新增 Orca 章节。
- **铁律的权威副本是 `AGENTS.md` Rule 13–18**（`CLAUDE.md` 只导入它；旧文里写的「CLAUDE.md Rule N」就是它）。本文只补那里没写的。

---

## 先跑这些，以输出为准

```bash
cd /Users/biran/code/skills/orca/ccloop          # 2026-10-13 起的新路径；/Users/biran/code/skills/loop/ccloop 已不存在
git merge-base --is-ancestor e42e062 main && git merge-base --is-ancestor 86d3bd6 main; echo $?   # 期望 0
git ls-remote origin refs/heads/main              # 开工一次、收尾【必须】再一次 —— 人会自己推远端
git status --short; git worktree list; git branch -vv
export ECC_GATEGUARD=off DISABLE_OMC=1
which node; node --version                        # 本机各版本见「环境」
rtk proxy npm run typecheck; rtk proxy npm run build
./node_modules/.bin/vitest run --reporter=json --outputFile=<scratchpad>/vitest.json > <scratchpad>/vitest.log 2>&1; echo $?
node scripts/check-known-reds.mjs <scratchpad>/vitest.json; echo $?   # RC 0 才算基线绿
```

- `npm test` 只跑改动部分（`scripts/test-affected.mjs`，人裁），先 build。整套是 `npm run test:full`，红时自动跑 check-known-reds。上面那条直接的 `vitest run` 是基线跑法。
- *** **测试条数、红名单长度都【现测，不信任何文档里的数】。** *** 名单住在 `scripts/check-known-reds.mjs`
  （按全名、在祖先边界做子集判定；文件头的 ERRATUM 链记录了名单怎么增删的）。
- ⚠️ **判断远端只能 `git ls-remote`**；`git status` 的 `ahead N` 是缓存 ref。结果只在跑出来那一秒为真。
- ⚠️ *** **rtk 过滤层会骗你**：`git status --porcelain` 空时打印 `ok`，`git diff | wc -c` 把 0 报成 1，长 grep 截成「[+N more]」，
  含括号的正则报错。还原证明／字节比较一律 `rtk proxy … > 文件` 再 `cat`／`wc -c`。 ***
- ⚠️ **`git clone --local` 副本必须先 `npm run build`**（`dist/` 被 gitignore，否则 `endToEnd.test.ts` 以 `ENOENT … dist/cli.js` 假红）；
  副本建在**会话 scratchpad** 下（人裁 137）；变异与全量一律 `cd` 进副本再跑（按 cwd 找夹具的判据在别处会假红）。

## 环境（2026-12-25 拆分时现测）

- `/opt/homebrew/bin/node` **坏的**（缺 libsimdjson）。nvm 装着 20.19.5、22.13.1、22.23.4、24.22.3。`nvm` default 现在是 24，新 shell 里是 24.22.3（旧文写的 22.23.4 已过时）。`/usr/local/bin/node` 是 24.13.0。
- 配对 E2E 和 Orca 的 repin 要用 Node 22.23.4／npm 10.9.9（ABI 127，有 fts5；npm 11 会改出无关的 lock 差异），用前先切。
- 本机 `rm`、`cp` 是 `-i` alias：`rm -rf` 会**静默挂在确认提示上**，`cp` 会**静默拒绝覆盖** ⇒ 用 `/bin/rm -rf`、`cat src > dst`；删软链用 `unlink`。
- **AGENTS.md Rule 13（2026-10-18 已与 Orca 闸门对齐，人裁）**：`merge --ff-only` 合进 main、`branch -d`、不带 force 的 `worktree remove` agent 可以直接做；**push 仍由人做（不要提醒）**；开门与强制形式仍每次单独授权。
- codex-cli 是 0.176.1，omp 是 19.4.1；人的 agents 表里 claude 和 codex 指向 `v24.22.3/bin`。旧版本上的付费发现见 reference §3。
- 真 codex 只用 `gpt-6-luna`（在 0.160.0 下验过）。**任何真 provider 都付费，每次先问人。** OMP 用的 LiteLLM 端点由人起停，真跑同样先问人。

---

## 当前状态

- **pin 之后有一批新改动，Orca 不需要 repin**（2026-12-25，会话 `c0a392e9`）：产品代码只改了回执超时的默认值，2 秒 → 10 秒（人点名；Orca 本来就用环境变量传 10000）。其余是测试、注释和 spec。以 Orca `package-lock.json` 里的 pin 为准自己比。
- **准备与检查**（主题行 `feat(setup): setup only prepares, and the checks decide`；依据在 Orca 仓 `2026-12-24-checks-decide-design.md`）：准备命令全部跑，失败的告诉 agent，尝试继续；它们留下的、Git 看得见的改动会被还原（`ccloop/setup-tree`，Orca 也用它）；准备失败后必查命令红了，证据里写 `setup command failed: `（Orca 靠这个前缀识别，不要改）；只有工作树还原不了才以 `setup-failed` 结束。检查和准备一律 `sh -c`；codex 各阶段带 `allow_login_shell=false`。细节见 reference §11。
- **交接撞上准备命令刚启动**（`fix(setup): a handoff that kills a setup command before its process is identified…`）：以前被记成「准备命令失败」，尝试会越过交接继续跑；现在算交接。同形状的 `saved-result-check-process-identity-unavailable`（`verifySavedResult.ts`）没见红过，没动。
- **codex 的 `unexpected status 5xx/401/402/403`** 与 `last status …` 归同一原因，5xx 会重试：plan 和 verify 原地重试，execute 只在没见到动手时重试（`workObserved===false`）；429 仍由 `rateLimit.ts` 自己的窄定义管。
- **测试时限**：默认 20 秒，按机器负载放大（`tests/setup/loadScaledTimeout.ts`），与 Orca 同一做法。最后一次整套门 exit 0（326 个文件，跳过 2 条，负载 24–55）。跳过的是 `storageFormat` 的配对用例，要设 `CCLOOP_STORAGE_FORMAT_LEGACY_CLI=<旧 pin>/dist/cli.js` 才跑。
- 2026-12-24 另有两笔：agent 不再被要求写怎么撤销决定（reference §5）；live ceiling 停止时记下判定那一刻的上限（reference §8）。
- 按人的水位写 `.git/orca/checkpoints/`（不提交）；有 `node_modules` 软链时明确暂存文件。配对 E2E 在本仓的 `git clone --local` 副本检出 pin，用 Node 22 构建，`ORCA_CCLOOP_BIN` 指向 `dist/cli.js` 的真实路径。Orca 从 `ccloop/test-outcomes` 读失败身份。

---

## 仍然挂着的

### 等人定

| 事 | 现场 |
|---|---|
| **负载 flake 是否进 `check-known-reds`** | `ompPhase`、`stalledCauseAndFloor`、`updates.test.ts` 等名单外的红（reference §16） |
| **#193 流写两份，建议关掉不做** | 人 2026-12-25 同意合并，但点名的只有写出错那 2 条判据。独立审查数出实际要改 19 条（13 个文件），没有哪种「只存一份」的设计能避开；每次大输出的调用最多省约 0.2 秒和 16 MiB，归档里不省。没有实现。清单和给后来人的六条更正在 `docs/superpowers/specs/2026-12-25-one-agent-stream-design.md` 的 Status 节 |
| **做完的活被 claude 报成 `partial`，建议下一件做** | Orca 2026-12-25 付费真跑：86 次执行里 6 次（haiku）。3 次说写不出 `diffPatch`（`acceptEdits` 下跑不了 `git diff`）；5 次照样通过验收，1 次因为给了失败字段却没写 `completionStatus: "partial"`，被 `claude-execute-partial-incomplete` 整次作废。建议：补丁由 ccloop 从 git 读；自相矛盾的答案按 partial 收下，交给检查判定。要人点名改 `claudePhaseSchemas.test.ts`「refuses a partial execute answer that lacks its failure type or message…」这条，可能还有别的，先写 spec 数清楚 |
| **profile 的框架开销值** | 真 codex 一行提示要 10109–11590 input token，profile 值归人（reference §3） |

### 要付费，先问人

- codex 429 用 `gpt-6-luna` 真回归一次；5xx 已识别，其他措辞仍无样本。
- #478 撞 live ceiling 后续跑，用真 codex 验收一次（reference §9）。
- OMP skills 的真 provider 验收；OMP execute 成功后预算停下的恢复，没有真 OMP 回归。
- 没有付费验收过的：codex `structuredOutput: "prompt"`；#465 MCP 名单重读；OMP `changedFiles` 以 git 为准。

### 未做

| 事 | 现场 |
|---|---|
| **普通 required check 的取消（Orca #764）** | 旧实测只证 saved-result 中止后样例 PID 无活进程 |
| **#122 退回 prompt 模式没报给 Orca** | 要 Orca 的 strict collect 先收一个可选键（提议 `structuredOutputFallback`） |
| **Go／Cargo 的失败测试身份（#543）** | 不合入现有写法。先设计可验证的来源，不明就不给身份（reference §11） |
| **减 `writeRunState` 整份重写** | 未开工，排在 Orca 读路径与 SyncSkill 之后。#654/#655 的 SQLite writer 已裁定**不切**（reference §13） |
| **`capabilities` 计算化** | 人裁「分两步」的第二步，未设计（reference §1） |
| **codex 单次调用没有输出上限** | `"v1-soft"`：事后核对、不封顶 |
| **OMP 延期项** | 子代理、交互式审批桥、omp 的 saved-result 恢复（reference §4） |
| **OMP 单次调用的答案质量** | 传输通过；estimate 同一别名多次「任务列两遍」，Orca 侧已加修复与一次重试 |
| **`ClaudePhaseAborted` 历史交错（B4）** | 竞态与无效答案分支已修；精确历史交错仍未证成 |
| **`savedResultRecovery.native` 的红，还没见过自然发生的一次** | 2026-12-25 用注入查出两处并修了：收尾时 worker 还活着就删目录（`ENOTEMPTY`，还会盖住真正的失败）；启动没被认领时测试白等。现在再红会写明是哪一种。`endToEnd.test.ts`、`claudeEndToEnd.test.ts` 的收尾仍不先停 worker（reference §12） |
| **空闲机器上的整套门** | 上面那次绿在负载 24–55。空闲时、发版前再跑一次 `test:full` |
| **Linux** | 整套历史上红 5 条；之后只在临时 VM 跑过 `/usr/bin/flock` 两进程串行；整套未在 Linux 再跑 |

各主题里还有「登记未修」的小项，改到那里时在 reference 对应一节看。

---

## 本仓规则的补充（AGENTS.md 没写、但仍有效）

- **改既有判据前先想「能不能只加不改」**（人裁 119 就是这么绕开改判据的）；**跨 Task 的红证要在两个 Task 都落地后真的重跑一次**。
- ERRATUM **优先放在整个注释块末尾**；**点名，不要计数**（曾写「三格中的两格」，实测三格全部）。
- 删副本前做「副本判据文件 vs 工作树判据文件」字节比对。
- 改代码／注释按**整行锚点 ＋ 断言命中数 == 1 否则退出**；子串 replace 会在句中切开段落。
- skill 与 AGENTS.md 冲突时 AGENTS.md 优先；`executing-plans` 要隔离 worktree，但强制删除 worktree 需人授权（见「环境」的 Rule 13）。
- **「按你的建议办」不是改判据的授权。** 概括的授权也不结转到下一轮。
- `README.md` 从源码写、quickstart 实跑过；改它前先现测。
- 成本、预算：只报工具给出的数，单位口径见 AGENTS.md Rule 6。大动作（派评审、跑真 provider、动 Linux）前先跟人报。
- 各轮的进度源是 `.superpowers/sdd/<日期-主题>/progress.md`（**历史一字不改**，Rule 16）。主工作树里该目录有一个未跟踪的 `.gitignore`，内容是 `*`，所以新产物要 `git add -f`；别的 worktree 里没有它。设计和计划在 `docs/superpowers/specs/`、`docs/superpowers/plans/`。

## 平常干活会踩的坑

- 新建 worktree 或副本先 `npm run build`。缺 `dist/` 时 claude 组报 `claude-exit-error`，`singleCall.test.ts` 和 `endToEnd.test.ts` 也假红，都与判据无关。
- 沙箱里跑本仓必须 export `CCLOOP_CACHE_DIR`。
- 真 codex 每跑一次往人的 `~/.codex/config.toml` 追加一条 trust 条目（Orca 每轮跑完备份后删）。
- 绝不按「最新的文件或目录时间」删共享 Codex home 里的会话，只能按 thread UUID 删（reference §3）。
- codex `workspace-write` 沙箱里开 unix socket 的测试会超时。给 agent 的检查别用开 socket 的套件。
- 负载高时时序和进程类的测试会红。先看是否超时、总耗时是否异常、单跑那个文件，再和未改动的 main 交错对比，然后才说是不是回归。单跑绿是重跑，不是门。本仓没有 `npm test -- --rerun-failed`。
- macOS 对「成员已死、尚未回收」的进程组 `kill()` 回 EPERM，不是 ESRCH。探活用 `src/ownership/probeProcessGroup.ts`，不要直接写 `kill(-x, 0)`。`fileStore.ts` 的锁持有者探针是例外，不改（人裁；reference §12）。
- agents 表和 Orca 的 collect／features 解析都是 strict。往 `~/.orca/agents.json` 加新键前，先确认 Orca 的 pin 认识它。给 collect 加键，先让 Orca 接受。
- 测试留下活进程会被泄露守卫判红并杀掉。新夹具的根用 `trackTestRoot` 登记。
- 一条判据没被看到打红之前，它不是判据。写判据、做变异、写更正前读 reference §19。

---

# 📌 Orca 那条线（单节滚动 —— 每轮就地更新、不新增 Orca 章节）

- **Orca（2026-12-25，会话 `c0a392e9`；同日前两轮 `1ada9bbd`、`83785f19`）**：两个会话都没 repin。`c0a392e9` 只改了 Orca 往 `work.memory` 里放什么（由 ccmem 按任务目标挑），本仓收到的形状没变。同日第三轮：Orca 的驱动现在提前并行收结果，**同一时刻可能有四五个 `control collect` 进程，各读不同的 run**（Orca `docs/research/2026-12-25-concurrent-runs.md`），本仓没为此改动。`1ada9bbd` 在 Orca 侧新增：任务停下后，人用 `accept-attempt`（重判已存的改动，不起 ccloop）或 `retry`（新 run 收到更正后的合同）改正写错的检查／准备命令；`setup command failed: ` 这个证据前缀 Orca 靠它识别，不要改。前一轮：本仓改动见「当前状态」，Orca 已 repin。付费真跑（隔离目录，只记工具报数）：准备命令必然失败而检查不需要它——claude haiku、codex 0.176.1（159,932 token）、omp（39,575 token）都落地；准备失败且检查也红——claude haiku（295,738 token，0.149 美元）停下等人、没有落地、没有再付第二次。codex 带着 `allow_login_shell=false` 真跑过了；上限停止那一笔由 Orca 的真实评审撞到过一次。
- **Orca 仍要本仓提供的**：普通 required check 的取消（#764，见「未做」）。#777 的评审拆半依赖本仓把输出截断报成 `codex-exit-error`＋固定 detail；omp 没有原因，故不拆。
- Orca 对本仓的依赖是 `ccloop/test-outcomes`、`ccloop/setup-tree`、`refs/ccloop/*` 与精确 pin 的构建（制品缺 `build-info.json` 会被拒）。
- **Orca 依赖本仓、改之前先同步 Orca 的**：**claude 的 execute 答案也走严格解码**（2026-11-08：扁平／多义的最终消息现在整次失败，不再被 `parsed as T` 放行 —— 改这三个适配器的接受面前先同步 Orca）；`single-call-output-invalid`；单次调用记录的 `errorCode`／`usageLowerBound`／`failureCause`；collect 顶层 `decisions`、`debug`（含 `located`）、`flow`、`failureCause`（含 phase `setup`、cause `setup-failed`、`quota` 的 `detail` 文本）、`toolRules`、`transcripts`、`usageLowerBound`、`dirs[]`；features `transcripts:"v1"`；envelope `work.priorFailures`、`work.operatorNote`、`work.additionalRepos`；契约 `executionPolicy.toolRules`、`context.setupCommands`；required check evidence 的段格式；codex wire `flow` 的封闭形状与 strict 投影（及可选键 null 折回）；`contextWindowSource`；`agent-version-drift` 措辞；`control agent-installation-observe`；`refs/ccloop/*`；`execute-format-failure.json`；agents 表 codex `structuredOutput`；fake 参数约定（Orca 测试的 `ORCA_AGENTS_TABLE` 用 fake-codex `integration` 模式）；`blockRun` 原因串；`isRepeatedFailure`；已存结果恢复收据的 `client`／`personPrincipal` 规则与 `approximate-floor`／`orca-auto` 支。Orca 的 collect/features 解析是 strict——加键先让 Orca 接受。
- 同样有 Orca 读者：`setup command failed: ` 前缀；`phase:"setup"`；`settle-approximate-usage` 收据；collect 顶层 `pathPolicyMisses`；saved-result source eligibility 的 `rawExecutionTokens:null`。改之前先同步 Orca。
- **quota 的 `detail` 文本**：Orca 从里面读重置时间。改 codex／claude 的 quota 行或截断规则前先同步 Orca（reference §7）。
- ⚠️ Orca 主仓和服务用 `node_modules` 里装的本仓：repin 后主仓先 `npm ci`。Orca 测试的 `ORCA_CCLOOP_BIN` 用 pin 那笔的 clone build（每个会话自己建在 scratchpad）；别指本仓工作树的 `dist`。Orca 的测试规则不外溢到本仓（Orca Rule 16）。也别指 Orca 的 `node_modules/ccloop`：那个包没有 `tests/fixtures/fake-codex.mjs`，会造出一批假红。
- 旧轮里 Orca 侧的结论在 reference §18。

---

# `docs/handoff/reference.md` 索引：什么时候读哪一节

| 节 | 主题 | 什么时候读 |
|---|---|---|
| §1 | agent 表、模型目录与安装 | 改 `src/agents/`、目录缓存、加安装字段 |
| §2 | claude 适配器 | 改 claude 的 argv、权限放行、答案解码 |
| §3 | codex 适配器 | 改 codex 隔离、MCP、strict schema、实时用量、会话删除、429；要真跑 codex |
| §4 | omp 适配器 | 改 omp 的启动、空停、单次调用、skills；查隐藏前缀 #191 |
| §5 | 执行答案、提示与解码 | 改提示、`decisions`／`debug`／`flow`、答案形状 |
| §6 | 工具规则与路径策略 | 改 `toolRules`、allowlist、`pathPolicyMisses` |
| §7 | 失败原因、重试与看门狗 | 改 `failureCause`、重试次数、空闲停、`priorFailures`、quota 文本 |
| §8 | 用量、上限与结算 | 改用量记账、live ceiling、软停、下界、收据、时间预算 |
| §9 | 交接与续跑 | 改 handoff 请求、源目录归属、Live 笔记、#478 续跑、ref-v1 |
| §10 | 已存结果恢复 | 改 `savedResultRecovery.ts`、exhausted 或坏 final 的恢复 |
| §11 | 准备命令、必需检查与测试结果 | 改 setup、检查重试、flaky 判定、`test-outcomes` |
| §12 | worker 与进程所有权 | 改 worker 退出、轮询、进程组探活、stop proof、回执超时 |
| §13 | 持久化与存储格式 | 想换存储、改 `writeRunState`、动 `storageFormat` |
| §14 | 转录、collect 与 control 输入 | 改转录、collect 顶层字段、stdin 解码 |
| §15 | 多仓 | 改 `additionalRepos` |
| §16 | 测试、已知红与负载 | 门红了、要跑 `test:full`、改名单或夹具、上 Linux |
| §17 | 改写过的既有判据与授权 | 想改既有判据，或查某条是谁授权的 |
| §18 | Orca 侧历史与边界 | 碰到 #235、#237、组级验收、`accept-attempt` 等旧议题 |
| §19 | 方法论与人裁引用 | 写判据、做变异、写更正、派评审 |
