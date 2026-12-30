#!/usr/bin/env node
// llm-evalset.ts — 大模型 × agent 测评集系统的入口（零依赖；Node ≥22.18 原生剥类型直接跑，免构建）。
// 用法：node llm-evalset.ts <命令> [参数]（旧版 Node 请走 llm-evalset.mjs 启动壳，它会给出明确的版本提示；pnpm 脚本一律走启动壳）
// 每个命令的最后一行是契约行；缺失即假绿。普通输出与 --json 输出带的是同一道契约。
// 退出码：0 通过 / 1 有失败 / 2 用法或数据问题（含未确认的真实调用、查不到的结果）。
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, contractLine, loadRegistry } from './src/store.ts';
import { driftAll, printableAnchor, validateAll } from './src/validate.ts';
import { parseRegistry } from './src/schema.ts';
import { isRec } from './src/jsonschema.ts';
import { DEFAULT_ABORT_AFTER, appendSegment, assumptionsLine, beginResumeSegment, buildPlan, closeOpenSegments, closeRun, describeUnknown, executeRun, extrasLine, loadRun, makeRunId, openRun, prepareResume, pricingOf, readStart, reserveRunId, resumeRefusal, RUN_ID, salvageRun, samplingLine, stampOf, timeoutLine, writeTrial, type Plan, type PlanInput, type ResumePlan, type RunControl, type RunOutcome, acquireRunLock, judgeLock, lockRefusal, lockStatus, realLockEnv, reclaimFailedOpen, releaseRunLock, resolveRunDir } from './src/run.ts';
import { RequestLedger } from './src/ledger.ts';
import { budgetNote, haltBanner, renderCompare, renderMatrix, renderShow, summarize } from './src/report.ts';
import { DEFAULT_RETRIES, ORACLE_ID, isLoopback } from './src/providers.ts';
import { rateEntry, usableRates, usdText } from './src/pricing.ts';
import { callsCapWarning, estimatePlan, pricingForEstimate, renderEstimate } from './src/estimate.ts';
import { renderHistory, renderInspect } from './src/history.ts';
import { diffRuns, renderDiff } from './src/diff.ts';
import { exportCsv, exportJson, exportMarkdown } from './src/export.ts';
import { runSelftest } from './src/selftest.ts';
import { runPreflight } from './src/preflight.ts';
import { EVALSET_VERSION } from './src/config.ts';
import { guardWanted, installNetGuard } from './src/netguard.ts';
import type { RunBudgets, RunPricing, RunStatus, TrialRow } from './src/types.ts';

// 网络护栏（V1.8-15）：不发模型的命令（validate / drift / selftest / preflight / audit 与读命令）一律带——fetch 只许访问回环地址，
// "默认检查不请求公网"靠机制而不是靠自觉；run 默认不带（真实模型要走公网），预检 / 自测给拉起的 run 子进程设
// LLMEVAL_NET_GUARD=loopback-only——回环假端点照常，真实模型打不到。装在所有 import 之后、任何命令跑之前
if (guardWanted(process.argv[2] ?? '', process.env)) installNetGuard();

type LoadedRunLike = ReturnType<typeof loadRun>;

const HELP = `llm-evalset — 大模型 × agent 测评集系统

用法：node llm-evalset.ts <命令> [参数]

零成本（不发模型）：
  validate [--verbose]     校验档案、测评集、登记册、价格表与密钥形态；参考轨迹必过、变异与反例必被目标判据抓到；探针（什么都不做 / 只说不做 / 复述题面）必被抓住
  drift [--print]          提示词快照 vs 源文件锚点；--print 打印当前哈希（重新快照时粘贴进档案）
  models                   列出登记的模型与凭证环境变量是否就绪（只看有没有，不读值）
  run --model oracle       参考轨迹回放，应全过——零成本契约
  matrix [--run <id>] [--agent <id>]
  compare <modelA> <modelB> [--run <id>] [--agent <id>]     同一次运行里两个模型按用例×轮次配对
  show <用例id> [--run <id>] [--model <id>]                看某条用例的轨迹，定位到步
  history [--model <id>] [--agent <id>] [--limit <n>]      历史运行一览（通过率 / 请求 / 费用 / 状态）
  inspect --run <id>                                       一次运行的实验清单（manifest：配置、版本、预算）
  diff --base <runA> --target <runB>                       跨版本回归比较（用例集变了会明说不可比）
  export --run <id> --format md|csv|json                   报告导出到 stdout
  audit [--verbose]        离线总闸：validate + drift + 非空（给工作区 audit-all 用；零请求、不碰凭证）
  selftest [--quiet]       负向自测：坏样本必红
  preflight [--quiet]      付费前预检：本机回环假端点，让真实 HTTP 链路整条实跑一遍（含 --confirm 的全链路）；
                           零成本、不连外网、不用真实密钥——每一批付费试测前跑一次

花钱（须显式确认）：
  run --model <真实模型> [--model …] [--agent <id|all>] [--repeat <k>] [--case <id>] [--case <id> …]
      [--concurrency <n>] [--max-calls <n>] [--max-input-tokens <n>] [--max-output-tokens <n>]
      [--max-cost <usd>] [--retries <n>] [--run <id>] [--timeout <毫秒>] [--abort-after <n>]
      [--include-experimental] [--dry-run] [--confirm] [--quiet] [--json]
  run --resume <运行id> [--confirm] [--dry-run] [--accept-unknown-usage] [预算 / 并发 / 熔断参数可覆盖；单次请求超时沿用原运行]
      --case 可给多次：按用例清单精确圈定要跑的用例（分批试测按清单圈批）；不给 = 所选 agent 的全部有效用例
      不带 --confirm 只打印计划并退出；凭证只从进程环境按变量名读，不读任何文件
      --max-calls 是硬预算：每一次真实请求（含重试）发出前都先扣减，并发也越不过去
      每一次真实尝试都记进 results/<运行id>/requests.jsonl（发出去之前一行、有结果一行）：中断、硬杀、续跑都按它累计，不漏不重
      token 与费用预算在每一次尝试有了结果后入账，超限拦下后续轮次与后续重试——不承诺绝对上限，已发生的消耗如实保留
      拿不到用量的尝试（超时、网络错误、5xx、没报用量的 200、在途被中断）记未知：设了 token / 费用额度，闸即关闭、续跑不能绕过
      （4xx 是被拒、没跑模型：已知的零）；要带着未知续跑得显式加 --accept-unknown-usage（记进 manifest）
      --dry-run 与不带 --confirm 的计划里带 token 与费用粗估（粗估，非实测、不是严格上界；没登记价格、单价不可用的写未知）
      空响应、供应商没完成生成记未定（原因码 empty / provider）；它们报的用量照常入账（network_error 的 77/10 不会丢）
      被输出上限截断 / 被内容过滤有定论（多半是失败），矩阵单列"非正常收尾"——先看 show 的逐轮记录再下结论
      单次请求超时：各 agent 用档案里照真实客户端抄的默认值（旗舰 120 秒；没写的 90 秒），--timeout 统一覆盖（1000 毫秒～1 小时）
      计划里列出各 agent 实际用的超时与请求体附带的字段（照被测 agent 的真实客户端抄的，如 response_format）
      每跑完一个轮次就落盘：Ctrl+C 不再发新的请求（退避等待里的重试也取消）、在途收尾后封盘（退出 130），没轮到的轮次记未定·interrupted
      --resume 只补没跑完的轮次，预算与超时沿用原运行，此前的请求按流水账累计（预算 3 次的运行合计恰好发 3 次）；用例集 / agent 档案 / 模型登记开跑后变过就拒绝续跑
      --abort-after <n>：连续 n 个轮次没测成就自动停（真实模型默认 10，0 关闭）；没轮到的轮次记未定·aborted

通用：--root <目录>（默认本目录）--json（机器可读，带同一道契约）--help`;

