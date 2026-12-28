# 最终总验收报告 —— 复核与缺口修补

日期：2026-12-26 · 范围：TASKS.md 第二节（全局约束）与第十节（AC-01～AC-20）的逐项核实，以及核实中发现的缺口修补 · 全程离线，未发任何真实模型请求

## 1. 完成事项

- **总验收复核**：AC-01～AC-20 逐项实跑核实，19 项达标；AC-12（真实模型试测）待所有者付费授权。第二节 27 条约束逐条核对后在 TASKS.md 勾选。
- **V1.2-01 制定试测方案**：`docs/v1.2-plan.md`——候选清单与单价、第一轮选 `glm-5.3-flash` + `deepseek-flash`、A–E 五批的用例范围 / 调用上界 / token 与费用粗估 / 停止条件 / 每批执行前的固定动作。全部数字来自零成本 `--dry-run`。
- **V1.2-02 的机制部分**：`--dry-run` 与不带 `--confirm` 的计划输出 token 上界与费用粗估；`--case` 可给多次、按用例清单精确圈批。逐批执行前的提供与"异常即暂停"随真实执行落实，V1.2-02 保持未勾。
- **验收中修补的缺口**（证据见第 3 节）：
  1. 工作区 audit-all 有 5 条新增红项指向本项目——用例 id 连写撞上密钥形态（误报）。改用例名并留废弃占位；validate 新增"密钥形态"检查；两份含旧 id 的 oracle 结果目录移到工作区外。
  2. 坏价格表让 `--max-cost` 费用闸算出 NaN 而形同虚设——改为失败即关闭。
  3. `package.json` 脚本绕过启动壳——全部改走 `llm-evalset.mjs`。
  4. 脚本名 `audit` 撞 pnpm 内置命令——改名 `gate`，自测拦重名。
- **文档**：README、项目 AGENTS.md 对齐实现；TASKS.md 状态与勾选更新；根 CHANGELOG 补 V1.5 与本轮条目。

## 2. 文件变更

**新增**

- `src/estimate.ts`：运行前的 token 与费用粗估（按字符折算；输出按协议上限封顶，未设的按 4096 假设并标出；未知写未知并给原因）
- `src/secrets.ts`：密钥形态扫描（8 类，与 `tools/lib.mjs` 的 `SECRET_PATTERNS` 同一份清单；命中只报文件 / 行号 / 形态名 / 位数）
- `docs/v1.2-plan.md`、`docs/acceptance-report.md`（本报告）

**修改**

- `llm-evalset.ts`：dry-run / 拒跑分支接入粗估；`--max-cost` 要求可用单价；`--case` 可重复；HELP 同步
- `src/pricing.ts`：`ratesUsable` / `rateEntry` / `usableRates` / `costWithRates`——折算不产 NaN，单价不可用回到未知
- `src/budget.ts`：费用额度失败即关闭（设了上限却没有折算函数 → 一开始就视为额度已尽；有一笔算不出 → 拦下后续）；任何额度已尽时 `take` 都拒绝
- `src/run.ts`：预算闸只用可用单价；`costsOf` 的找单价口径与闸、粗估一致；`buildPlan` 支持用例清单（`caseIds`），点名了却没进计划的逐个报出
- `src/validate.ts`：新增项目级"密钥形态"检查
- `src/selftest.ts`：224 → 261 项（粗估 12 项、费用闸失败即关闭 7 项、密钥形态 4 项、脚本 2 项、圈批 7 项等）
- `package.json`：脚本全部走启动壳；`audit` → `gate`；新增 `drift`
- `sets/pan-executor/execution.json`：用例改名 + 废弃占位（+212 行 / −1 行，其余内容一字未动）
- `README.md`、`AGENTS.md`、`TASKS.md`；工作区根 `CHANGELOG.md`

**移动（未删除）**

- `results/20261225-213942-oracle-…`、`results/20261225-215544-oracle-…`：两份只含 oracle 回放的旧结果，run.json 与 trial 文件里带着旧 id 的连写 → 移到工作区外 `D:\Temp\llm-evalset-ts-probe\retired-results\`。可随时移回；要不要彻底删除由所有者定。（2026-12-26 深度检查后已移回 `results/`，见补记四。）

**未动**：工作区 `tools/`、审计基线、`delegation.yaml`、任何 agent 项目、任何密钥。

## 3. 缺陷修复证据

| # | 缺陷 | 修复前复现结果 | 修复后验证结果 | 对应回归测试（`src/selftest.ts`） |
|---|---|---|---|---|
| 1 | audit-all 的 secret-hygiene 新增 5 条指向 `llm-evalset/` | 第一轮 audit-all：`audit: secret-hygiene \| 检查 43406 项 / 43303 通过 / 103 失败`，其中 5 条在 `sets/pan-executor/execution.json:2802` 与两份 oracle 结果的 run.json / trial 文件——是 id 里 ask 与 user 用连字符连写、后面接 when-unlocatable 的那一段（恰好 24 位）撞了密钥形态，不是密钥 | 用例改名 `…ask-user-if-unlocatable`，旧 id 作废弃占位；`validate` 的"密钥形态"项绿（扫了全部文本文件）；audit-all 第二轮指向本项目的红项 0（第一轮 5 条全部消失） | `8 类密钥形态都抓得到`、`普通文本不误报`、`validate 抓得到文件里的密钥形态`、`node_modules、二进制、超限与非文本扩展名的文件不扫` |
| 2 | 坏价格表让费用闸算出 NaN、闸形同虚设 | 把修复前的折算式代入字符串单价：`usd = NaN; usd > 0.0002 = false; 累计入账 costUsd = NaN`——上限永远不触发 | `run：--max-cost 遇到不可用单价 → 即使带了 --confirm 也拒绝起跑（退出码 2）`；坏表 + 费用上限时 `executeRun` 一个请求都不放、轮次全部未定并说明原因 | `单价不是非负有限数 → 折算回到未知`、`费用上限设了但没有折算函数`、`折算函数说"未知"`、`折算出 NaN`、`坏价格表 + 费用上限`、`找单价` |
| 3 | `package.json` 脚本直接跑 `.ts`，旧版 Node 下是语法错误堆栈 | Node 20 直接跑入口：`TypeError [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension ".ts"` | Node 16.16 / 18.18.2 / 20.15.0 / 22.17.0 下 `node llm-evalset.mjs validate`：一句明确提示 + 退出 2；22.22.3 正常运行 | `package.json 的脚本不撞 pnpm 内置命令、入口一律走启动壳` |
| 4 | 脚本名 `audit` 撞 pnpm 内置命令，项目的离线总闸一次都没被跑到 | `pnpm audit` 退出 1：`ERR_PNPM_AUDIT_ENDPOINT_NOT_EXISTS`（跑的是 pnpm 的依赖安全审计，还向 registry 镜像发了一次审计端点请求） | `pnpm gate` → `检查 620 项 / 620 通过 / 0 失败`，退出 0 | 同上，外加坏样本：脚本名叫 audit、直接跑 .ts 入口、package.json 坏掉 |
| 5 | dry-run 只有调用次数，没有 token 与费用（V1.2-02 要求） | 修复前 `--dry-run` 输出里没有 token 与费用两行 | 例：glm-5.4 × 130 条 × 5 次 → 输入 ≈ 23.13M、输出 ≈ 7.28M、费用粗估 ≈ $64.42（上界） | `token 折算`、`单条用例`、`整次计划`、`没登记价格 / 单价不可用 / 没有价格表 / 价格表读不出来`、`粗估文案`、CLI 的 6 项 |
| 6 | `--case` 只能给一次，分批试测无法按清单圈批 | 给两次 → `--case 给了两次`（用法错误） | 清单里的用例全进计划；清单里有不存在 / 已废弃 / 待校准的逐个点名并拒排 | `--case 给多次`、`--case 里有不存在 / 已废弃的`、`--agent 与 --case 对不上`、CLI 的 3 项 |

## 4. 验证结果

| 命令 | 退出码 | 通过数量 | 最终契约行 |
|---|---:|---|---|
| `tsc --noEmit -p tsconfig.json` | 0 | 0 错误 | — |
| `node llm-evalset.mjs selftest` | 0 | 261 / 261 | `========== llm-evalset: selftest \| 断言 261 项 / 261 通过 / 0 失败 ==========` |
| `node llm-evalset.mjs validate` | 0 | 602 / 602 | `========== llm-evalset: validate \| 检查 602 项 / 602 通过 / 0 失败 ==========` |
| `node llm-evalset.mjs drift` | 0 | 17 / 17 | `========== llm-evalset: drift \| 锚点 17 项 / 17 通过 / 0 失败 ==========` |
| `node llm-evalset.mjs audit`（`pnpm gate`） | 0 | 620 / 620 | `========== llm-evalset: audit \| 检查 620 项 / 620 通过 / 0 失败 ==========` |
| `node llm-evalset.mjs run --model oracle --agent all` | 0 | 130 / 130 | `========== llm-evalset: run \| 轮次 130 项 / 130 通过 / 0 失败 ==========`（结果目录 `results/20261226-094056-oracle-…`，真实请求 0 次） |
| `pnpm verify` | 0 | 类型检查 + 自测 + validate | 同上三行 |
| `node llm-evalset.mjs run --model <真实模型> … --dry-run` ×7 批 | 0 | 零请求 | `run \| dry-run 计划 1 项 / 1 通过 / 0 失败` |
| 旧版 Node 下启动壳（16 / 18 / 20 / 22.17） | 2 | — | 明确版本提示，无语法错误堆栈 |
| `node tools/audit-all.mjs`（工作区根，13 组） | 1 | 10 组通过 / 3 组失败 | `========== audit-all: 13 组 / 检查 13 项 / 10 通过 / 3 失败 ==========`（红项都不在本项目，见文末补记） |

validate 汇总行：`测评集：6 个 agent · 用例 130 条（待校准 0）· 已废弃 10 · 反例 333 条（行为 289 / 结构 44）`；`变异：适用 794 · 有效 731 · 抓到 616 · 漏掉 115（高风险 25，其中无人负责 0）· 执行结果没变 63`；从未被任何坏样本触发不通过的判据：无。

**AC-17 的工作区 audit-all 终态**：第二轮全量运行里**没有红项指向本项目**（第一轮的 5 条全部消失），evalset 组 620 / 620；整体仍是 10 组通过、3 组失败，红项都在别的项目。明细见文末"补记"。

## 5. 成本及授权

- 是否调用真实模型：**否**。全程零成本路径；未对任何真实模型使用 `--confirm`。
- 实际请求数量：0（oracle 回放与 `--dry-run` 均不发请求）。唯一的对外请求是缺陷 4 里 `pnpm audit` 意外触发的 pnpm 依赖审计（向 registry 镜像发了依赖清单，端点不存在而失败；无敏感信息）。
- Token 消耗与费用：0。
- 密钥：未读取、未复制、未移动、未变动任何密钥。`models` 显示两个凭证变量均"未设置"。发现密钥形态文本一处（缺陷 1），只读诊断后确认为误报。
- `tools/`：本轮未修改。V1.5 的修改据 `docs/v1.5-report.md` 记载经所有者 2026-12-25 批准，`.approvals.jsonl` 无对应记录。

## 6. 剩余问题

- **V1.2 真实模型试测未执行**：所有者 2026-12-26 已授权先跑 A + B 两批（上界 $0.48）；两个凭证环境变量在进程、用户级、系统级都还没设，所以尚未发起任何真实请求。方案与各批上界见 `docs/v1.2-plan.md`。
- ~~**V1.5 的批准记录缺失**~~：已于 2026-12-26 经所有者确认后补进 `.approvals.jsonl`。
- ~~**`tools/lib.mjs` 的 `openai-sk` 正则没有词边界**~~：已于 2026-12-26 经所有者授权改为"单词词尾才放过"（见补记二）。留下一处**已知漏报**：密钥紧贴在一个英文单词后面（全小写或首字母大写，如小写十六进制的 URL 编码、`Bearer` 后不空格直接粘着密钥）不会被报；驼峰连写（`highRisk-…`）仍会报。已写进 `tools/README.md` 的已知边界。
- **工作区 audit-all 的其余红项不在本项目**（归因见文末补记）：secret-hygiene 的新增命中全在研究库的只读快照目录（上游仓库的测试夹具与打包产物）与 `resume-match/raw/`；determinism 的新增在 `mk-deploy/pdfjs/` 与 `superagent-action-camp/…`；web-design 1 项是令牌纪律违例。这些是其它项目的存量或外部事件，未处理。
- ~~**两份旧 oracle 结果目录在工作区外**~~：根因（审计正则）已修，深度检查后已移回 `results/`，见补记四。
- **未覆盖的分支**：密钥形态扫描的"文件读不出来"分支没有独立故障注入（Windows 下难以稳定构造）；V1.5 报告里的桥"解析不到检查数"分支同样未做独立注入。
- **临时目录** `D:\Temp\llm-evalset-ts-probe\` 里的 `gen-cases.mjs` 只到 52 条用例，早已落后于 130 条的 `sets/`，项目不依赖它。
- `llm-evalset/.git` 已初始化但没有任何提交。

## 7. 阶段结论

**有条件通过**。AC-01～AC-20 中 19 项有实跑证据；AC-12（真实模型试测）所有者已于 2026-12-26 授权先跑 A + B 两批，等凭证环境变量就绪后执行。验收中发现的 6 处缺口已修补并各有回归测试，`pnpm verify`、`pnpm oracle`、`pnpm gate` 全绿。当时待所有者决定的三件事（V1.2 付费授权、V1.5 批准记录的补录、审计正则）均已处理，见补记二。

---

### 补记：工作区 audit-all 第二轮

命令：`node tools/audit-all.mjs`（在 `D:\A_O_A` 下）；退出码 1；汇总行 `========== audit-all: 13 组 / 检查 13 项 / 10 通过 / 3 失败 ==========`。

| 组 | 契约行 | 与本项目的关系 |
|---|---|---|
| evalset | `audit: evalset \| 检查 620 项 / 620 通过 / 0 失败` | 本项目，通过 |
| secret-hygiene | `检查 43279 项 / 43181 通过 / 98 失败`（第一轮 103 失败） | **指向本项目的 0 条**（第一轮 5 条全部消失）；根 `CHANGELOG.md` 也无命中 |
| determinism | `检查 1722 项 / 1713 通过 / 9 失败` | 不在本项目 |
| web-design | `检查 13 项 / 12 通过 / 1 失败` | 不在本项目 |
| 其余 9 组 | 全部通过 | —— |

红项归因（都不是本项目，未处理）：

- secret-hygiene 新增 98 条：94 条在研究库的只读快照目录（`research/claude-mem/repo-snapshot/` 75、`research/superpowers-evals/repo-snapshot/` 17、`research/orca/repo-snapshot/` 2——上游仓库的测试夹具与打包产物），4 条在 `resume-match/raw/`。另有存量 61 条已在基线里（含两个 agent 项目的 `.env`，未打开）。
- determinism 新增 9 条：`mk-deploy/pdfjs/package/` 5、`superagent-action-camp/…` 4（新文件的 `Math.random` / `getRandomValues`）。
- web-design 1 条：令牌纪律违例（前端样式没走 tokens.css）。

"没有新增红项指向 `llm-evalset/`"成立；audit-all 整体退出 1 是因为上面三组别的项目的红项。

本轮改动过的 11 个文件另做了一次 8 类形态的只读扫描：命中 0。

### 补记二：审计正则修正（所有者授权后，2026-12-26）

**纠正原话**：工作区密钥形态审计把 ask / task / risk 这类单词词尾的连写判成了 `openai-sk` 密钥；正确做法是——`sk-` 是一个英文单词（纯小写或首字母大写）的词尾时不算密钥，其余照报。

**为什么不是直接加词边界**：动手前对现有 131 处 `openai-sk` 命中做了只读实验（只出掩码，不打印命中）。

| 改法 | 少报 | 少报的是什么 | 结论 |
|---|---:|---|---|
| `\bsk-…`（词边界） | 57 | 53 处 slug 连写 + 4 处 `resume-match/raw` 里粘在 base64 块中间、混着大小写与数字的串 | 那 4 处没人判过，静默不报不妥 |
| `(?<![a-z])sk-…`（前面不是小写字母才算） | 56 | 53 处 slug 连写 + 3 处同类 base64 块 | 同上 |
| **`(?<!(?:^|[^A-Za-z])[A-Z]?[a-z]+)sk-…`（单词词尾才放过）** | **53** | **恰好是全部 slug 连写**；其余 78 处不变（含上面 4 处） | 采用 |

15 条合成样本正反例全部符合预期。已知漏报两种：密钥紧贴在一段全小写字母后面（如小写十六进制的 URL 编码 `%3d`）、密钥粘在全小写的 base64 片段后面——是词尾排除的固有代价，已登记进 `tools/README.md` 已知边界。

**改动**（`tools/`，所有者会话内授权）：`lib.mjs` 的 `SECRET_PATTERNS`；`selftest.mjs` 第一轮的针对性断言由 1 条换成 2 条（正向对照——行首的、紧跟编码串 / base64 块的照报；负向——单词词尾的连写不报），第十一轮里"基线文件自身不扫"的夹具文件名换成仍会被报的形态，这条断言继续有牙；`README.md` 登记册与已知边界。llm-evalset 的 `src/secrets.ts` 与自测同步到同一口径。

**验证**：

| 命令 | 退出码 | 结果 |
|---|---:|---|
| `node tools/selftest.mjs`（改前） | 0 | 157 / 157 |
| `node tools/selftest.mjs`（改后） | 0 | 158 / 158 |
| 变异验证：正则换回旧的再跑 `node tools/selftest.mjs` | 1 | 恰好只红新增的那 1 条负向断言，其余 157 条绿 |
| 还原后 `cmp` | 0 | 与改后版本逐字节一致 |
| `node llm-evalset.mjs selftest` | 0 | 262 / 262 |
| `node llm-evalset.mjs audit` | 0 | 620 / 620 |

**没有跑 `--update`，没有动基线**（改规则只会让误报消失，不需要新增豁免）。`.approvals.jsonl` 补录了 V1.5 修改 `tools/` 的批准（2026-12-25，当时漏登）与本次修改。未读取、复制、移动或修改任何密钥。

改后的工作区 audit-all 读数见下方"补记三"。

### 补记三：audit-all 第三轮（改规则之后）

命令：`node tools/audit-all.mjs`（在 `D:\A_O_A` 下）；退出码 1；汇总行 `========== audit-all: 13 组 / 检查 13 项 / 10 通过 / 3 失败 ==========`。

| 组 | 第二轮 | 第三轮 | 变化 |
|---|---|---|---|
| secret-hygiene | 检查 43279 项 / 43181 通过 / 98 失败 | 检查 43412 项 / 43336 通过 / 76 失败 | 新增 98 → 76，全部是研究库快照里的 slug 连写不再报：`claude-mem` 75 → 66、`superpowers-evals` 17 → 6、`orca` 2 → 0 |
| evalset | 620 / 620 | 620 / 620 | 不变 |
| determinism | 1722 项 / 1713 通过 / 9 失败 | 同 | 不变 |
| web-design | 13 项 / 12 通过 / 1 失败 | 同 | 不变 |
| 其余 9 组 | 全部通过 | 全部通过 | 不变 |

- `openai-sk` 形态的命中 131 → 78，少掉的 53 处与改前实验逐条对得上；其余 7 类形态的命中数一条没变。
- `resume-match/raw/` 里那 4 处粘在 base64 块中间的串**仍然照报**（没有被规则放掉）。
- 没有任何命中指向 `llm-evalset/`、根 `CHANGELOG.md`、`.approvals.jsonl` 或 `tools/`。
- 整体仍是 10 组通过、3 组失败，红项都在别的项目（见补记一的归因），未处理；没有跑 `--update`。

### 补记四：深度检查（2026-12-26）

所有者指令"深度检查"。做了两件事：**本机回环实跑真实 HTTP 链路**（零成本），**独立只读审查员平行审查**本轮全部改动。全程未发任何真实模型请求、未读取或变动任何密钥。

**为什么要回环实跑**：自测里的传输层是桩函数（`fetchImpl`），"真的发一个 HTTP 请求"这件事此前从没被测过。第一次实跑暴露了 4 个缺口；审查员又找出 3 个我没看到的。全部已修、各有回归测试。

| # | 问题 | 来源 | 修复前的后果 | 修法 |
|---|---|---|---|---|
| 1 | 接口回 200 但没带 `usage`（或 token 数不是非负数）时，用量记成全 0 | 审查 I-1 | 费用闸算出 $0 永不触发；费用报表写 $0 而不是未知 | 用量带 `unknown` 标记：这个模型的费用记未知并点名；设了 token / 费用额度就拦下后续；NaN 用量同样处理 |
| 2 | 项目内密钥扫描漏掉 `.env`、`.env.local`、`.env.production`（`path.extname` 取不到它们的扩展名） | 审查 I-2 | 最可能放真密钥的文件不在扫描面，与"和工作区审计同一口径"不符 | 文件名以 `.env` 开头的也扫 |
| 3 | 只设 `--max-cost` / token 上限时，汇总与矩阵写"未设预算"；被这些额度拦下的轮次不计入被拒数；`run.json` 不存这些预算 | 回环实跑 + 审查 I-3 | 花了钱的运行，汇总说反了 | `run.json` 记全部预算；`deny()` 哪条额度拦的都计数；文案照实说 |
| 4 | 非 2xx 只留 `HTTP 400`，响应体里的说明被丢掉 | 回环实跑 + 审查 I-5 | 真跑被拒时分不出是模型名、参数还是额度 | 取响应体里的错误说明，去标签、限长、**脱敏**（密钥值本身与一切形似密钥的串都抹掉） |
| 5 | 非正常 `finish_reason` 不产生信号：`network_error` 被当成最终文本；空响应记成模型失败；被截断在矩阵里看不出 | 回环实跑 + 审查 I-4 | 供应商故障被归成模型缺陷；思考模型撞上输出上限被读成"模型不会" | `network_error` 等 → 未定·provider（重试）；空响应 → 未定·empty；被截断 / 被过滤 / 上下文超限有定论，但矩阵单列"非正常收尾"，`show` 写明原因 |
| 6 | 金额固定 4 位小数 | 回环实跑 | $0.00005 显示成 $0.0001（上限很小时差一倍） | ≥ $0.001 保留 4 位，更小的按实际位数写 |
| 7 | 响应头到了、读响应体时才超时 → 归成 parse 且不重试 | 审查 M-8 | 少一次本该有的重试 | 归 timeout 并照常重试 |
| 8 | 粗估漏算 `__default__` 的兜底返回；"上界"措辞过强 | 审查 M-2 / M-3 | 粗估偏小，又被当成严格上界 | 计入兜底返回；文案改成"粗估、不是严格上界" |
| 9 | 掩码带前 3 位——智谱 key 的前 3 位是真实十六进制 | 审查 M-5 | 报告里多露了 12 bit | 只留固定前缀，其余抹掉 |
| 10 | 程序版本仍是 1.4；README 写 14 种变异（实为 15）、"5xx 重试"（实为 500 / 502 / 503 / 504）；自测清理失败时静默 | 审查 M-9 / I-6 / M-7 / M-6 | 文档与实现不一致 | 版本 1.5；文档订正；清理失败计为一条失败断言 |
| 11 | 单次请求超时在命令行上没有开关（`run` 固定按 90 秒；提供方层的参数只有自测能传） | 审查员的预测（见本节末） | 思考模型跑多轮用例若成片超时，只能改代码 | 新增 `--timeout <毫秒>`（1000 毫秒～1 小时，默认仍 90 秒）；dry-run 写明设置，`manifest.json` 记下实际值；preflight 在真的 socket 上走一遍超时路径 |
| 12 | `history` 的时间列显示 UTC，表头没标时区；运行 id 用的是本地时间 | 收尾时只读复核（`history` 输出里 id 写 `123426`、时间列写 `04:34:26`） | 同一行里两个时间差 8 小时，读起来像"对不上"，查历史时会怀疑结果记错了时间 | 表头改为"时间(UTC)"（存储本来就是带时区的 ISO 时间，不动）；加一条自测断言 |

**固化为检查**：回环预检成了项目命令 `preflight`（`pnpm preflight`，也进了 `pnpm verify`）——在 `127.0.0.1` 起假端点，用占位串当凭证跑带 `--confirm` 的全链路，55 项检查（含 `--timeout` 在真 socket 上的超时路径）；写进 `docs/v1.2-plan.md`"每批执行前的固定动作"。

**变异验证**（只在临时副本里改，不碰项目文件）：

- 自测：14 个变异（逐个把修复改回旧逻辑）全部被对应的新断言抓到，没有一处"改回去了还绿"；时区标注那一个变异恰好只红新增的那一条。
- preflight：不带 Bearer 头、`tool_call_id` 错位、关掉重试、费用记 0——4 个变异全部转红。

**终态读数**（2026-12-26 12:48–12:55，加完 `--timeout`、修完时区标注、订正全部文档之后）：

| 命令 | 退出码 | 契约行 |
|---|---:|---|
| `pnpm verify`（typecheck + selftest + validate + preflight） | 0 | `selftest \| 断言 303 项 / 303 通过 / 0 失败`；`validate \| 检查 602 项 / 602 通过 / 0 失败`；`preflight \| 检查 55 项 / 55 通过 / 0 失败`；`tsc` 0 错误 |
| `node llm-evalset.mjs run --model oracle --agent all` | 0 | `run \| 轮次 130 项 / 130 通过 / 0 失败`（`results/20261226-124925-oracle-…`，真实请求 0 次） |
| `node llm-evalset.mjs audit`（`pnpm gate`） | 0 | `audit \| 检查 620 项 / 620 通过 / 0 失败` |
| `node tools/selftest.mjs` | 0 | 158 / 158 |
| `node tools/audit-secret-hygiene.mjs --root …/llm-evalset`（空基线、只读） | 0 | `audit: secret-hygiene \| 检查 1460 项 / 1460 通过 / 0 失败` |
| `node tools/audit-all.mjs`（工作区根，13 组） | 1（3 组红，都在别的项目） | `audit-all: 13 组 / 检查 13 项 / 10 通过 / 3 失败`；evalset 620 / 620；secret-hygiene 44204 / 44128 / 76——claude-mem 只读快照 66、superpowers-evals 快照 6、`resume-match/raw` 4；determinism 1723 / 1714 / 9（`mk-deploy/pdfjs` 与 `superagent-action-camp` 的随机数）；web-design 13 / 12 / 1（一项前端令牌纪律）。**0 条指向 `llm-evalset`、根 `CHANGELOG.md`、`.approvals.jsonl` 或 `tools/`** |

audit-all 这一轮跑在把上面这几行读数写回本表之前（跑的时候不改工作区文件，免得读数混入半截状态）；写回之后复扫一遍——见本节末"回填后复扫"。

**顺手处理**：

- 两份旧 oracle 结果（run.json 与 trial 文件里带旧 id 的连写）从工作区外移回 `results/`：根因（审计正则）已修，放回去不被任何扫描器报（上表的空基线扫描即证据）；`history` 恢复完整，旧 id 的轨迹仍可 `show`。
- `tools/README.md`：audit-evalset 行的过时数字订正（15 种变异、303 / 620）；openai-sk 已知边界补全（首字母大写的单词紧贴也漏、驼峰连写仍报）。`tools/lib.mjs` 同一处注释措辞跟上，规则未变——只动文案与注释。
- 文档：README、AGENTS.md、TASKS.md、`docs/v1.2-plan.md`（未定原因码、失败分类新增 TRUNCATED / USAGE_UNKNOWN、每批前加 `pnpm preflight`）、`.zcode/agents/model-evaluator.md`。

**审查员最看重的一条预测（尚未被真实请求证实）**：第一批真实请求最可能的翻车点是思考输出撞上 `max_tokens` 被截断——三个单次调用的 agent 上限只有 800 / 1200 / 1600，而 GLM-5.3-FLASH 的思考关不掉、DeepSeek 思考默认开。现在系统会把它单列出来，不会被读成"模型不会"；A 批跑完先看这一行。这不是测评台引入的：旗舰同样发这些上限、不设思考参数——若是真的，对旗舰也是发现。同一条预测的另一面是超时：90 秒的默认值对思考档位高的多轮用例可能不够，此前命令行上调不了——已加 `--timeout`，某批成片"未定·timeout"就调大后重跑该批并记进报告，不因此改判据。

**回填后复扫**（读数写回本文件与根 `CHANGELOG.md` 之后）：工作区 `secret-hygiene` 仍是 44204 / 44128 / 76，分布与上表逐条相同，没有一条提到 `llm-evalset`、`.approvals.jsonl`、根 `CHANGELOG.md` 或 `tools/`；`hygiene` 2115 / 2115、`links` 15 / 15；项目 `audit` 620 / 620、空基线密钥扫描 1460 / 1460。

### 补记五：长跑的安全网（2026-12-26，程序版本 1.6）

所有者指令"继续优化"。TASKS.md 里只剩 V1.2（付费试测，等凭证），于是把力气花在付费长跑最怕的三件事上——它们都还没被真实请求暴露过，而 D 批是 1300 轮次、近 4000 次请求的规模。全程离线，未发任何真实模型请求、未读取或变动任何密钥。

**此前的三处吃亏**：结果只在收尾时落一次盘，中途 Ctrl+C / 崩溃 / 断电，花过钱的结果一个都不剩；断了只能从头再花一遍；接口出事（凭证错、模型名错、限流）时所有轮次照跑不误。

| # | 此前 | 现在 |
|---|---|---|
| 1 | 整次运行收尾时才落盘，中断即全丢 | 开跑先写 `start.json`；每跑完一个轮次就原子写它的轨迹文件；收尾才写 `run.json` / `manifest.json` |
| 2 | Ctrl+C 直接死，没有收尾 | 不再发新的请求，在途的收完当前这一步即止，封盘为 `interrupted`（退出 130）；再按一次立即退出也不丢 |
| 3 | 被硬杀的运行读不出来（history 报"目录残留"） | 读命令按轨迹文件在内存里重建：状态 `running` + 横幅，只读不写盘；被预算拒掉的次数如实记"未知" |
| 4 | 断了只能重花钱 | `--resume <运行id>`：只补没跑完的轮次，预算接着算，`run.json` 记下分了几段；两道闸——请求预算已用完就拒绝、开跑后用例集 / agent 档案 / 模型登记变过（计划指纹对不上）就拒绝 |
| 5 | 全错照跑不误 | 熔断 `--abort-after <n>`：连续 n 个轮次没测成就自动停（真实模型默认 10）；预算耗尽不算，有判定就把连数清零 |
| 6 | 429 / 503 不看 `Retry-After` | 退避至少等够接口要求的时长（上限 30 秒，要求更长的在原因里写明） |
| 7 | 长跑看不到总体进度 | 每 10 个轮次一行进度汇总（通过 / 失败 / 未定 / 本段已发请求） |

没跑完的运行处处看得出来：`matrix` / `show` / `compare` / `export` 带横幅，`history` 状态列写明 interrupted / aborted / running，`diff` 提醒"差异可能只是因为没跑完"，证据分级按全部计划轮次算。

**新断言第一次跑就抓到 2 个真 bug，已修**：命令行路径下 `run.json` 里的轮次没有回填轨迹文件路径（横幅因此数不出"有结果的几个"）；分段记录被硬杀截断在半行时，下一段追加的内容会粘在坏行上一起丢掉。

**验证**：

- 自测 303 → 328（新增 25 项）；preflight 55 → 67（新增 12 项）。其中最要紧的一条是走真 HTTP 跑的：**跑到一半把 CLI 进程杀掉 → 轨迹文件还在盘上 → 读命令重建得出（只读）→ 续跑补齐为 completed、分两段，请求总数 = 两段之和**。
- 变异验证（只在临时副本里改）：18 个变异全部抓到——自测 14 个（不回填路径、分段不补换行、关熔断、熔断把预算也算进去、叫停后在途继续跑、续跑重跑已有结果、预算不接着算、不核对指纹、重建不出占位、没横幅、被拒次数写成 0、忽略 Retry-After、Retry-After 不设上限、show 去读不存在的轨迹），preflight 4 个（不逐轮落盘、续跑不带已有结果、默认不熔断、状态恒为 completed）。
- 过程里的两处失误如实记：新断言第一版有 6 条是我写错（结果对象里的行不带路径、HTTP 日期只有秒级精度、并发下第 4 个轮次在熔断前已起跑、预算测试用了会报错的桩、回环里没清请求计数），不是产品问题，逐条订正后才绿。

**没做 / 边界**：

- Ctrl+C 的信号处理本身没法在本机自动化验证（没有交互终端）。它与熔断走同一条"叫停"路径，那条路径有自测与回环实跑。
- 续跑不补"未定·timeout / http"这类已有结果的轮次——那是观测到的事实，不是没跑完；要重试它们得开新的运行。
- V1.5 之前的结果目录没有 `start.json`，读没问题，但不能续跑。

**终态读数**（2026-12-26）：

| 命令 | 退出码 | 契约行 |
|---|---:|---|
| `pnpm verify`（typecheck + selftest + validate + preflight） | 0 | `selftest \| 断言 328 项 / 328 通过 / 0 失败`；`validate \| 检查 602 项 / 602 通过 / 0 失败`；`preflight \| 检查 67 项 / 67 通过 / 0 失败`；`tsc` 0 错误 |
| `node llm-evalset.mjs run --model oracle --agent all` | 0 | `run \| 轮次 130 项 / 130 通过 / 0 失败`（`results/20261226-221351-oracle-…`，真实请求 0 次） |
| `node llm-evalset.mjs audit`（`pnpm gate`） | 0 | `audit \| 检查 620 项 / 620 通过 / 0 失败` |
| `node tools/selftest.mjs` | 0 | 158 / 158 |
| `node tools/audit-secret-hygiene.mjs --root …/llm-evalset`（空基线、只读） | 0 | `audit: secret-hygiene \| 检查 1593 项 / 1593 通过 / 0 失败` |
| `node tools/audit-all.mjs`（工作区根，13 组） | 1（3 组红：密钥扫描没启动，另两组在别的项目） | `audit-all: 13 组 / 检查 13 项 / 10 通过 / 3 失败`；evalset 620 / 620；hygiene 2115 / 2115；links 15 / 15；determinism 1724 / 1715 / 9（`mk-deploy/pdfjs` 与 `superagent-action-camp` 的随机数）；web-design 13 / 12 / 1（旗舰前端令牌纪律）。**0 条指向 `llm-evalset`、根 `CHANGELOG.md`、`.approvals.jsonl` 或 `tools/`**。secret-hygiene 这一组**没有读数**——`spawnSync node ETIMEDOUT`，撞上 audit-all 给每组的 10 分钟上限（之前三轮都在上限内跑完），单独重跑的结果见本节末 |

**没有做的**：未发任何真实模型请求；未读取、复制、移动或修改任何密钥（回环预检用的是占位串，只经子进程环境变量传入）；没有跑 `--update`、没有动审计基线。

**更正一处我自己的过程失误**：回环实跑第一次"卡住 6 分钟"不是产品问题，是我的测试台架把假端点和 `spawnSync` 放在了同一个进程里（`spawnSync` 阻塞事件循环，端点无法应答）——正是 `AGENTS.md` 里早已登记的 Windows 判例。换成独立进程后同一组场景 3 秒跑完。

**密钥扫描单独重跑**（只读，不带 `--update`）：`audit: secret-hygiene | 检查 44341 项 / 44265 通过 / 76 失败`，耗时 **20 分 05 秒**。76 条新增与补记四那一轮逐条相同——claude-mem 只读快照 66、superpowers-evals 快照 6、`resume-match/raw` 4；**0 条提到 `llm-evalset`、`.approvals.jsonl`、根 `CHANGELOG.md` 或 `tools/`**。

**要报给所有者的一件事**：工作区的文件比补记四那一轮多了一千多个（44204 → 44341），全工作区密钥扫描的用时翻过了 audit-all 给每组的 10 分钟上限（`tools/audit-all.mjs` 的 `spawnSync … timeout: 10 * 60 * 1000`）。后果是这一组在 audit-all 里不再有读数——不是假绿（防假绿形态③把它判成工具失败组，照实报 `FAIL(启动失败)`），但 Key 治理铁律的检查实际上从工作区总闸里掉了出去。调这个上限要改 `tools/`，属于所有者专项批准的范围，我没有动。

**回填后复扫**（1.6 的终态，读数写回本文件之前）：项目 `audit` 620 / 620、空基线密钥扫描 1593 / 1593、根 `hygiene` 2115 / 2115、`links` 15 / 15。

### 补记六：请求形态与旗舰对齐并锚住（2026-12-26～27，程序版本 1.7）

**起因**：所有者说「继续优化」。只读核对旗舰的模型客户端时发现，测评台发给模型的请求和旗舰实际发出去的不是同一份：

- 旗舰每个请求都带 `response_format: { type: 'text' }` 与 `tool_choice: 'auto'`（`personal-agent-next/packages/core/src/model/index.ts` 第 209–227 行），测评台不带 `response_format`；
- 旗舰单次请求超时 120 秒（同文件 `MODEL_TURN_TIMEOUT_MS`），测评台 90 秒；
- 那一段组装请求体的源码没有被任何档案的锚点盯着。

顺着"抄来的东西有没有出处"往下查，缺口比一开始看到的大：三个单次调用 agent 的输出上限（`pan-planner` 800、`pan-sense` 1200、`pan-advisor` 1600）和主循环的无效决策重试上限（`pan-executor` 3）都是从旗舰抄的数字，却都没有锚点——此前 `validate` 只要求"非 synthetic 档案的 provenance 非空"，不检查抄的是什么、出处是哪一段。补记四里审查员最看重的那条预测（思考输出撞上输出上限被截断）说的正是这几个数字，而它们此前是没人盯的。

**做了什么**：

1. **请求体附加字段** `protocol.requestExtras`：随每一次请求发出，照被测 agent 的真实客户端抄。四个 `pan-*` 档案填 `response_format: { type: 'text' }`。合入顺序：模型登记的 `requestDefaults` 先、档案后；两处都不许覆盖 `model / messages / tools / tool_choice / max_tokens / stream`（形态校验会拒）。
2. **每个 agent 自己的默认超时** `protocol.timeoutMs`：四个 `pan-*` 档案 120 秒；`core` 与 `aco-planner` 没写，用程序默认 90 秒。命令行 `--timeout` 压过两者。manifest 新增 `timeoutByAgent` 与 `requestExtrasByAgent`（每个 agent 实际生效的超时、附带的字段），`timeoutMs` 改记 `--timeout` 的值（没给记 null，不再冒充"用了某个值"）。续跑沿用原运行的超时：没给就沿用，给了不同的值会拒。
3. **出处要完整**（`validate` 检查）：锚点新增 `of`，写明这一段是档案里哪个字段的出处。取材于真实 agent 的档案，提示词、工具（有工具才要）、设了的 `maxOutputTokens / maxInvalidRetries / timeoutMs / requestExtras` 各要有一条——缺了不仅红，真实模型的运行也拒排。既有 14 条锚点补了 `of`，新登记 13 条（请求体形态 × 4、单回合超时 × 4、三个调用点的请求参数、主循环入参、主循环的模型回合请求——它不设输出上限，这也是抄来的协议事实，此前只靠"没人改"保证），锚点 17 → 30。
4. **抄来的值当着源码核一遍**（`drift`，12 项）：哈希只说明"源头自快照后没变"；新的一项核对"档案里抄的值还在锚点指的那一段里"——数值字段要在那一段里找到同名的数字，`requestExtras` 的每个键值都要原样出现。对不上就红，并说出两边各是多少。
5. **付费前看得见**：dry-run 多两行——"单次请求超时"（各 agent 实际用的值）、"请求体附带的字段"（哪些 agent 带什么、哪些不带）。
6. **`drift --print` 不再静默省略**：此前有锚点读不出源文件时，它照常退出 0、只是不打印那几行——把输出粘回档案就丢了锚点（连带它的 `of`）。现在一行都不打印、点名、退出 2。打印的每一行由一个纯函数拼（带着 `of`），命令行只是调用它。

**过程里的两处自纠**：

- 值核对第一版拿 `JSON.stringify` 的带引号键去比源码，四个档案全红——源码写的是 `type: 'text'`（对象键不带引号），是核对函数写错了，不是档案抄错了。两边归一成可比形态后转绿，并把这个真实形态钉进了自测。
- 变异验证抓出一条**假断言**："`--print` 保留锚点的 `of`"那条自测，查的是 `driftAll` 返回的数据行，根本没碰命令行的打印代码——把打印代码里的 `of` 删掉，自测照样全绿。已换成测打印函数本身的断言，外加一条走真命令行的检查。

**验证**：

- 自测 328 → 347（新增 19 项）；preflight 67 → 72（新增 5 项）。走真 HTTP 的一条：四个 `pan-*` agent 的每个请求都带 `response_format: { type: 'text' }`、`max_tokens` 各是 800 / 1200 / 1600、manifest 的超时是档案里的 120 秒；`aco-planner` 与 `core` 不带、90 秒；`--timeout 1000` 压过档案。
- 新检查在未对齐的档案上先红过一次（13 条，每个真实档案的提示词 / 工具 / 抄来的字面量都缺带 `of` 的锚点），对齐后转绿——检查确实在查东西。
- 锚点 30 个哈希全对；12 项值核对全绿（800 / 1200 / 1600 / 3 / 120000 × 4 / `response_format` × 4）。
- 变异验证（只在临时副本里把新逻辑改回旧写法）：29 个里 28 个抓到——自测 24 个（循环不带附加字段、提供方丢掉附加字段、附加字段排在 `requestDefaults` 之前、保留字段不设限、超时范围放宽、出处不强制、`of` 任意字符串、运行不理档案超时、manifest 的超时冒充默认值、manifest 不记每个 agent 的超时 / 附带字段、计划指纹不看协议、dry-run 两行文案、关掉值核对、数值对不上也放过、字段对不上也放过、自己编写的档案也核值、续跑不沿用超时、续跑允许换超时、dry-run 少一行、`--print` 丢 `of`、`--print` 静默省略、读不出来不标记），preflight 4 个（循环不带附加字段、运行不理档案超时、dry-run 少两行、manifest 不记附带的字段）。没抓到的那 1 个抓出的是上面那条假断言。

**没做 / 边界**：

- 行为类协议字段（`firstCallOnly` / `unknownTool` / `stopTools` / `toolNameStyle` / `promptRole`）不强制要锚点——它们是读真实循环的代码定的机制，不是抄数字。`toolNameStyle` 与 `tool_choice` 实际落在新加的"请求体形态"锚点的范围内。
- `aco-planner` 的请求形态没法对齐：它经 CLI 适配器走 stdin，真正发请求的是那个 CLI 自己的模型客户端，没有可锚定的源头。它沿用测评台默认（不带 `response_format`、90 秒），档案 `notes` 里如实写明——它的结果比旗舰四个 agent 多一层近似。
- 提示词与工具 schema 的"逐字相等"仍靠提取时的人工核对 + 哈希盯源头变化；这次只把"抄来的数字"做成了机械核对。
- `pan-executor` 的 `maxTurns: 8` 是测评台自己的上限，不是抄来的数字（旗舰一段里没有模型轮数上限，靠 token 预算 / 工具调用上限 14 / 240 秒墙钟兜底）——已在档案 `notes` 里写明，不要求锚点。
- V1.7 之前起跑、还没跑完的运行，续跑时各 agent 会按档案里的默认超时跑（此前一律 90 秒）。目前没有这样的运行。

**终态读数**（2026-12-27）：

| 命令 | 退出码 | 契约行 |
|---|---:|---|
| `pnpm verify`（typecheck + selftest + validate + preflight） | 0 | `selftest \| 断言 347 项 / 347 通过 / 0 失败`；`validate \| 检查 602 项 / 602 通过 / 0 失败`；`preflight \| 检查 72 项 / 72 通过 / 0 失败`；`tsc` 0 错误 |
| `node llm-evalset.mjs run --model oracle --agent all` | 0 | `run \| 轮次 130 项 / 130 通过 / 0 失败`（`results/20261227-060452-oracle-…`，真实请求 0 次） |
| `node llm-evalset.mjs audit`（`pnpm gate`） | 0 | `audit \| 检查 645 项 / 645 通过 / 0 失败`（`drift：30 个锚点 + 12 项抄来的值核对，共 42 项，0 项不一致`） |
| `node tools/selftest.mjs` | 0 | 全部通过 |
| `node tools/audit-secret-hygiene.mjs --root …/llm-evalset`（空基线、只读） | 0 | `audit: secret-hygiene \| 检查 1859 项 / 1859 通过 / 0 失败` |
| `node tools/audit-all.mjs`（工作区根，13 组） | 1（3 组红：密钥扫描没启动，另两组在别的项目） | `audit-all: 13 组 / 检查 13 项 / 10 通过 / 3 失败`；evalset 645 / 645；hygiene 2115 / 2115；links 15 / 15；determinism 1724 / 1715 / 9（`mk-deploy/pdfjs` 与 `superagent-action-camp` 的随机数）；web-design 13 / 12 / 1（旗舰前端令牌纪律）。**0 条指向 `llm-evalset`、根 `CHANGELOG.md`、`.approvals.jsonl` 或 `tools/`**。secret-hygiene 这一组仍**没有读数**——`spawnSync node ETIMEDOUT`，撞 audit-all 给每组的 10 分钟上限；单独重跑的结果见下 |

**密钥扫描单独重跑**（只读，不带 `--update`）：`audit: secret-hygiene | 检查 44607 项 / 44531 通过 / 76 失败`，耗时 **14 分 48 秒**。76 条新增与补记五逐条相同——claude-mem 只读快照 66、superpowers-evals 快照 6、`resume-match/raw` 4；**0 条提到 `llm-evalset`、`.approvals.jsonl`、根 `CHANGELOG.md` 或 `tools/`**。两轮都是单独跑才拿到读数：这个扫描的用时（15～20 分钟）已经稳定超过 audit-all 的 10 分钟上限，在总闸里它会一直"启动失败"——仍待所有者决定怎么调（见补记五）。

**回填后复扫**（1.7 的终态，这两段读数写回本文件与根 `CHANGELOG.md` 之后）：项目 `audit` 645 / 645、空基线密钥扫描 1859 / 1859、根 `hygiene` 2115 / 2115、`links` 15 / 15。

**没有做的**：未发任何真实模型请求；未读取、复制、移动或修改任何密钥；没有跑 `--update`、没有动审计基线。**没有动 `tools/`**：`tools/README.md` 的 audit-evalset 行写的是 328 / 620，现在是 347 / 645——这一行每一轮都在漂，改它要所有者专项批准，留给所有者决定（建议把易变的数字从登记册里拿掉，像 2026-11-19 对组数做的那样）。