interface CommandSpec { positional: number; options: string[]; booleans: string[] }
const COMMON: CommandSpec = { positional: 0, options: ['root'], booleans: ['json', 'help'] };
const COMMANDS: Record<string, CommandSpec> = {
  validate: { positional: 0, options: [], booleans: ['verbose'] },
  drift: { positional: 0, options: [], booleans: ['print', 'verbose'] },
  models: { positional: 0, options: [], booleans: [] },
  run: { positional: 0, options: ['model', 'agent', 'repeat', 'case', 'concurrency', 'max-calls', 'max-input-tokens', 'max-output-tokens', 'max-cost', 'retries', 'run', 'timeout', 'resume', 'abort-after'], booleans: ['dry-run', 'confirm', 'quiet', 'include-experimental', 'accept-unknown-usage'] },
  matrix: { positional: 0, options: ['run', 'agent'], booleans: [] },
  compare: { positional: 2, options: ['run', 'agent'], booleans: [] },
  show: { positional: 1, options: ['run', 'model'], booleans: [] },
  selftest: { positional: 0, options: [], booleans: ['quiet'] },
  preflight: { positional: 0, options: [], booleans: ['quiet'] },
  history: { positional: 0, options: ['model', 'agent', 'limit'], booleans: [] },
  inspect: { positional: 0, options: ['run'], booleans: [] },
  diff: { positional: 0, options: ['base', 'target'], booleans: [] },
  export: { positional: 0, options: ['run', 'format'], booleans: [] },
  audit: { positional: 0, options: [], booleans: ['verbose'] },
};

interface Args {
  values: Map<string, string[]>;
  flags: Set<string>;
  positional: string[];
  errors: string[];
}
const specOf = (cmd: string): CommandSpec => ({ positional: COMMANDS[cmd]?.positional ?? 0, options: [...COMMON.options, ...(COMMANDS[cmd]?.options ?? [])], booleans: [...COMMON.booleans, ...(COMMANDS[cmd]?.booleans ?? [])] });

/** 严格解析：只认白名单里的参数；选项要带值，开关不带；多余的、不认识的、重复的（--model 与 --case 除外）都报错。 */
const REPEATABLE = new Set(['model', 'case']);
function parseArgs(cmd: string, rest: string[]): Args {
  const spec = specOf(cmd);
  const args: Args = { values: new Map(), flags: new Set(), positional: [], errors: [] };
  const known = [...spec.options, ...spec.booleans];
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i] ?? '';
    if (a === '-h') { args.flags.add('help'); continue; }
    if (a.startsWith('--')) {
      const name = a.slice(2);
      if (spec.booleans.includes(name)) args.flags.add(name);
      else if (spec.options.includes(name)) {
        const value = rest[i + 1];
        if (value == null || value.startsWith('--')) args.errors.push(`--${name} 后面要跟一个值`);
        else {
          if (!REPEATABLE.has(name) && args.values.has(name)) args.errors.push(`--${name} 给了两次`);
          args.values.set(name, [...(args.values.get(name) ?? []), value]);
          i += 1;
        }
      } else args.errors.push(`不认识的参数 --${name}（${cmd} 认的是：${known.length > 0 ? known.map((k) => `--${k}`).join('、') : '只有通用参数'}）`);
    } else if (a !== '') args.positional.push(a);
  }
  if (args.positional.length !== spec.positional) {
    args.errors.push(spec.positional === 0 ? `${cmd} 不带位置参数（收到 ${args.positional.join(' ')}）` : `${cmd} 要 ${spec.positional} 个位置参数，收到 ${args.positional.length} 个`);
  }
  return args;
}

const out = (line = ''): void => { console.log(line); };
const say = (message: string): number => { console.error(`✗ ${message}\n\n${HELP}`); return 2; };
const hostOf = (baseUrl: string): string => { try { return new URL(baseUrl).host; } catch { return '(端点不是合法 URL)'; } };
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** 明细在前、契约行压尾。缺失即假绿。 */
function finish(cmd: string, unit: string, total: number, pass: number, fail: number): number {
  out(contractLine(cmd, unit, total, pass, fail));
  return fail > 0 ? 1 : 0;
}
/** --json：数据外面套一层，把同一道契约带出来——机器读的输出也不能缺完成状态 */
function finishJson(cmd: string, unit: string, total: number, pass: number, fail: number, data: unknown): number {
  out(JSON.stringify({ contract: contractLine(cmd, unit, total, pass, fail), summary: { command: cmd, unit, total, pass, fail, ok: fail === 0 }, data }, null, 2));
  return fail > 0 ? 1 : 0;
}
const printItems = (items: Array<{ label: string; ok: boolean; detail: string }>, verbose: boolean): string[] =>
  items.filter((it) => verbose || !it.ok).map((it) => `  ${it.ok ? '✓' : '✗'} ${it.label}${it.detail !== '' ? `  ${it.detail}` : ''}`);

/** 用法错误：带着一句人话抛到顶层，由顶层打印并退出 2 */
class Usage extends Error {
  override name = 'Usage';
}
/** 整数参数：只认十进制非负整数，且在安全整数范围内。不合法就抛用法错误（而不是悄悄用默认值）。 */
function intArg(raw: string | null, name: string, min: number, max = Number.MAX_SAFE_INTEGER): number | null {
  if (raw == null) return null;
  const bad = (why: string): never => { throw new Usage(`${name} ${why}，收到 ${JSON.stringify(raw)}`); };
  if (!/^\d+$/.test(raw)) bad('要是非负整数');
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) bad('超出了安全整数范围');
  if (n < min) bad(`不能小于 ${min}`);
  if (n > max) bad(`不能大于 ${max}`);
  return n;
}
const one = (args: Args, name: string): string | null => args.values.get(name)?.[0] ?? null;
/** 费用这类小数参数：正的有限小数，别的都算用法错误 */
function costArg(raw: string | null, name: string): number | null {
  if (raw == null) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Usage(`${name} 要是正的小数（美元），收到 ${JSON.stringify(raw)}`);
  return n;
}

async function main(): Promise<number> {
  const [cmd = ''] = process.argv.slice(2);
  const rest = process.argv.slice(3);
  if (cmd === '' || cmd === 'help') { out(HELP); return 0; }
  const args = parseArgs(cmd, rest);
  if (args.flags.has('help') || COMMANDS[cmd] == null) {
    if (COMMANDS[cmd] == null && cmd !== '') return say(`不认识的命令：${cmd}`);
    out(HELP);
    return 0;
  }
  if (args.errors.length > 0) return say(args.errors.join('；'));
  const json = args.flags.has('json');
  const root = one(args, 'root') ?? ROOT;

  if (cmd === 'validate') {
    const report = await validateAll(root);
    if (json) return finishJson('validate', '检查', report.total, report.pass, report.fail, {
      // agents 是运行时用的 Map（序列化成空对象没意义），机器可读输出里不带它
      items: report.items, total: report.total, pass: report.pass, fail: report.fail, summary: report.summary, stats: report.stats,
    });
    const lines = printItems(report.items, args.flags.has('verbose'));
    // 汇总行总是打印：规模、反例构成、变异统计与"从没被坏样本触发过的判据"不该藏在 --verbose 里
    out([...(lines.length > 0 ? lines.concat('') : []), ...report.summary].join('\n'));
    return finish('validate', '检查', report.total, report.pass, report.fail);
  }

  if (cmd === 'drift') {
    const { items, digests } = driftAll(root);
    if (args.flags.has('print')) {
      // 供重新快照时粘贴进档案的 provenance；sha256 是源文件当前这一段的哈希。
      // 有锚点读不出源文件时给不出哈希：不静默省略（粘回去就丢了这条锚点），什么都不打印，点名退出 2
      const unreadable = items.filter((x) => x.unreadable === true);
      if (unreadable.length > 0) {
        console.error(`✗ drift --print：有 ${unreadable.length} 个锚点读不出源文件，给不出它们的哈希，这里一行都不打印（免得粘回去丢了锚点）。先按 drift 的红项修好 start / end（或把项目移回原处），再重新快照：\n${unreadable.map((x) => `  ${x.label}  ${x.detail}`).join('\n')}`);
        return 2;
      }
      const today = new Date().toISOString().slice(0, 10);
      for (const d of digests) out(JSON.stringify(printableAnchor(d, today)));
      return 0;
    }
    const fail = items.filter((x) => !x.ok).length;
    if (json) return finishJson('drift', '锚点', items.length, items.length - fail, fail, { items });
    out(printItems(items, args.flags.has('verbose')).join('\n'));
    return finish('drift', '锚点', items.length, items.length - fail, fail);
  }

  if (cmd === 'models') {
    let registry;
    try { registry = parseRegistry(loadRegistry(root)); } catch (e) { return say(errorMessage(e)); }
    const rows = registry.value.models.map((m) => ({
      id: m.id, model: m.model, endpoint: hostOf(m.baseUrl),
      // 只报"有没有设"，绝不输出值
      credential: m.apiKeyEnv == null ? (isLoopback(m.baseUrl) ? '回环地址，无需密钥' : '未登记 apiKeyEnv')
        : process.env[m.apiKeyEnv] ? `已设置 ${m.apiKeyEnv}` : `未设置 ${m.apiKeyEnv}`,
      note: m.note ?? '',
    }));
    rows.push({ id: ORACLE_ID, model: '参考轨迹回放', endpoint: '本地', credential: '不需要', note: '零成本，不是模型' });
    if (json) return finishJson('models', '模型', rows.length, rows.length, 0, rows);
    out(`${'模型'.padEnd(16)}${'供应商模型名'.padEnd(22)}${'端点'.padEnd(34)}凭证`);
    for (const r of rows) out(`${r.id.padEnd(16)}${r.model.padEnd(22)}${r.endpoint.padEnd(34)}${r.credential}${r.note !== '' ? `  ${r.note}` : ''}`);
    out('真实跑测前请由所有者在当前进程环境里设好对应变量（系统不读任何 .env 文件）。');
    return finish('models', '模型', rows.length, rows.length, 0);
  }

  if (cmd === 'run') {
    const resumeId = one(args, 'resume');
    if (resumeId != null && !RUN_ID.test(resumeId)) return say(`--resume 不合法：只许字母、数字、点、下划线、加号与连字符，且以字母或数字开头（收到 ${JSON.stringify(resumeId)}）`);
    const modelIds = args.values.get('model') ?? [];
    const repeatRaw = intArg(one(args, 'repeat') ?? '1', '--repeat', 1);
    const concurrencyRaw = intArg(one(args, 'concurrency'), '--concurrency', 1);
    const maxCallsRaw = intArg(one(args, 'max-calls'), '--max-calls', 0);
    const retriesRaw = intArg(one(args, 'retries'), '--retries', 0, 10);
    // 单次请求超时：--timeout 给了就对全部 agent 生效；不给时各 agent 用自己档案 protocol.timeoutMs（照真实客户端抄的），档案没写用程序默认。
    // 思考档位高的模型跑多轮用例，默认值可能不够——成片"未定·timeout"时由所有者按批调大
    const timeoutArg = intArg(one(args, 'timeout'), '--timeout', 1000, 3_600_000);
    const abortAfterRaw = intArg(one(args, 'abort-after'), '--abort-after', 0, 1_000_000);
    if (modelIds.length === 0 && resumeId == null) return say('run 需要 --model <id|oracle>（可给多个 --model）；续跑用 --resume <运行id>');
    const runName = one(args, 'run');
    if (runName != null && !RUN_ID.test(runName)) return say(`--run 不合法：只许字母、数字、点、下划线、加号与连字符，且以字母或数字开头（收到 ${JSON.stringify(runName)}）`);
    if (resumeId != null) {
      // 续跑沿用原运行的计划：改计划的参数一个都不收（要换计划就开一次新的运行）
      const reshaping = (['model', 'agent', 'case', 'repeat', 'retries', 'run'] as const).filter((k) => args.values.has(k)).map((k) => `--${k}`)
        .concat(args.flags.has('include-experimental') ? ['--include-experimental'] : []);
      if (reshaping.length > 0) return say(`续跑沿用原运行的计划，不要再给 ${reshaping.join(' / ')}——要换计划就开一次新的运行`);
    }
    let plan: Plan;
    let input: PlanInput | null = null;
    let runId = '';
    let dir = '';
    let createdAt = '';
    let prior: TrialRow[] = [];
    let resume: ResumePlan | null = null;
    // 只读还是真写（V1.9-04）：--dry-run、以及真实模型没带 --confirm（只打印计划）都是只读，不拿锁；
    // 其余——带 --confirm、oracle 回放、只封盘的续跑——都要先拿这个运行的排他写入权，而且要在读续跑计划与预算之前拿：
    // 两个进程各自读到"还剩一次额度"就各发一次。只凭 start.json 里的模型名单判断有没有真实模型（不碰流水账与预算）
    const explicitDry = args.flags.has('dry-run');
    const resumeDir = resumeId == null ? null : resolveRunDir(root, resumeId);
    const peekReal = resumeId != null
      ? (readStart(resumeDir?.dir ?? '')?.plan.models ?? []).some((m) => m !== ORACLE_ID)
      : modelIds.some((m) => m !== ORACLE_ID);
    let locked = false;
    const release = (): void => { if (locked && dir !== '') { locked = false; releaseRunLock(dir); } };
    process.on('exit', release); // 收尾 / 出错封盘之后各放一次；硬退出（再按一次 Ctrl+C）时这里兜底
    if (!explicitDry && (args.flags.has('confirm') || !peekReal)) {
      if (resumeId != null && resumeDir != null) {
        if (resumeDir.error != null) return say(resumeDir.error);
        // 目录都不在：让下面报"没有可续跑的运行"，这里不建任何东西
        if (fs.existsSync(resumeDir.dir)) {
          const got = acquireRunLock(resumeDir.dir, resumeId);
          if (!got.ok) return say(lockRefusal(resumeId, got.status));
          locked = true;
          if (got.reclaimed != null) out(`⚠ 回收了残留的锁：${judgeLock(got.reclaimed, realLockEnv()).detail}。`);
        }
      }
    }
    // 只读的时候把锁的状态报出来（不拿、不写）
    const seenLock = resumeId != null && !locked && resumeDir != null && resumeDir.error == null && fs.existsSync(resumeDir.dir) ? lockStatus(resumeDir.dir) : null;
    if (resumeId != null) {
      const rp = prepareResume(root, resumeId);
      if ('error' in rp) return say(rp.error);
      plan = rp.plan; runId = rp.runId; dir = rp.dir; prior = rp.prior; resume = rp; createdAt = rp.start.createdAt;
      // 流水账里序号重复：两个进程同时给这个运行记过账，账目不可信——明确拒绝，不带着一本坏账往下跑
      if (resume.spent.duplicates > 0 && !explicitDry) {
        return say(`续跑被拒：这个运行的请求流水账里有 ${resume.spent.duplicates} 行的序号与前面的重复——两个进程同时给它记过账，序号不再唯一。这份结果只读保留；请开一次新的运行`);
      }
    } else {
      const agentRaw = one(args, 'agent');
      const agents = agentRaw == null || agentRaw === 'all' ? ('all' as const) : agentRaw.split(',').map((s) => s.trim()).filter((s) => s !== '');
      if (agents !== 'all' && agents.length === 0) return say('--agent 给了个空列表');
      const repeat = repeatRaw ?? 1;
      const retries = retriesRaw ?? DEFAULT_RETRIES;
      input = { models: modelIds, agents, repeat, caseIds: args.values.get('case') ?? undefined, retries, includeExperimental: args.flags.has('include-experimental') };
      plan = buildPlan(root, input);
      if (plan.problems.length > 0) {
        for (const p of plan.problems) out(`  ✗ ${p}`);
        out(contractLine('run', '计划问题', plan.problems.length, 0, plan.problems.length));
        return 2; // 用法 / 数据问题：先跑 validate
      }
    }
    if (plan.trials === 0) return say('计划里一个轮次都没有——没有可跑的用例');

    // 续跑沿用原运行的单次请求超时（和预算一样）：没给就沿用；给了不同的值就拒——两段的超时不一样，结果不能混在一份运行里
    const originalTimeout = resume?.start.timeoutMs ?? null;
    if (resume != null && timeoutArg != null && timeoutArg !== originalTimeout) {
      return say(`续跑沿用原运行的单次请求超时（原运行：${originalTimeout != null ? `${originalTimeout / 1000} 秒` : '没给 --timeout，各 agent 用档案里的默认值'}），不要再给不同的 --timeout——要换超时就开一次新的运行`);
    }
    const timeoutMs: number | null = timeoutArg ?? originalTimeout;

    const real = plan.models.filter((m) => m.cfg != null);
    // 续跑没给预算参数就沿用原运行的；预算是对整次运行说的，此前分段用掉的接着算
    const inherited = resume?.start.budgets ?? null;
    const maxCalls = maxCallsRaw ?? inherited?.maxCalls ?? null;
    const maxInTok = intArg(one(args, 'max-input-tokens'), '--max-input-tokens', 1) ?? inherited?.maxInputTokens ?? null;
    const maxOutTok = intArg(one(args, 'max-output-tokens'), '--max-output-tokens', 1) ?? inherited?.maxOutputTokens ?? null;
    let maxCost: number | null = null;
    try { maxCost = costArg(one(args, 'max-cost'), '--max-cost') ?? inherited?.maxCost ?? null; } catch (e) { return say(e instanceof Error ? e.message : String(e)); }
    const abortAfter = abortAfterRaw ?? (real.length > 0 ? DEFAULT_ABORT_AFTER : 0);
    if (resume != null && maxCalls != null && resume.spent.requests >= maxCalls) {
      return say(`请求预算已经用完：上限 ${maxCalls} 次，此前已发 ${resume.spent.requests} 次——要继续就给一个更大的 --max-calls`);
    }
    const budgets: RunBudgets = { maxCalls, maxInputTokens: maxInTok, maxOutputTokens: maxOutTok, maxCost };
    // 续跑：此前的消耗按请求流水账逐笔带回（V1.8-01）；--accept-unknown-usage 是所有者明确接受此前的未知用量
    const acceptUnknown = args.flags.has('accept-unknown-usage');
    const carry = resume == null ? undefined : { requests: resume.spent.requests, denied: resume.spent.denied, usages: resume.spent.usages };
    const refused = real.length > 0 && !args.flags.has('confirm');
    const resumeSpentLine = (r: ResumePlan): string => r.spent.ledger
      ? `此前分段：已发请求 ${r.spent.requests} 次（${r.spent.legacyUnknown ? '流水账与此前记录里较大的数；这次运行含 V1.8 之前没有流水账的旧段，实际数可能更多' : '按请求流水账'}）、被预算拒掉 ${r.spent.denied} 次${r.spent.unknown.length > 0 ? `、用量未知 ${r.spent.unknown.length} 次` : ''}。`
      : real.length === 0
        ? `此前分段：已发请求 ${r.spent.requests} 次、被预算拒掉 ${r.spent.denied} 次（这次运行没有请求流水账；oracle 回放不发请求）。`
        : `此前分段：落盘的轮次合计发过 ${r.spent.requests} 次请求（这次运行没有请求流水账——V1.8 之前跑的${r.spent.legacyUnknown ? '，被中断重跑的轮次发过的请求不在内，实际数可能更多' : ''}）${r.spent.deniedKnown ? `、被预算拒掉 ${r.spent.denied} 次` : '、被预算拒掉的次数查不到'}。`;
    if (resume != null && resume.spent.crossCheck.length > 0) {
      for (const p of resume.spent.crossCheck) out(`  ⚠ 账目交叉核对有出入：${p}`);
    }
    if (resume != null && resume.spent.unknown.length > 0) {
      out(`  ⚠ 此前的分段里有 ${resume.spent.unknown.length} 次尝试拿不到用量（token 与费用无从入账）：${describeUnknown(resume.spent.unknown)}`);
    }
    // 续跑的拒跑理由（旧格式带预算 / 未知用量带额度未接受）：只在真要发请求时拦，dry-run 与未确认只提示
    const refusal = resume == null ? null : resumeRefusal(resume.spent, budgets, resume.toRun, acceptUnknown);
    if (refusal != null && !explicitDry && !refused) return say(refusal);
    if (resume != null && resume.toRun === 0 && !explicitDry) {
      // 没有要跑的轮次、只是封盘：不开新段，但上一段（被硬杀停在"开了没关"的）照样幂等地补上实际数字
      closeOpenSegments(dir);
    }
    if (resume != null && resume.toRun === 0 && !explicitDry) {
      // 该跑的都有结果了，只是没封盘（比如被硬杀在最后几个轮次之后）：不发任何请求，直接封盘。
      // acceptUnknownUsage 照实传（没有带 --accept-unknown-usage 就是 false）：封盘不等于所有者接受了此前的未知用量，
      // 不能在 run.json / manifest 里留下"已接受"的假记录（独立审查 I-1）
      const sealed = await executeRun({ plan, prior, carry, acceptUnknownUsage: acceptUnknown, concurrency: concurrencyRaw ?? 4, maxCalls, maxInputTokens: maxInTok, maxOutputTokens: maxOutTok, maxCost, timeoutMs, root, rates: resume?.start.pricing?.rates });
      const sealedRun = closeRun(root, runId, plan, sealed, 'completed', createdAt);
      release();
      const sealedPass = sealedRun.trials.filter((t) => t.status === 'pass').length;
      out(`没有要跑的轮次：不发任何请求，这次运行直接封盘为 completed（结果目录 results/${runId}）。`);
      if (json) finishJson('run', '轮次', sealedRun.trials.length, sealedPass, sealedRun.trials.length - sealedPass, { ...sealedRun, requests: sealed.requests, budgetMax: sealed.budgetMax, budgetDenied: sealed.budgetDenied, status: 'completed', halt: null });
      else { out(renderMatrix(sealedRun)); finish('run', '轮次', sealedRun.trials.length, sealedPass, sealedRun.trials.length - sealedPass); }
      return sealedRun.trials.length - sealedPass > 0 ? 1 : 0;
    }
    // 价格表：--max-cost 的可用性检查与下面的 token / 费用粗估共用（没有价格表不是错，只是费用未知）。
    // 续跑按开跑时记下的单价（start.json）：这一段的预算闸用的就是它——两段之间改过价格表，不能让预检与粗估按新价、闸按旧价（独立审查 M-6）
    const priced = pricingForEstimate(root);
    const recordedRates = resume?.start.pricing ?? null;
    if (maxCost != null) {
      if (real.length === 0) return say('--max-cost 只对真实模型有意义（oracle 不发请求）');
      const missing: string[] = [];
      for (const m of real) {
        if (m.cfg == null) continue;
        if (recordedRates != null) {
          if (recordedRates.rates[m.id] == null) missing.push(`${m.id}（${m.cfg.model}）：开跑时记下的单价里没有它（价格表核对于 ${recordedRates.checkedAt}）`);
          continue;
        }
        const registered = rateEntry(priced.pricing, m.cfg.model, m.id) !== undefined;
        if (usableRates(priced.pricing, m.cfg.model, m.id) == null) missing.push(`${m.id}（${m.cfg.model}）：${priced.problem ?? (registered ? '单价不可用（不是非负数）' : '没登记价格')}`);
      }
      if (missing.length > 0) return say(`--max-cost 需要可用的单价，但这些模型没有：${missing.join('、')}——费用上限无从谈起（算不出费用的闸拦不住任何请求），所以拒绝起跑。${recordedRates != null ? '续跑沿用开跑时记下的单价，改价格表也补不上；' : '先补 / 修 models/pricing.json（validate 会报红），或'}去掉 --max-cost`);
    }
    if (explicitDry || refused) {
      // 请求闸低于调用上界：付费前就要看见（V1.2 的旧命令就是这么把自己截断的）。续跑只比剩余轮次，上界要另算——这里不比，免得误报
      const capWarning = resume == null ? callsCapWarning(maxCalls, plan.maxCalls) : null;
      out(`计划：${plan.models.map((m) => m.id).join('、')} × ${plan.agents.map((a) => `${a.id}（${a.cases.length} 条）`).join('、')}，每条重复 ${plan.repeat} 次`);
      if (resume != null) out(`续跑 ${runId}：计划 ${plan.trials} 个轮次，已有结果 ${prior.length} 个，这次要跑 ${resume.toRun} 个${resume.redo > 0 ? `（其中 ${resume.redo} 个是被中断 / 熔断截断的，重跑）` : ''}。`);
      out(`共 ${plan.trials} 轮次；真实模型调用上界 ${plan.maxCalls} 次（Σ 用例 × 各自最大轮数 × 真实模型数 × 重复），含重试最坏 ${plan.maxAttempts} 次（重试 ${plan.retries} 次）。`);
      const budgetLines = [
        maxCalls == null ? null : `请求最多 ${maxCalls} 次（--max-calls）`,
        maxInTok == null ? null : `输入 token ≤${maxInTok}`,
        maxOutTok == null ? null : `输出 token ≤${maxOutTok}`,
        maxCost == null ? null : `费用 ≤$${usdText(maxCost)}（按价格表折算；token 与费用在响应后入账，不承诺绝对上限）`,
      ].filter((s) => s != null);
      const inheritedAll = resume != null && maxCallsRaw == null && one(args, 'max-cost') == null && one(args, 'max-input-tokens') == null && one(args, 'max-output-tokens') == null;
      out(`${inheritedAll ? '预算（续跑沿用原运行的设置）' : '预算'}：${budgetLines.length > 0 ? `${budgetLines.join('；')}。` : `未设置——上界就是上面这个数${real.length > 0 ? '，建议先设 --max-calls' : ''}。`}`);
      if (capWarning != null) out(`  ⚠ ${capWarning}`);
      out(`熔断：${abortAfter > 0 ? `连续 ${abortAfter} 个轮次没测成就自动停` : '关闭'}（--abort-after）。`);
      if (resume != null) out(resumeSpentLine(resume));
      // 请求形态当着所有者摆出来：各 agent 实际用的超时、请求体里附带哪些字段（照被测 agent 的真实客户端抄的）
      out(`单次请求超时：${timeoutLine(plan.agents, timeoutMs)}。`);
      out(`请求体附带的字段：${extrasLine(plan.agents)}。`);
      // 采样参数（V1.19）：温度、top_p、种子、思考档位哪些是随请求体发出去的，哪些用的是供应商的默认值
      out(`采样参数：${samplingLine(plan)}。`);
      // 循环协议里哪些是没在真实客户端里核实过的测评台假设（V1.8-12）——付费前就要看见
      if (assumptionsLine(plan.agents) !== '') out(assumptionsLine(plan.agents));
      // 付费前先给 token 与费用粗估（上界口径；没登记价格、单价不可用、价格表读不出来的都写未知并给原因）——每批真实试测前要拿它定预算
      for (const line of renderEstimate(estimatePlan(plan, priced.pricing, priced.problem, recordedRates))) out(line);
      if (recordedRates != null) out(`（续跑按开跑时记下的单价粗估：价格表核对于 ${recordedRates.checkedAt}，与这一段的预算闸同一份）`);
      if (resume != null && resume.toRun < plan.trials) out(`（续跑只跑剩下的 ${resume.toRun} / ${plan.trials} 个轮次：上面的粗估按这个比例折算）`);
      // 锁的状态只在只读时报：有活进程在写，就说明"要真的续跑得等它"
      if (seenLock != null && seenLock.state !== 'free') {
        out(seenLock.state === 'live' ? `⚠ 这个运行正被别的进程写着（${seenLock.detail}）：这里只读、不拿锁——要真的续跑，等它收尾。`
          : seenLock.state === 'stale' ? `⚠ 这个运行留着一把残留的锁（${seenLock.detail}）：真的续跑时会自动回收。`
            : `⚠ ${seenLock.detail}：真的续跑会被拒，直到确认没有进程在跑它、删掉那把锁。`);
      }
      if (refused && !explicitDry) {
        out('未加 --confirm：真实模型会花钱，这里只打印计划。确认无误后加 --confirm 再跑。');
        out(contractLine('run', '待确认', 1, 0, 1));
        return 2;
      }
      out(contractLine('run', 'dry-run 计划', 1, 1, 0));
      return 0;
    }
    // 带 --confirm 起跑时同样提一声：上限低于调用上界不一定错（可以有意压得比最坏情况低），但跑的人得知道后半批可能被自己的闸拦下
    const capWarningAtStart = resume == null ? callsCapWarning(maxCalls, plan.maxCalls) : null;
    if (capWarningAtStart != null) out(`⚠ ${capWarningAtStart}`);
    // 开跑先落 start.json：此后每跑完一个轮次立刻写它的轨迹文件——中途 Ctrl+C / 崩溃 / 断电，花过钱的轮次都还在盘上
    let segmentStart = new Date().toISOString();
    // 这次运行用的价格表版本与各模型单价（V1.8-09）：开跑那一刻记进 start.json；预算闸、费用报表、续跑都用这一份——
    // 跑的过程中或两段之间改了价格表，这次实验不会被悄悄重算
    let runPricing: RunPricing | null = null;
    if (resume == null) {
      createdAt = segmentStart;
      runId = reserveRunId(root, runName ?? makeRunId(plan), runName != null);
      runPricing = pricingOf(root, plan.models);
      try {
        // 目录独占创建 + 先立锁再写开跑记录（V1.9-04）：同名并发只成一个
        dir = openRun(root, runId, { schemaVersion: 1, runId, createdAt, programVersion: EVALSET_VERSION, plan: stampOf(plan, input ?? undefined), plannedTrials: plan.trials, budgets, concurrency: concurrencyRaw ?? 4, timeoutMs, abortAfter, ...(runPricing != null ? { pricing: runPricing } : {}) }, { lock: true });
        locked = true;
      } catch (e) {
        // 开跑记录都没写下来：没有发过任何请求、也没有任何结果——这时才回收空目录（V1.8-11）。写过一次请求就不删；
        // 目录是别的进程刚抢建的也不回收（同名并发只成一个）
        reclaimFailedOpen(path.join(root, 'results', runId), e);
        throw e;
      }
      appendSegment(dir, { startedAt: segmentStart, endedAt: null, trials: 0, requests: 0 });
    } else {
      // 续跑先幂等地关掉上一段（被硬杀的那一段停在"开了没关"：按流水账把它的实际数字补上），再开新的一段——顺序不能反（见 beginResumeSegment）。
      // 这次运行含 V1.8 之前的旧段（没有流水账；旧运行本身，或者此前某一次续跑留下了 legacyPrior）：新段也记上 legacyPrior——
      // 段一收尾就以最后一条为准，只靠上一段的那一行不够；之后的续跑都认得"这次运行含旧段"，带着预算一律拒
      segmentStart = beginResumeSegment(dir, new Date(), resume.spent.legacyUnknown).segmentStart;
      // 续跑沿用开跑时记下的价格版本；V1.8 之前开的运行没有记（runPricing 为 null）：预算闸退回读当前价格表，报表明说"没有记下各模型用的单价"
      runPricing = readStart(dir)?.pricing ?? null;
    }
    // 请求流水账：每一次真实尝试各一行（发出去之前 / 有结果 / 被拒 / 取消），续跑从上一段的最大序号接着编
    const ledger = new RequestLedger(dir, segmentStart);
    const control: RunControl = { stop: null };
    // Ctrl+C / 终端关闭：不再发新的请求，在途的收完当前这一步即止，然后封盘；再按一次立即退出（已完成的轮次逐个落了盘，不会丢）
    const onSignal = (sig: string): void => {
      if (control.stop != null) {
        // 用户明确要求立即退出：这是全项目唯一允许硬退的地方（Windows 判例的例外）——
        // 已完成的轮次逐个落了盘，硬退不丢数据；出口用同步写，免得管道里的字还没出去进程就没了
        fs.writeSync(1, `\n再次收到 ${sig}：立即退出。已完成的轮次都已逐个落盘；之后用 run --resume ${runId} 续跑。\n`);
        settled = true;
        process.exit(130);
      }
      control.stop = { reason: 'interrupted', message: '收到中断信号（Ctrl+C / 终端关闭）：不再发新的请求' };
      out(`\n收到 ${sig}：不再发新的请求，等在途的请求收尾后落盘（再按一次立即退出，已完成的轮次不会丢）。`);
    };
    const onSigint = (): void => onSignal('SIGINT');
    const onSighup = (): void => onSignal('SIGHUP');
    process.on('SIGINT', onSigint);
    process.on('SIGHUP', onSighup);
    const tally = { pass: 0, fail: 0, indeterminate: 0, requests: 0 };
    let results: RunOutcome;
    try {
      results = await executeRun({
        plan,
        concurrency: concurrencyRaw ?? 4,
        maxCalls,
        maxInputTokens: maxInTok,
        maxOutputTokens: maxOutTok,
        maxCost,
        timeoutMs,
        root,
        rates: runPricing?.rates,
        control,
        abortAfter,
        prior,
        carry,
        acceptUnknownUsage: acceptUnknown,
        ledger,
        onTrial: (result, done, total) => {
          writeTrial(dir, result, new Date().toISOString(), segmentStart);
          if (args.flags.has('quiet') || json) return;
          const row = result.row;
          if (row.status === 'pass') tally.pass += 1; else if (row.status === 'indeterminate') tally.indeterminate += 1; else tally.fail += 1;
          tally.requests += row.metrics?.requests ?? 0;
          const mark = row.status === 'pass' ? '✓' : row.status === 'indeterminate' ? '—' : '✗';
          const why = row.status === 'indeterminate' ? `（未定：${row.reason?.code ?? ''}）` : row.failure !== '' ? `（${row.failure}）` : '';
          out(`  ${mark} [${done}/${total}] ${row.model} ${row.agent} ${row.caseId}#${row.trial}${why}`);
          if (done % 10 === 0 && done < total) out(`  —— 进度 ${done}/${total}：通过 ${tally.pass}、失败 ${tally.fail}、未定 ${tally.indeterminate}；本段已发请求 ${tally.requests} 次`);
        },
      });
    } catch (e) {
      // 程序自身在途中出了错：已经落盘的轮次收成一份"被中断"的结果，别让花过钱的轮次只剩半截目录
      process.off('SIGINT', onSigint);
      process.off('SIGHUP', onSighup);
      ledger.close();
      // 开跑记录（start.json）已经写下：这是一次开始了的运行，不回收目录——没发过请求也保留下来、封成 interrupted（V1.8-11）
      const salvaged = salvageRun(dir, plan, segmentStart, `程序在执行途中出错：${errorMessage(e)}——已完成的轮次已落盘`);
      appendSegment(dir, { startedAt: segmentStart, endedAt: salvaged.endedAt, trials: salvaged.ran.trials, requests: salvaged.ran.requests });
      closeRun(root, runId, plan, salvaged, 'interrupted', createdAt);
      release();
      console.error(`✗ 命令执行出错；已完成的轮次已封成 interrupted（results/${runId}），续跑：run --resume ${runId}`);
      throw e;
    }
    process.off('SIGINT', onSigint);
    process.off('SIGHUP', onSighup);
    ledger.close();
    const status: RunStatus = results.halt == null ? 'completed' : results.halt.reason;
    appendSegment(dir, { startedAt: segmentStart, endedAt: results.endedAt, trials: results.ran.trials, requests: results.ran.requests });
    const run = closeRun(root, runId, plan, results, status, createdAt);
    release();
    const pass = results.trials.filter((r) => r.row.status === 'pass').length;
    const indeterminate = results.trials.filter((r) => r.row.status === 'indeterminate').length;
    // 设了什么预算就说什么：只设费用 / token 上限时不能写成"未设预算"（2026-12-26 深度检查）
    const budget = budgetNote(budgets, results.budgetDenied);
    const requests = `实际请求 ${results.requests} 次${budget != null ? `（${budget}）` : '（未设预算）'}`;
    // 用量未知的尝试：汇总里点出来（哪个模型、哪一轮次看 inspect / 流水账）
    const unknownNote = run.ledger != null && run.ledger.unknown > 0 ? `；其中 ${run.ledger.unknown} 次拿不到用量（token 与费用只含报了的那部分${run.unknownAttempts != null ? '，明细：inspect / requests.jsonl' : ''}）` : '';
    // 被中断：退出 130（惯例）；其余照常——有没通过的轮次就是 1
    const exit = status === 'interrupted' ? 130 : results.trials.length - pass > 0 ? 1 : 0;
    const banner = haltBanner(run);
    if (json) {
      finishJson('run', '轮次', results.trials.length, pass, results.trials.length - pass, { ...run, requests: results.requests, budgetMax: results.budgetMax, budgetDenied: results.budgetDenied, status, halt: results.halt ?? null, banner });
      return exit;
    }
    if (banner != null) out(banner);
    if (status !== 'completed') out(`已完成的轮次都已落盘。续跑：node llm-evalset.mjs run --resume ${runId} --confirm`);
    out(renderMatrix(run));
    out(`${requests}${unknownNote}。结果目录：${path.join('results', runId)}（其中未定 ${indeterminate} 条——未定不计入通过率）`);
    finish('run', '轮次', results.trials.length, pass, results.trials.length - pass);
    return exit;
  }

  if (cmd === 'matrix') {
    let loaded;
    try { loaded = loadRun(root, one(args, 'run')); } catch (e) { return say(errorMessage(e)); }
    const agent = one(args, 'agent');
    if (agent != null && !loaded.run.agents.includes(agent)) {
      out(`这次运行（${loaded.run.runId}）里没有 agent ${agent}：有的是 ${loaded.run.agents.join('、')}`);
      out(contractLine('matrix', '运行', 1, 0, 1));
      return 2; // 查不到不是"通过"
    }
    const summary = summarize(loaded.run);
    if (json) {
      return finishJson('matrix', '运行', 1, 1, 0, {
        runId: loaded.run.runId, repeat: loaded.run.repeat,
        cells: [...summary.cells.values()].filter((c) => agent == null || c.agent === agent).map(reportCell),
        // 仪器（V1.19）：接口自报的模型与指纹（run.json）、随请求体发出的采样参数（manifest）——读 JSON 的调用方与看文本的人拿到同一份结论
        served: loaded.run.served ?? null,
        sampling: isRec(loaded.manifest?.sampling) ? loaded.manifest.sampling : null,
      });
    }
    out(renderMatrix(loaded.run, { agent: agent ?? undefined }));
    return finish('matrix', '运行', 1, 1, 0);
  }

  if (cmd === 'compare') {
    const [modelA = '', modelB = ''] = args.positional;
    let loaded;
    try { loaded = loadRun(root, one(args, 'run')); } catch (e) { return say(errorMessage(e)); }
    const compared = renderCompare(loaded.run, modelA, modelB, { agent: one(args, 'agent') ?? undefined });
    if (json) return finishJson('compare', '可比配对', compared.pairs, compared.pairs, 0, compared.data);
    out(compared.text);
    out(contractLine('compare', '可比配对', compared.pairs, compared.pairs, 0));
    return compared.pairs > 0 ? 0 : 2; // 零配对无从比较，不是"结果一致"
  }

  if (cmd === 'show') {
    const caseId = args.positional[0] ?? '';
    let loaded;
    try { loaded = loadRun(root, one(args, 'run')); } catch (e) { return say(errorMessage(e)); }
    const shown = renderShow(loaded.run, caseId, loaded.dir, { model: one(args, 'model') ?? undefined });
    if (json) return finishJson('show', '轮次', shown.trials, shown.trials, 0, { runId: loaded.run.runId, caseId, trials: shown.rows });
    out(shown.text);
    out(contractLine('show', '轮次', shown.trials, shown.trials, 0));
    return shown.trials > 0 ? 0 : 2;
  }

  if (cmd === 'preflight') {
    // 付费前预检：本机回环假端点，让真实 HTTP 链路整条实跑一遍。零成本——只连 127.0.0.1，不用真实密钥（占位串只经子进程环境传入）
    const report = await runPreflight(root);
    if (json) return finishJson('preflight', '检查', report.total, report.pass, report.fail, { failures: report.failures });
    if (!args.flags.has('quiet')) out(report.lines.join('\n'));
    return finish('preflight', '检查', report.total, report.pass, report.fail);
  }

  if (cmd === 'selftest') {
    const report = await runSelftest();
    if (json) return finishJson('selftest', '断言', report.total, report.pass, report.fail, report);
    if (!args.flags.has('quiet')) out(report.lines.join('\n'));
    return finish('selftest', '断言', report.total, report.pass, report.fail);
  }

  if (cmd === 'audit') {
    // V1.5-02：给工作区 audit-all 用的离线总闸 = validate（数据 + 参考轨迹 + 变异 + 反例目标 + 登记册 + 价格表）
    // + drift（提示词快照 vs 源头锚点）+ 非空检查（空测评集在 validate 里没有天然的红，这里拦下）。
    // 全程确定性、零请求、不碰凭证、不写 results/。
    const report = await validateAll(root);
    const drift = driftAll(root);
    const nonEmpty = { label: '测评集非空', ok: report.stats.cases > 0, detail: report.stats.cases > 0 ? `有效用例 ${report.stats.cases} 条` : '没有任何有效用例——validate 对空集没有失败项，audit 在这里拦下（先按 README「怎么加」写用例）' };
    const items = [...report.items, ...drift.items, nonEmpty];
    const fail = items.filter((x) => !x.ok).length;
    if (json) {
      return finishJson('audit', '检查', items.length, items.length - fail, fail, {
        validateSummary: report.summary, stats: report.stats, driftItems: drift.items.length, nonEmpty: report.stats.cases > 0,
      });
    }
    // 哈希核对一项一个锚点；另有"抄来的值与出处一致"的核对项（每个档案、每个抄来的协议字面量一项）
    const driftLine = `drift：${drift.digests.length} 个锚点 + ${drift.items.length - drift.digests.length} 项抄来的值核对，共 ${drift.items.length} 项，${drift.items.filter((x) => !x.ok).length} 项不一致`;
    out([printItems(items, args.flags.has('verbose')).join('\n'), '', ...report.summary, driftLine, `测评集非空：${nonEmpty.detail}`].join('\n'));
    return finish('audit', '检查', items.length, items.length - fail, fail);
  }

  if (cmd === 'history') {
    const limitRaw = intArg(one(args, 'limit') ?? '20', '--limit', 1, 1000);
    const limit = limitRaw ?? 20;
    const hist = renderHistory(root, { model: one(args, 'model') ?? undefined, agent: one(args, 'agent') ?? undefined, limit });
    if (json) return finishJson('history', '运行', hist.total, hist.total - hist.bad, hist.bad, { runs: hist.text });
    out(hist.text.join('\n'));
    return finish('history', '运行', hist.total, hist.total - hist.bad, hist.bad); // 读不出来的运行算失败，不冒充查到了
  }

  if (cmd === 'inspect') {
    const runId = one(args, 'run');
    if (runId == null) return say('inspect 需要 --run <runId>（先跑 history 看有哪些）');
    try {
      const insp = renderInspect(root, runId);
      if (json) return finishJson('inspect', '字段', insp.fields + 1, insp.fields + 1, 0, { lines: insp.text });
      out(insp.text.join('\n'));
      return finish('inspect', '字段', insp.fields + 1, insp.fields + 1, 0);
    } catch (e) { return say(errorMessage(e)); }
  }

  if (cmd === 'diff') {
    const baseId = one(args, 'base');
    const targetId = one(args, 'target');
    if (baseId == null || targetId == null) return say('diff 需要 --base <runA> --target <runB>（两次运行都先跑过并落盘）');
    let loadedBase: LoadedRunLike; let loadedTarget: LoadedRunLike;
    try { loadedBase = loadRun(root, baseId); loadedTarget = loadRun(root, targetId); } catch (e) { return say(errorMessage(e)); }
    // 比较前先核对实验范围（模型 / agent / 用例 / 重复 / 程序 / 档案与用例摘要 / 源码 / 价格表版本），只在共同范围上给数字（V1.8-07）
    const d = diffRuns(loadedBase.run, loadedTarget.run, { base: loadedBase.manifest, target: loadedTarget.manifest });
    if (json) return finishJson('diff', '可比用例', d.caseLevel.compared, d.caseLevel.both + d.caseLevel.failToPass.length, d.caseLevel.passToFail.length, d);
    out(renderDiff(d).join('\n'));
    // 可比口径的契约行：两边都过 + 已修复算"过"；新增失败算"失败"；不可比如实带出
    const total = d.caseLevel.compared;
    const fail = d.caseLevel.passToFail.length;
    out(contractLine('diff', '可比用例', total, total - fail, fail));
    return d.comparable ? (fail > 0 ? 1 : 0) : 2; // 不可直接比较（含共同范围为空、全是未定）：用法层面的警示，退出 2，不生成改善 / 退化结论
  }

  if (cmd === 'export') {
    const runId = one(args, 'run');
    const format = one(args, 'format') ?? 'md';
    if (runId == null) return say('export 需要 --run <runId> 与 --format md|csv|json');
    if (!['md', 'csv', 'json'].includes(format)) return say(`--format 只认 md / csv / json（收到 ${JSON.stringify(format)}）`);
    let loaded: LoadedRunLike;
    try { loaded = loadRun(root, runId); } catch (e) { return say(errorMessage(e)); }
    if (format === 'csv') {
      const csv = exportCsv(loaded.run);
      out(csv.trimEnd()); // 契约行不是 csv 的一部分，另起一行带出
      return finish('export', '行', loaded.run.trials.length, loaded.run.trials.length, 0);
    }
    if (format === 'json') {
      const payload = exportJson(loaded.run, loaded.dir);
      out(payload.trimEnd());
      return finish('export', '轮次', loaded.run.trials.length, loaded.run.trials.length, 0);
    }
    out(exportMarkdown(loaded.run, loaded.dir).trimEnd());
    return finish('export', '轮次', loaded.run.trials.length, loaded.run.trials.length, 0);
  }

  return say(`不认识的命令：${cmd}`);
}

type CellLike = { model: string; agent: string; judged: number; passes: number; indeterminate: number; pass1: number | null; ci: [number, number] | null; ciByCase: [number, number] | null; passK: number | null; inputTokens: number; outputTokens: number; latencyMs: number; requests: number | null; retries: number | null; level: string; levelReasons: string[]; usageUnknown: number; abnormal: Map<string, number>; allPass: number; allFail: number; mixed: number };
const reportCell = (c: CellLike) => ({
  model: c.model, agent: c.agent, judged: c.judged, passes: c.passes, indeterminate: c.indeterminate,
  // 区间（V1.19）：ciByCase 按用例聚类、为准；ci 按轮次算、偏窄，只作对照（字段名沿用，老调用方不断）
  pass1: c.pass1, ci: c.ci, ciByCase: c.ciByCase, passK: c.passK, inputTokens: c.inputTokens, outputTokens: c.outputTokens, latencyMs: c.latencyMs,
  requests: c.requests, retries: c.retries, evidenceLevel: c.level, levelReasons: c.levelReasons,
  usageUnknown: c.usageUnknown, abnormal: Object.fromEntries(c.abnormal),
  // 分辨力画像（V1.19）：全过 / 全败 / 时好时坏的用例数
  allPass: c.allPass, allFail: c.allFail, mixed: c.mixed,
});

// 防假绿：命令还没跑完事件循环就空了（某个 await 悬空），进程会以 0 静默退出——这里把它变成退出码 1 与一句说明。
let settled = false;
process.on('beforeExit', () => {
  if (settled) return;
  settled = true;
  console.error('✗ 命令没有跑完就退出了：有 await 悬空或卡死（事件循环空了）。这不是通过。');
  process.exitCode = 1;
});

main().then((code) => { settled = true; process.exitCode = code; }, (e: unknown) => {
  settled = true;
  if (e instanceof Usage) { process.exitCode = say(e.message); return; }
  console.error(`✗ 命令执行出错：${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  process.exitCode = 2;
});
