// src/run.ts — 跑测评：排计划 →（真实模型必须显式确认）→ 并发执行 → 落盘。
// 每次运行 = 模型 × agent × 用例 × 重复。结果按 (模型, agent, 用例, 轮次) 对齐，供 matrix / compare / show 读。
// 落盘纪律（2026-12-26）：开了就花钱的运行，结果不能等到跑完才写盘。此前整次运行只在收尾时落一次盘，
// 中途 Ctrl+C / 崩溃 / 断电，花过钱的轮次一个都不剩。现在：
//   开跑先写 start.json（计划指纹与设置）→ 每跑完一个轮次立刻原子写它的轨迹文件 → 收尾才写 run.json / manifest.json。
//   Ctrl+C / 熔断：不再发新的请求，没轮到的轮次记未定；进程被硬杀：读命令按轨迹文件重建，续跑接着补。
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAgents, loadRegistry, loadSets } from './store.ts';
import { parseAgent, parseCase, parseRegistry, registryProblems } from './schema.ts';
import { runCase } from './loop.ts';
import { DEFAULT_RETRIES, DEFAULT_TIMEOUT_MS, ORACLE_ID, createOpenAiCompat, createOracle, samplingOf, type AttemptHooks } from './providers.ts';
import { CallBudget, type CarrySpent } from './budget.ts';
import { judge } from './judge.ts';
import { costWithRates, loadPricing, usableRates, type Rates } from './pricing.ts';
import { EVALSET_VERSION } from './config.ts';
import { RequestLedger, UNKNOWN_USAGE, duplicateLines, ledgerProblems, readLedger, type AttemptRef, type AttemptSlot, type LedgerSummary } from './ledger.ts';
import { sourceRevision } from './revision.ts';
import type { Agent, CaseDef, ModelConfig, Observation, Rec, RunBudgets, RunHalt, RunLedger, RunPricing, RunRecord, RunScope, RunSegment, RunStatus, SamplingInfo, ServedInfo, SourceRevision, TrialRow, Usage } from './types.ts';

const uniq = (list: string[]): string[] => [...new Set(list)];

/** 接口自报的模型与指纹汇总（V1.19）：按登记的模型 id 归并各轮次 metrics 里的自报名；没有任何一轮追踪过就是 null（旧结果、oracle 回放）。
 *  reported = 报了的轮数（轮次里的模型调用数减去没报的） */
export function servedOf(rows: TrialRow[]): ServedInfo | null {
  const models: Record<string, Set<string>> = {};
  const fingerprints = new Set<string>();
  let reported = 0; let unreported = 0; let tracked = false;
  for (const t of rows) {
    const served = t.metrics?.served;
    if (served == null) continue;
    tracked = true;
    // 登记过的每个模型 id 都有一项：接口一个名字都没报的是空数组（与轮次级一致）——读的人分得清"这个模型没报"和"没这个模型"
    const names = (models[t.model] ??= new Set<string>());
    for (const name of served.models) names.add(name);
    for (const fp of served.fingerprints) fingerprints.add(fp);
    unreported += served.unreported;
    reported += Math.max(0, (t.metrics?.turns ?? served.unreported) - served.unreported);
  }
  if (!tracked) return null;
  return { models: Object.fromEntries(Object.entries(models).map(([id, set]) => [id, [...set].sort()])), fingerprints: [...fingerprints].sort(), reported, unreported };
}

/** 每个「模型 × agent」组合实际随请求体发出的采样字段（V1.19）：不重跑就能回答"那次是在哪个分布上跑的"；没发的字段就是供应商的默认值 */
export function samplingOfPlan(plan: Plan): Record<string, SamplingInfo> {
  return Object.fromEntries(plan.models.flatMap((m) => plan.agents.map((a) => [`${m.id}|${a.id}`, samplingOf(m.cfg, a.agent.contract.protocol?.requestExtras ?? {})])));
}

/** dry-run 里"采样参数"那一行（V1.19）：每个「模型 × agent」组合实际随请求体发出的采样字段；没发的就是供应商的默认值 */
export function samplingLine(plan: Plan): string {
  const map = samplingOfPlan(plan);
  const groups = new Map<string, string[]>();
  for (const [combo, info] of Object.entries(map)) {
    const key = Object.entries(info.sent).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join('、') || '采样字段都没发';
    groups.set(key, [...(groups.get(key) ?? []), combo]);
  }
  const total = Object.keys(map).length;
  return `${[...groups].map(([key, combos]) => `${combos.length === total ? '全部组合' : combos.join('、')}：${key}`).join('；')}（没列出的采样字段没有随请求体发出，用的是供应商的默认值）`;
}
const statusOf = (c: CaseDef): string => c.status ?? 'active';
/** 运行 ID 只许这些字符：不含路径分隔符，也就不可能越出 results/ */
export const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,119}$/;

/** 熔断默认阈值（真实模型）：连续这么多个轮次没测成就自动停。oracle 回放不设——它没测成只会是数据问题 */
export const DEFAULT_ABORT_AFTER = 10;
/** 熔断不认的未定：预算耗尽是你自己设的闸，参考轨迹用完是数据问题——都不是"接口出事了" */
const BREAKER_IGNORED = new Set(['budget', 'oracle_exhausted']);
const NO_METRICS: TrialRow['metrics'] = { turns: 0, toolCalls: 0, latencyMs: 0, inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, reasoningTokens: 0, requests: 0, retries: 0 };

export interface PlanAgent { id: string; agent: Agent; cases: CaseDef[]; /** 这个 agent 的测评集里定义了哪些维度（全部有效用例，不只是这次选中的）——证据分级看覆盖 */ dimensions: string[]; /** 档案里登记的必测维度（V1.8-06）：证据分级只看它们 */ required: string[] }
export interface Plan {
  problems: string[];
  models: Array<{ id: string; cfg: ModelConfig | null }>;
  agents: PlanAgent[];
  repeat: number;
  trials: number;
  /** 真实模型调用次数的上界 = Σ(用例 × 该用例的最大轮数) × 真实模型数 × 重复；oracle 不发请求，不计 */
  maxCalls: number;
  /** 含重试的最坏尝试数 = maxCalls × (重试次数 + 1) */
  maxAttempts: number;
  retries: number;
}

export interface PlanInput { models: string[]; agents?: string | string[]; repeat: number; caseId?: string; caseIds?: string[]; retries?: number; includeExperimental?: boolean }

/** 排计划。选中范围内有数据毛病就拒跑（先跑 validate）——坏数据不该花钱。
 *  --case 可给多次：按用例清单精确圈定要跑的用例（分批试测就是按清单圈批的）；不给 = 所选 agent 的全部有效用例。 */
export function buildPlan(root: string, input: PlanInput): Plan {
  const problems: string[] = [];
  const wanted = input.agents == null || input.agents === 'all' ? null : Array.isArray(input.agents) ? input.agents : [input.agents];
  const picked = input.caseIds != null ? input.caseIds : input.caseId != null ? [input.caseId] : null;
  const loaded = loadAgents(root).map(({ agent: raw, rel }) => ({ rel, ...parseAgent(raw) }));
  if (wanted != null) for (const id of wanted) {
    if (!loaded.some((x) => x.value.id === id)) problems.push(`没有 id 为 ${id} 的 agent 档案（有的是：${loaded.map((x) => x.value.id).join('、')}）`);
  }
  const registry = parseRegistry(loadRegistry(root));
  const registered = new Map(registry.value.models.map((m) => [m.id, m]));
  const models = uniq(input.models).map((id): Plan['models'][number] | null => {
    if (id === ORACLE_ID) return { id, cfg: null };
    const cfg = registered.get(id);
    if (cfg == null) { problems.push(`模型 ${id} 没有登记（有的是：${[...registered.keys()].join('、')}、${ORACLE_ID}）`); return null; }
    return { id, cfg };
  }).filter((m): m is NonNullable<typeof m> => m != null);
  problems.push(...registryProblems({ models: models.map((m) => m.cfg).filter((c): c is ModelConfig => c != null) }));

  const sets = loadSets(root);
  const plan: PlanAgent[] = [];
  for (const { value: agent, problems: ap, rel } of loaded) {
    if (wanted != null && !wanted.includes(agent.id)) continue;
    if (ap.length > 0) { problems.push(...ap.map((m) => `${agent.id !== '' ? agent.id : rel}：${m}`)); continue; }
    // 已废弃的用例不跑；待校准的用例默认不跑（--include-experimental 才跑）
    const all = sets.filter((s) => s.agentId === agent.id).flatMap((s) => (Array.isArray(s.cases) ? s.cases : []))
      .map((raw) => parseCase(raw, agent))
      .filter(({ value }) => statusOf(value) !== 'deprecated' && (input.includeExperimental === true || statusOf(value) === 'active'));
    const cases = all.filter((c) => picked == null || picked.includes(c.value.id));
    // 只给了 --case：自动定位到拥有这些用例的 agent，别的 agent 不算"没有用例"
    if (picked != null && wanted == null && cases.length === 0) continue;
    if (cases.length === 0) {
      problems.push(picked != null ? `agent ${agent.id} 下没有选中的用例（--case 给的是 ${picked.join('、')}）` : `agent ${agent.id} 没有可跑的用例（sets/${agent.id}/ 里没有 active 状态的用例）`);
      continue;
    }
    for (const c of cases) problems.push(...c.problems.map((m) => `${m}`));
    const dimensions = uniq(all.map(({ value }) => value.dimension)).sort();
    plan.push({ id: agent.id, agent, cases: cases.map((c) => c.value), dimensions, required: [...(agent.requiredDimensions ?? [])] });
  }
  // 点名了却没进计划的用例逐个报出：不存在、已废弃、待校准（没带 --include-experimental）、或不在所选 agent 下
  const planned = new Set(plan.flatMap((a) => a.cases.map((c) => c.id)));
  for (const id of picked ?? []) if (!planned.has(id)) problems.push(`没有用例 ${id}（或它已废弃 / 待校准${wanted != null ? '，或不在所选 agent 下' : ''}）`);
  const trials = plan.reduce((s, a) => s + a.cases.length, 0) * models.length * input.repeat;
  const turnsOf = (a: PlanAgent, c: CaseDef): number => c.maxTurns ?? a.agent.contract.protocol?.maxTurns ?? 4;
  const realModels = models.filter((m) => m.cfg != null).length;
  const maxCalls = plan.reduce((s, a) => s + a.cases.reduce((t, c) => t + turnsOf(a, c), 0), 0) * realModels * input.repeat;
  const retries = input.retries ?? DEFAULT_RETRIES;
  return { problems: uniq(problems), models, agents: plan, repeat: input.repeat, trials, maxCalls, maxAttempts: maxCalls * (retries + 1), retries };
}

const canonical = (v: unknown): unknown => (Array.isArray(v) ? v.map(canonical)
  : v != null && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])])) : v);

/** 计划指纹：影响请求的模型登记字段 + agent 契约 + 用例定义 + 重复次数，规范化后取哈希。
 *  续跑时重建的计划对不上它就拒绝——两段之间用例 / 提示词 / 模型登记变过的结果，不能混在一份运行里。 */
export function planFingerprint(plan: Plan): string {
  const material = canonical({
    models: plan.models.map((m) => (m.cfg == null ? { id: m.id, oracle: true }
      : { id: m.id, provider: m.cfg.provider, baseUrl: m.cfg.baseUrl, model: m.cfg.model, apiKeyEnv: m.cfg.apiKeyEnv ?? null, requestDefaults: m.cfg.requestDefaults ?? null }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    agents: plan.agents.map((a) => ({ id: a.id, contract: a.agent.contract, cases: a.cases })).sort((a, b) => a.id.localeCompare(b.id)),
    repeat: plan.repeat,
  });
  return createHash('sha256').update(JSON.stringify(material)).digest('hex');
}

/** 声明为测评台假设的循环协议（V1.8-12）：agent id →（字段 → 原因）。没有假设的 agent 不出现 */
export function protocolAssumptionsOf(plan: Plan): Record<string, Record<string, string>> {
  return Object.fromEntries(plan.agents
    .map((a) => [a.id, a.agent.protocolAssumptions] as const)
    .filter(([, assumed]) => assumed != null && Object.values(assumed).some((why) => typeof why === 'string' && why.trim() !== ''))
    .map(([id, assumed]) => [id, Object.fromEntries(Object.entries(assumed ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].trim() !== ''))]));
}

/** 实验范围（V1.8-07）：每个 agent 的档案（提示词 / 工具 / 协议）+ 该 agent 全部用例 的摘要，连同计划指纹一起落进 run.json。
 *  跨运行比较据此核对两边测的是不是同一份东西——同一个用例 id 的判据、world 或档案变过，摘要就对不上。 */
export function scopeOf(plan: Plan): RunScope {
  return {
    fingerprint: planFingerprint(plan),
    agents: Object.fromEntries(plan.agents.map((a) => [a.id, { digest: createHash('sha256').update(JSON.stringify(canonical({ contract: a.agent.contract, cases: a.cases }))).digest('hex'), cases: a.cases.map((c) => c.id) }])),
  };
}

const pad2 = (n: number): string => String(n).padStart(2, '0');
/** 自动起名的长度上限：给撞名顺延的 -2 / -3 留出地方，连后缀一起不超过 RUN_ID 允许的 120 字 */
const AUTO_RUN_ID_MAX = 116;
export function makeRunId(plan: Plan, d: Date = new Date()): string {
  const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  const full = `${stamp}-${plan.models.map((m) => m.id).join('+')}-${plan.agents.map((a) => a.id).join('+')}`;
  // 三个模型 × 六个 agent 就有 122 字，会被 RUN_ID 拒掉（V1.8 引入的回归）：超长就截短，接上全名的 8 位短哈希——不同的计划仍是不同的名字
  if (full.length <= AUTO_RUN_ID_MAX) return full;
  const tag = createHash('sha256').update(full).digest('hex').slice(0, 8);
  return `${full.slice(0, AUTO_RUN_ID_MAX - 9).replace(/\+$/, '')}-${tag}`;
}

// ---------- 轮次槽位 ----------

interface Job { model: Plan['models'][number]; agent: Agent; agentId: string; caseDef: CaseDef; trial: number }
export interface TrialResult { row: TrialRow; obs: Observation | null; /** 轨迹文件落盘的时刻（读回时有；内存里的结果没有） */ at?: string; /** 哪一段写的（V1.8 起的轨迹文件有；V1.8 之前的没有）——读回时放在这里，不混进 row */ segment?: string }

const jobsOf = (plan: Plan): Job[] => {
  const jobs: Job[] = [];
  for (const model of plan.models) for (const a of plan.agents) for (const caseDef of a.cases) for (let trial = 1; trial <= plan.repeat; trial += 1) jobs.push({ model, agent: a.agent, agentId: a.id, caseDef, trial });
  return jobs;
};
const jobKey = (model: string, agent: string, caseId: string, trial: number): string => `${model}|${agent}|${caseId}|${trial}`;
export const trialKey = (row: Pick<TrialRow, 'model' | 'agent' | 'caseId' | 'trial'>): string => jobKey(row.model, row.agent, row.caseId, row.trial);
/** 这个轮次算不算"有了结果、不用再跑"：被中断 / 熔断截断的不算，续跑要补上 */
export const isFinal = (row: TrialRow): boolean => !(row.status === 'indeterminate' && (row.reason?.code === 'interrupted' || row.reason?.code === 'aborted'));
const bySlot = (x: TrialResult, y: TrialResult): number => x.row.model.localeCompare(y.row.model) || x.row.agent.localeCompare(y.row.agent)
  || x.row.caseId.localeCompare(y.row.caseId) || x.row.trial - y.row.trial;

/** 没轮到就停了的轮次：未定，没有轨迹文件 */
const notRun = (job: Job, stop: { reason: RunHalt['reason']; message: string }): TrialResult => ({
  obs: null,
  row: { model: job.model.id, agent: job.agentId, caseId: job.caseDef.id, title: job.caseDef.title, dimension: job.caseDef.dimension, trial: job.trial,
    status: 'indeterminate', failure: '', reason: { code: stop.reason, message: stop.message }, failed: [], metrics: { ...NO_METRICS }, file: '' },
});

// ---------- 执行 ----------

/** 这个 agent 实际生效的单次请求超时：命令行 --timeout 优先，其次档案 protocol.timeoutMs（照被测 agent 的真实客户端抄的），最后程序默认 */
export const effectiveTimeoutMs = (agent: Pick<Agent, 'contract'>, cliTimeoutMs: number | null): number =>
  cliTimeoutMs ?? agent.contract.protocol?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

/** dry-run 里"单次请求超时"那一行：所有 agent 同一个值就只说一个值，不同就逐个列 */
export function timeoutLine(agents: PlanAgent[], cliTimeoutMs: number | null): string {
  const secs = (ms: number): string => `${ms / 1000} 秒`;
  if (cliTimeoutMs != null) return `${secs(cliTimeoutMs)}（--timeout，对全部 agent 生效）`;
  const values = new Set(agents.map((a) => effectiveTimeoutMs(a.agent, null)));
  if (values.size <= 1) {
    const ms = agents[0] != null ? effectiveTimeoutMs(agents[0].agent, null) : DEFAULT_TIMEOUT_MS;
    return `${secs(ms)}（${ms === DEFAULT_TIMEOUT_MS ? '程序默认' : 'agent 档案里照真实客户端抄的默认值'}；--timeout <毫秒> 可统一覆盖）`;
  }
  return `按 agent 档案里的默认值——${agents.map((a) => `${a.id} ${secs(effectiveTimeoutMs(a.agent, null))}`).join('、')}（--timeout <毫秒> 可统一覆盖）`;
}

/** dry-run 里"请求体附带的字段"那一行：哪些 agent 带 protocol.requestExtras、带什么，哪些不带 */
export function extrasLine(agents: PlanAgent[]): string {
  const extrasOf = (a: PlanAgent): Rec => a.agent.contract.protocol?.requestExtras ?? {};
  const withExtras = agents.filter((a) => Object.keys(extrasOf(a)).length > 0);
  if (withExtras.length === 0) return '无（agent 档案里没有 protocol.requestExtras）';
  const groups = new Map<string, string[]>();
  for (const a of withExtras) {
    const key = JSON.stringify(extrasOf(a));
    groups.set(key, [...(groups.get(key) ?? []), a.id]);
  }
  const rest = agents.filter((a) => !withExtras.includes(a)).map((a) => a.id);
  return `${[...groups].map(([key, ids]) => `${ids.join('、')} 带 ${key}`).join('；')}${rest.length > 0 ? `；${rest.join('、')} 不带` : ''}`;
}

/** dry-run 里"循环协议是测评台假设"那一行（V1.8-12）：哪些 agent 的哪些协议字段没在真实客户端里核实过、为什么。
 *  没有假设就返回空串——这一行不出现 */
export function assumptionsLine(agents: PlanAgent[]): string {
  const rows = agents
    .map((a) => [a.id, a.agent.protocolAssumptions] as const)
    .filter(([, assumed]) => assumed != null && Object.values(assumed).some((why) => typeof why === 'string' && why.trim() !== ''))
    .map(([id, assumed]) => `${id}（${Object.entries(assumed ?? {}).filter(([, why]) => typeof why === 'string' && why.trim() !== '').map(([field, why]) => `${field}：${String(why).split('。')[0] ?? ''}`).join('；')}）`);
  return rows.length === 0 ? '' : `⚠ 循环协议是测评台假设（没在真实客户端里核实过）：${rows.join('、')}——这些 agent 的结果按假设的循环行为跑出来，结论要打折`;
}

/** 叫停开关：信号处理器（Ctrl+C）与熔断共用。一旦置位，不再发新的请求——没轮到的轮次记未定，在途的收完当前这一步即止 */
export interface RunControl { stop: { reason: RunHalt['reason']; message: string } | null }

export interface ExecOptions {
  plan: Plan; concurrency?: number; maxCalls?: number | null;
  /** token / 费用预算（V1.4-03）：响应回来后入账，超限拦下后续轮次 */
  maxInputTokens?: number | null;
  maxOutputTokens?: number | null;
  maxCost?: number | null;
  /** 命令行 --timeout（毫秒）：给了就对全部 agent 生效；不给时各 agent 用自己档案 protocol.timeoutMs（照真实客户端抄的），
   *  档案也没写用程序默认（90 秒）。思考档位高的模型成片"未定·timeout"时调大它 */
  timeoutMs?: number | null;
  /** 读价格表用（费用预算的折算）；不给则费用预算无从谈起 */
  root?: string;
  /** 这次运行用的各模型单价（登记 id → 单价；V1.8-09）。命令行给的是 start.json 里记下的那一份——续跑沿用开跑时的价格版本；
   *  不给就从当前价格表现读（自测的直接调用） */
  rates?: Record<string, Rates>;
  /** 自测用：把重试退避设成 0 */
  backoffMs?: (attempt: number) => number;
  /** 自测用：替掉退避里的真实等待（可以在等待中把运行叫停，验证退避里的重试被取消） */
  wait?: (ms: number) => Promise<void>;
  /** 每跑完一个轮次回调一次（带着观察）：边跑边落盘、边跑边报进度用。没轮到就停了的轮次不回调 */
  onTrial?: (result: TrialResult, done: number, total: number) => void;
  control?: RunControl;
  /** 熔断阈值：连续这么多个轮次没测成就自动停（不给 / 0 = 关） */
  abortAfter?: number;
  /** 续跑：此前分段已有结果的轮次（原样保留、不重跑） */
  prior?: TrialRow[];
  /** 续跑：此前分段已经发生的消耗（按请求流水账逐笔）——预算是对整次运行说的，接着算 */
  carry?: CarrySpent;
  /** 续跑时所有者明确接受了此前的未知用量（--accept-unknown-usage）：只解开"因为未知而关"的闸 */
  acceptUnknownUsage?: boolean;
  /** 请求流水账（V1.8）：给了就按每次真实尝试记账——发出去之前一行、有结果一行、被拒一行 */
  ledger?: RequestLedger;
}
export interface RunOutcome {
  /** 整次运行的轮次（含续跑时此前的、与没轮到就停了的占位行），按槽位排好序 */
  trials: TrialResult[];
  /** 整次运行实际发出的 HTTP 请求数（含重试与此前分段）；oracle 回放恒为 0 */
  requests: number;
  /** 用户设的请求预算；没设为 null */
  budgetMax: number | null;
  /** 因额度不足被拒的请求次数 */
  budgetDenied: number;
  /** 已入账的输入 / 输出 token 与费用（费用按价格表折算；没价格表为 null） */
  budgetInputTokens: number;
  budgetOutputTokens: number;
  budgetCostUsd: number | null;
  /** 有多少个轮次接口没报用量（metrics.unknown）——token 与费用的累计只是报了用量的那部分 */
  usageUnknown: number;
  /** 熔断阈值（0 = 没开） */
  abortAfter?: number;
  /** 没跑完的原因；跑完了是 null / 没有这一项 */
  halt?: RunHalt | null;
  /** 这一段（不是此前分段）跑了多少个轮次、发了多少次请求 */
  ran: { trials: number; requests: number };
  /** 这次续跑所有者明确接受了此前的未知用量（--accept-unknown-usage）——manifest 留痕 */
  acceptedUnknownUsage?: boolean;
  /** 本次执行的实际参数（manifest 用） */
  options: { concurrency: number; maxCalls: number | null; maxInputTokens: number | null; maxOutputTokens: number | null; maxCost: number | null; timeoutMs: number | null };
  startedAt: string;
  endedAt: string;
}

/** 并发执行。预算闸只有一道：请求额度在每一次请求发出前扣减（CallBudget.take），token 与费用在每一次尝试有了结果后入账
 *  （account，由提供方逐次结算）——超限拦下后续轮次与后续重试、已发生的消耗如实保留。费用按每次尝试所属模型自己的单价折算
 *  （V1.8-09：此前取本次运行里最贵模型的单价套所有用量）。闸始终交给提供方与循环——没设任何预算时它只记账（实际请求数）不拦人；
 *  单条用例自身出错只让这一条"未定"，不让整次运行崩掉。
 *  请求流水账（V1.8-02）：给了 ledger，每一次真实尝试都记一行——发出去之前（sent）、有结果（result）、被拒（denied）、退避中被叫停而取消（skipped）。
 *  熔断：连续 abortAfter 个轮次没测成（预算耗尽不算）就置位 control——之后没轮到的轮次记"未定·aborted"，一个请求都不再发。 */
export async function executeRun({ plan, concurrency = 4, maxCalls = null, maxInputTokens = null, maxOutputTokens = null, maxCost = null, timeoutMs = null, root, rates: givenRates, backoffMs, wait, onTrial, control: outerControl, abortAfter = 0, prior = [], carry, acceptUnknownUsage = false, ledger }: ExecOptions): Promise<RunOutcome> {
  // 费用折算：每个真实模型用自己的单价（缺价格或单价不可用的模型由 CLI 在起跑前拒绝；这里只认可用单价——
  // 坏价格表不能算出 NaN 让费用闸形同虚设。一个可用的都没有时预算闸自己会一个请求都不放）
  let costOf: ((usage: Usage, model: string) => number | null) | null = null;
  if (maxCost != null && (root != null || givenRates != null)) {
    const rates = givenRates ?? ratesForPlan(root ?? '', plan.models);
    if (Object.keys(rates).length > 0) costOf = (usage, model) => costWithRates(rates[model] ?? null, usage);
  }
  const budget = new CallBudget({ maxCalls, maxInputTokens, maxOutputTokens, maxCost, costOf });
  const carried = carry?.requests ?? 0;
  if (carry != null) budget.carry(carry, acceptUnknownUsage);
  const gate = budget;
  const control: RunControl = outerControl ?? { stop: null };
  const startedAt = new Date().toISOString();
  const finalKeys = new Set(prior.map(trialKey));
  const jobs = jobsOf(plan).filter((job) => !finalKeys.has(jobKey(job.model.id, job.agentId, job.caseDef.id, job.trial)));
  const results: TrialResult[] = prior.map((row) => ({ row, obs: null }));
  let ran = 0;
  let cursor = 0;
  let streak = 0;
  const worker = async (): Promise<void> => {
    for (let i = cursor; i < jobs.length; i = cursor) {
      cursor += 1;
      const job = jobs[i];
      if (job == null) continue;
      const stop = control.stop;
      if (stop != null) { results.push(notRun(job, stop)); continue; } // 已经叫停：这一条不跑，记未定
      const halted = (): string | null => control.stop?.reason ?? null;
      // 这一轮次在哪个模型、哪个槽位：请求流水账按它定位每一次尝试
      const slot: AttemptSlot = { model: job.model.id, agent: job.agentId, caseId: job.caseDef.id, trial: job.trial };
      let provider;
      if (job.model.cfg == null) provider = createOracle(job.caseDef.reference);
      else {
        // 每一次真实尝试的记账钩子：预算扣减 / 入账 + 请求流水账
        // settled：这个序号的 result 行已经写过了。提供方在成功路径上记账出错（比如流水写盘失败）会再补记一次"程序出错、用量未知"——
        const hooks: AttemptHooks = {
          before: (pos) => {
            try { gate.take(); } catch (e) {
              // 预算拦下了这次尝试：没有发出去，流水账记一行 denied（被硬杀之后次数仍然查得到）
              ledger?.denied(slot, pos, e instanceof Error ? e.message : String(e));
              throw e;
            }
            return ledger?.sent(slot, pos) ?? 0;
          },
          after: (ev) => {
            // 每次尝试结算一次：拿不到用量的按未知入账（设了 token / 费用额度 → 闸关）；流水账补上这一笔的结果
            //（同一个序号只留一行 result：成功路径上记账出错时提供方会补记一次，去重在流水账自己那一层——见 RequestLedger.result）
            ledger?.result(ev.seq, slot, ev, ev);
            gate.account(ev.usage, job.model.id);
            if (!ev.retryable) return undefined;
            // 会重试的失败之后额度已尽：这一次的消耗已经入账，不再发第二次（V1.8-03）
            if (gate.exhausted) { gate.deny(); ledger?.denied(slot, { turn: ev.turn, attempt: ev.attempt + 1 }, gate.why()); return gate.why(); }
            return undefined;
          },
          skipped: (pos, code) => { ledger?.skipped(slot, pos, code); },
          halted,
        };
        provider = createOpenAiCompat(job.model.cfg, { retries: plan.retries, backoffMs, wait, timeoutMs: effectiveTimeoutMs(job.agent, timeoutMs), attempts: hooks });
      }
      let status: TrialRow['status'] = 'indeterminate';
      let failure = '';
      let reason: TrialRow['reason'] = null;
      let failed: TrialRow['failed'] = [];
      let metrics: TrialRow['metrics'];
      let obs: Observation | null = null;
      try {
        // 不设预算时只是记账（请求数），不拦人。轮次开始处被闸拦下的那一次也记进流水账
        obs = await runCase({ agent: job.agent, caseDef: job.caseDef, provider, budget: gate, halted, onDenied: (turn, why) => { if (gate.limited) ledger?.denied(slot, { turn, attempt: 1 }, why); } });
        const result = judge(job.caseDef, obs);
        ({ status, failure, reason, metrics } = result);
        failed = result.checks.filter((c) => c.status !== 'pass');
      } catch (e) {
        // 走到这里的是程序自身的异常；预算耗尽与接口故障都带着已发生的消耗从上面回来了
        reason = { code: 'internal', message: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
        metrics = { ...NO_METRICS };
      }
      // 非正常收尾（被截断 / 被过滤 / 上下文超限）不改变判定，但要跟着轮次落到 run.json，矩阵才点得出来
      const row: TrialRow = { model: job.model.id, agent: job.agentId, caseId: job.caseDef.id, title: job.caseDef.title, dimension: job.caseDef.dimension, trial: job.trial, status, failure, reason, failed, metrics, file: '',
        ...(obs?.abnormalFinish != null && obs.abnormalFinish.length > 0 ? { abnormalFinish: obs.abnormalFinish } : {}) };
      ran += 1;
      results.push({ row, obs });
      onTrial?.({ row, obs }, ran, jobs.length);
      // 熔断：只数"连续没测成"的；有判定的（通过或失败）都把连数清零
      streak = status === 'indeterminate' && !BREAKER_IGNORED.has(reason?.code ?? '') ? streak + 1 : 0;
      if (abortAfter > 0 && control.stop == null && streak >= abortAfter) {
        control.stop = { reason: 'aborted', message: `连续 ${streak} 个轮次没测成（最后一条：${reason?.code ?? ''}：${reason?.message ?? ''}）——熔断，不再发新的请求。先看上面的原因，修好后续跑` };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, jobs.length)) }, worker));
  results.sort(bySlot);
  return {
    trials: results, requests: budget.used, budgetDenied: budget.denied,
    budgetMax: Number.isFinite(budget.maxCalls) ? budget.maxCalls : null,
    budgetInputTokens: budget.inputTokens, budgetOutputTokens: budget.outputTokens,
    budgetCostUsd: costOf != null ? budget.costUsd : null,
    usageUnknown: results.filter((t) => t.row.metrics?.unknown === true).length,
    abortAfter,
    ...(control.stop != null ? { halt: { ...control.stop, at: new Date().toISOString() } } : {}),
    // 这一段发出去的请求数以流水账为准（给了流水账的话）；没给（oracle 回放、自测）就是记账器的差值
    ran: { trials: ran, requests: ledger != null ? ledger.tally.sent : budget.used - carried },
    // 续跑时接受了此前的未知用量（而且确实有）才留痕
    ...(acceptUnknownUsage && carry != null && carry.usages.some((u) => ('usage' in u ? u.usage.unknown : u.unknown) === true) ? { acceptedUnknownUsage: true } : {}),
    options: { concurrency, maxCalls: Number.isFinite(budget.maxCalls) ? budget.maxCalls : null, maxInputTokens, maxOutputTokens, maxCost, timeoutMs: timeoutMs ?? null },
    startedAt, endedAt: new Date().toISOString(),
  };
}

/** 这次运行里各真实模型可用的单价（登记 id → 单价；先模型名、再登记 id——与预估、历史费用同一匹配规则） */
export function ratesForPlan(root: string, models: Plan['models']): Record<string, Rates> {
  let pricing: ReturnType<typeof loadPricing> = null;
  try { pricing = loadPricing(root); } catch { pricing = null; }
  const out: Record<string, Rates> = {};
  for (const m of models) {
    if (m.cfg == null) continue;
    const r = usableRates(pricing, m.cfg.model, m.id);
    if (r != null) out[m.id] = r;
  }
  return out;
}

/** 这次运行用的价格表版本与各模型单价（manifest / run.json 留痕，V1.8-09）；没有价格表或没有真实模型 → null */
export function pricingOf(root: string, models: Plan['models']): RunPricing | null {
  let pricing: ReturnType<typeof loadPricing> = null;
  try { pricing = loadPricing(root); } catch { return null; } // 坏价格表当没有：费用未知，validate 另行报红
  if (pricing == null) return null;
  const rates = ratesForPlan(root, models);
  if (Object.keys(rates).length === 0) return null;
  return { checkedAt: pricing.checkedAt, currency: pricing.currency, rates: Object.fromEntries(Object.entries(rates).map(([id, r]) => [id, { model: models.find((m) => m.id === id)?.cfg?.model ?? '', input: r.input, cacheHit: r.cacheHit, output: r.output }])) };
}

/** 读结果目录里的请求流水账，整理成 run.json 里的摘要与"用量未知的逐次清单"（哪个模型、哪一段、哪一轮次）。
 *  没有流水账（V1.8 之前的结果、oracle 回放）→ 空对象：没有这一项，不编造 */
export function ledgerFields(dir: string): Pick<RunRecord, 'ledger' | 'unknownAttempts'> {
  const s = readLedger(dir);
  if (s.legacy) return {};
  return {
    ledger: { attempts: s.attempts, complete: s.complete, incomplete: s.incomplete.length, partialLines: s.partialLines, badLines: s.badLines, denied: s.denied, skipped: s.skipped, unknown: s.unknown.length,
      // 序号重复只在真出现时才写：没有这种事的运行，摘要的形状与以前一字不差
      ...(s.duplicates.length > 0 ? { duplicates: duplicateLines(s) } : {}) },
    ...(s.unknown.length > 0 ? { unknownAttempts: s.unknown.slice(0, UNKNOWN_LIST_MAX).map(({ seq, segment, model, agent, caseId, trial, turn, attempt, outcome }) => ({ seq, segment, model, agent, caseId, trial, turn, attempt, outcome })) } : {}),
  };
}
/** 用量未知的逐次清单最多列这么多（再多就是整片失败，前 N 条足够定位；总数在 ledger.unknown 里） */
const UNKNOWN_LIST_MAX = 200;

// ---------- 落盘 ----------

/** 结果目录的边界（V1.8-10）：所有外部给的运行 ID——--run、--resume、--base、--target 与各读命令——都走这同一道闸。
 *  ① 格式：RUN_ID（不含任何路径分隔符，不可能带 ../ 或绝对路径）；
 *  ② 解析后的目录必须仍是 results/ 的直接子目录（绝对路径规范化 + 父目录检查）；
 *  ③ 目录本身必须是真实的普通目录：符号链接（指向哪里都一样）与其他特殊文件一律拒——不然 results/<id> 可以被换成通往别处的门。
 *  越界的 ID 在读任何文件之前就被拒，错误提示只回显 ID 本身（JSON 转义过），不回显路径里的内容。 */
export function resolveRunDir(root: string, runId: string): { dir: string; error: string | null } {
  if (!RUN_ID.test(runId)) return { dir: '', error: `运行 ID 不合法：${JSON.stringify(runId)}——只许字母、数字、点、下划线、加号与连字符，且以字母或数字开头` };
  const resultsDir = path.resolve(root, 'results');
  const dir = path.resolve(resultsDir, runId);
  if (path.dirname(dir) !== resultsDir) return { dir: '', error: `运行 ID 越出了 results 目录：${JSON.stringify(runId)}` };
  let stat: fs.Stats | null = null;
  try { stat = fs.lstatSync(dir); } catch { stat = null; } // 还不存在：写命令自己会建
  if (stat != null && !stat.isDirectory()) return { dir: '', error: `results/${runId} 不是普通目录（符号链接或其他特殊文件）——结果目录只认真实目录` };
  return { dir, error: null };
}
export const runDirOrThrow = (root: string, runId: string): string => {
  const r = resolveRunDir(root, runId);
  if (r.error != null) throw new Error(r.error);
  return r.dir;
};
/** run.json / start.json / manifest.json 里的 runId 必须与所在目录一致——目录被改名、文件被从别的运行拷过来，读出来的就不是"这次运行" */
export const idMismatch = (file: string, recorded: unknown, runId: string): string | null =>
  recorded === runId ? null : `${file} 里记的运行 ID（${JSON.stringify(recorded)}）与目录名（${JSON.stringify(runId)}）不一致——目录被改过名，或文件来自别的运行`;

/** 轨迹文件的相对路径（run.json 的 trials[].file）回到绝对路径之前过一道闸：只认 trials/ 下的相对路径，不能有 ..、分隔符变体或绝对路径。
 *  过不了 → null（调用方当作轨迹缺失，不去读） */
export function safeTrialFile(dir: string, file: string): string | null {
  if (!/^trials(?:\/[^/\\]+)+\.json$/.test(file)) return null;
  const abs = path.resolve(dir, file);
  const base = path.resolve(dir) + path.sep;
  return abs.startsWith(base) && !file.split('/').some((seg) => seg === '..' || seg === '.') ? abs : null;
}

/** 运行 ID 合法性 + 不覆盖已有结果。自动起名撞上同一秒的旧结果就顺延 -2、-3；自定义的名字撞上直接报错。 */
export function reserveRunId(root: string, base: string, explicit: boolean): string {
  const first = resolveRunDir(root, base);
  if (first.error != null) throw new Error(first.error);
  let id = base;
  for (let n = 2; fs.existsSync(path.join(root, 'results', id)); n += 1) {
    if (explicit) throw new Error(`运行 ${id} 已存在：不覆盖已有结果（换一个 --run 名字）`);
    id = `${base}-${n}`;
    const r = resolveRunDir(root, id);
    if (r.error != null) throw new Error(r.error);
  }
  return id;
}

/** 原子落盘：先写临时文件再改名——读到一半的读者看到的要么是旧文件要么是完整新文件，不会是半个 JSON。
 *  临时文件名带进程号（V1.9-04）：results/latest.json 是所有运行共用的，两个运行同时收尾时固定的 .tmp 名会互相抢——
 *  后一个改名时文件已经被前一个改走了，整个命令以出错收场（预检的"不同运行 ID 并行"一场抓到的）。 */
export function writeJsonAtomic(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

export interface PlanStamp { models: string[]; agents: string[] | null; caseIds: string[] | null; repeat: number; retries: number; includeExperimental: boolean; fingerprint: string }
/** start.json：开跑就写。续跑靠它重建同一份计划；进程被硬杀后，读命令靠它知道"计划了多少个轮次、落盘了多少个"。 */
export interface StartRecord {
  schemaVersion: 1; runId: string; createdAt: string; programVersion: string;
  plan: PlanStamp;
  plannedTrials: number;
  budgets: RunBudgets;
  concurrency: number;
  timeoutMs: number | null;
  abortAfter: number;
  /** 开跑那一刻的价格表版本与各模型单价（V1.8-09）。预算闸、费用报表、续跑都用这一份——跑的过程中或两段之间改了价格表，也不会悄悄重算这次实验 */
  pricing?: RunPricing;
}

/** 把排计划的输入与计划指纹记下来。不给 input（oracle 回放与自测的直接落盘）时从计划本身反推——重建出来的仍是同一份计划 */
export function stampOf(plan: Plan, input?: PlanInput): PlanStamp {
  const agents = input == null || input.agents == null || input.agents === 'all' ? null : Array.isArray(input.agents) ? input.agents : [input.agents];
  const caseIds = input?.caseIds ?? (input?.caseId != null ? [input.caseId] : null) ?? plan.agents.flatMap((a) => a.cases.map((c) => c.id));
  const includeExperimental = input?.includeExperimental ?? plan.agents.some((a) => a.cases.some((c) => statusOf(c) === 'experimental'));
  return { models: plan.models.map((m) => m.id), agents, caseIds, repeat: plan.repeat, retries: plan.retries, includeExperimental, fingerprint: planFingerprint(plan) };
}

/** 按 start.json 里的输入重建计划（续跑与"未收尾"重建共用） */
const rebuild = (root: string, stamp: PlanStamp): Plan => buildPlan(root, {
  models: stamp.models, agents: stamp.agents ?? 'all', repeat: stamp.repeat, caseIds: stamp.caseIds ?? undefined, retries: stamp.retries, includeExperimental: stamp.includeExperimental,
});

/** 结果目录已经有人了（不覆盖已有结果）。单独一个类型：调用方据此知道"目录不是我的，不能回收" */
export class RunExistsError extends Error {}

/** 开跑：原子地占住结果目录（独占 mkdir——两个进程同时用同一个名字开跑，只成一个）并写下 start.json。
 *  opts.lock（真实跑测与一次性落盘走这里）：先立锁再写开跑记录——目录建好到锁立起来之间没有空档，同一个 ID 的续跑要么看到没有 start.json（续不了），要么看到活着的锁（被拒）。
 *  不给 opts.lock 的是自测在造夹具：只建目录、写记录。 */
export function openRun(root: string, runId: string, start: StartRecord, opts: { lock?: boolean; env?: LockEnv } = {}): string {
  const dir = runDirOrThrow(root, runId);
  fs.mkdirSync(path.join(root, 'results'), { recursive: true });
  // 独占 mkdir：目录已经在（哪怕是别的进程刚建的空壳）就是 EEXIST——判断与创建之间没有空档
  try { fs.mkdirSync(dir); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new RunExistsError(`运行 ${runId} 已存在：不覆盖已有结果`);
    throw e;
  }
  if (opts.lock !== true) {
    fs.mkdirSync(path.join(dir, 'trials'), { recursive: true });
    writeJsonAtomic(path.join(dir, 'start.json'), start);
    return dir;
  }
  const got = acquireRunLock(dir, runId, opts.env);
  if (!got.ok) throw new Error(`运行 ${runId} 的结果目录刚建好就被别的进程拿住了写入权（${got.status.detail}）——换一个 --run 名字`);
  try {
    fs.mkdirSync(path.join(dir, 'trials'), { recursive: true });
    writeJsonAtomic(path.join(dir, 'start.json'), start);
  } catch (e) { releaseRunLock(dir, opts.env); throw e; }
  return dir;
}

export function readStart(dir: string): StartRecord | null {
  try {
    const start = JSON.parse(fs.readFileSync(path.join(dir, 'start.json'), 'utf8')) as Partial<StartRecord>;
    const p = start.plan;
    if (start.schemaVersion !== 1 || typeof start.runId !== 'string' || typeof start.createdAt !== 'string' || typeof start.plannedTrials !== 'number'
      || start.budgets == null || p == null || !Array.isArray(p.models) || !p.models.every((m) => typeof m === 'string') || typeof p.repeat !== 'number'
      || typeof p.retries !== 'number' || typeof p.includeExperimental !== 'boolean' || typeof p.fingerprint !== 'string') return null;
    return start as StartRecord;
  } catch { return null; }
}

const SEGMENTS_FILE = 'segments.jsonl';
/** 分段记录：每段开跑追加一条（只有 startedAt），收尾再追加一条带 endedAt 的——同一段以最后一条为准。
 *  被硬杀的那一段永远停在"开了没关"。
 *  legacyPrior（这一段之前有 V1.8 之前没有流水账的旧段）开段时记上之后跟着这一段走：收尾 / 补记的后续行也带上——
 *  否则"以最后一条为准"会让标记在正常收尾时丢掉，下一段之后旧段的保护就没了。 */
export function appendSegment(dir: string, seg: RunSegment): void {
  const file = path.join(dir, SEGMENTS_FILE);
  // 被硬杀可能截断在半行：先补上换行再追加，否则这一条会粘在坏行上一起丢掉
  let prefix = '';
  let row = seg;
  try {
    const prev = fs.readFileSync(file, 'utf8');
    if (prev !== '' && !prev.endsWith('\n')) prefix = '\n';
    if (seg.legacyPrior !== true) {
      for (const line of prev.split('\n')) {
        try {
          const earlier = JSON.parse(line) as RunSegment;
          if (earlier.startedAt === seg.startedAt && earlier.legacyPrior === true) row = { ...seg, legacyPrior: true };
        } catch { /* 截断的半行、空行：不算 */ }
      }
    }
  } catch { /* 文件还不存在 */ }
  fs.appendFileSync(file, `${prefix}${JSON.stringify(row)}\n`, 'utf8');
}
export function readSegments(dir: string): RunSegment[] {
  let text = '';
  try { text = fs.readFileSync(path.join(dir, SEGMENTS_FILE), 'utf8'); } catch { return []; }
  const latest = new Map<string, RunSegment>();
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const seg = JSON.parse(line) as RunSegment;
      if (typeof seg.startedAt === 'string') latest.set(seg.startedAt, seg);
    } catch { /* 被硬杀截断的最后一行：不算 */ }
  }
  return [...latest.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}
/** 续跑开新的一段之前：把上一段没收尾的记录补上实际跑了多少（被硬杀的那一段停在"开了没关"，数字是 0）。
 *  只对 endedAt 为空、且还没补过（closedAt 为空）的段追加——重复调用不会重复补：幂等。这一段的轮次数按轨迹文件的落盘时刻归段，
 *  请求数取流水账里归这一段的 sent 行（没有流水账的旧结果退回落盘轮次的请求数合计）。endedAt 仍然留空——它确实没有收尾。 */
export function closeOpenSegments(dir: string, now: Date = new Date()): number {
  const segments = readSegments(dir);
  if (!segments.some((s) => s.endedAt == null && s.closedAt == null)) return 0;
  const ledger = readLedger(dir);
  const { results } = readTrials(dir);
  let closed = 0;
  segments.forEach((seg, i) => {
    if (seg.endedAt != null || seg.closedAt != null) return;
    const next = segments[i + 1]?.startedAt ?? null;
    const mine = results.filter((t) => t.at != null && t.at >= seg.startedAt && (next == null || t.at < next));
    const fromSent = ledger.bySegment[seg.startedAt]?.sent;
    appendSegment(dir, { ...seg, trials: mine.length, requests: fromSent ?? mine.reduce((n, t) => n + (t.row.metrics?.requests ?? 0), 0), closedAt: now.toISOString() });
    closed += 1;
  });
  return closed;
}

const trialRel = (row: Pick<TrialRow, 'model' | 'agent' | 'caseId' | 'trial'>): string => `trials/${row.model}/${row.agent}/${row.caseId}.${row.trial}.json`;
type TrialFile = Omit<TrialRow, 'file'> & { observation: Observation | null; at: string; /** 哪一段写的（V1.8 起） */ segment?: string };

/** 写一个轮次的轨迹文件（跑完一个写一个，原子写）。轨迹里只有模型看到与回的内容——请求头不经过这里，密钥不可能落盘。 */
export function writeTrial(dir: string, result: TrialResult, at: string = new Date().toISOString(), segment?: string): TrialRow {
  const { file: _file, ...rest } = result.row;
  const file = trialRel(result.row);
  const abs = path.join(dir, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  writeJsonAtomic(abs, { ...rest, observation: result.obs, at, ...(segment != null ? { segment } : {}) } satisfies TrialFile);
  return { ...result.row, file };
}

/** 读回一个结果目录里已落盘的轮次。原子写被打断留下的 .tmp 不算；读不出来的如实计数。 */
export function readTrials(dir: string): { results: TrialResult[]; unreadable: number } {
  const results: TrialResult[] = [];
  let unreadable = 0;
  const walk = (d: string): void => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.isFile() || !e.name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as Partial<TrialFile>;
        if (typeof parsed.model !== 'string' || typeof parsed.agent !== 'string' || typeof parsed.caseId !== 'string' || typeof parsed.trial !== 'number' || typeof parsed.status !== 'string') throw new Error('不是轮次的轨迹文件');
        // segment 是文件里的归段标记，不进 row（row 的形态与新跑出来的结果保持一致；进了 run.json 的 trials[] 就是多余字段）
        const { observation, at, segment, ...row } = parsed as TrialFile;
        results.push({ row: { ...row, file: path.relative(dir, p).split(path.sep).join('/') }, obs: observation ?? null, ...(typeof at === 'string' ? { at } : {}), ...(typeof segment === 'string' ? { segment } : {}) });
      } catch { unreadable += 1; }
    }
  };
  walk(path.join(dir, 'trials'));
  return { results: results.sort(bySlot), unreadable };
}

/** 清掉被硬杀打断的原子写留下的半截文件——只在本结果目录的 trials/ 里 */
const sweepTmp = (dir: string): number => {
  let removed = 0;
  const walk = (d: string): void => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (e.isFile() && e.name.endsWith('.tmp')) { fs.rmSync(p, { force: true }); removed += 1; }
    }
  };
  walk(path.join(dir, 'trials'));
  return removed;
};

export interface Manifest {
  runId: string;
  createdAt: string;
  startedAt: string;
  endedAt: string;
  status: RunStatus;
  /** 没跑完的原因（status 不是 completed 时有） */
  halt?: RunHalt;
  /** 分几段跑完（续跑会多一段） */
  segments?: RunSegment[];
  programVersion: string;
  resultSchemaVersion: number;
  nodeVersion: string;
  agents: Array<{ id: string; cases: number; dimensions: string[] }>;
  models: Array<{ id: string; providerModel: string | null }>;
  repeat: number;
  retries: number;
  concurrency: number;
  /** `--timeout` 的值（毫秒）；null = 没给，各 agent 用自己档案里的默认超时（见 timeoutByAgent）。
   *  V1.7 之前这里记的是实际生效值（当时所有 agent 同一个超时），V1.5 之前的清单没有这一项 */
  timeoutMs?: number | null;
  /** 每个 agent 实际生效的单次请求超时（毫秒）：`--timeout` 优先，其次档案 protocol.timeoutMs，最后程序默认 90 秒。V1.7 起才有 */
  timeoutByAgent?: Record<string, number>;
  /** 每个 agent 随请求体附带的字段（档案 protocol.requestExtras，如 response_format）。V1.7 起才有 */
  requestExtrasByAgent?: Record<string, Rec>;
  /** 哪些 agent 的循环协议是测评台假设（档案 protocolAssumptions，字段 → 原因；V1.8 起）——
   *  这些 agent 的结果是在没在真实客户端里核实过的循环行为下跑出来的，看结论时要打折 */
  protocolAssumptionsByAgent?: Record<string, Record<string, string>>;
  /** 熔断阈值（0 = 没开） */
  abortAfter?: number;
  budgets: { maxCalls: number | null; maxInputTokens: number | null; maxOutputTokens: number | null; maxCost: number | null };
  actuals: { requests: number; budgetDenied: number; inputTokens: number; outputTokens: number; costUsd: number | null; usageUnknown: number };
  pricingCheckedAt: string | null;
  /** 请求流水账摘要（V1.8 起；oracle 回放这类没有流水账的运行不带） */
  ledger?: RunLedger;
  /** 这次运行用的价格表版本与各模型单价（V1.8 起） */
  pricing?: RunPricing;
  /** 源码版本：Git 位置（没有仓库为 null）+ 源码摘要（V1.8 起） */
  source?: SourceRevision;
  /** 这次续跑所有者明确接受了此前的未知用量（--accept-unknown-usage，V1.8 起） */
  acceptedUnknownUsage?: boolean;
  /** 接口自报的模型名与指纹（V1.19 起；纯 oracle 回放与 V1.19 之前的结果没有） */
  served?: ServedInfo;
  /** 每个「模型 × agent」组合实际随请求体发出的采样字段（V1.19 起） */
  sampling?: Record<string, SamplingInfo>;
}

/** 收尾：写 run.json 与 manifest.json；completed 才更新 latest-complete，其余状态只动 latest（"最近"不冒充"最近完整"）。
 *  请求数与被拒数以请求流水账为准（V1.8 起；给了流水账的运行）——逐轮结果只是交叉核对，不作为账目来源。 */
export function closeRun(root: string, runId: string, plan: Plan, outcome: RunOutcome, status: RunStatus, createdAt: string = new Date().toISOString()): RunRecord {
  const dir = runDirOrThrow(root, runId);
  // 跑过的轮次都在盘上（每跑完一个就写了一个）：执行结果里的行不带路径，收尾时按槽位回填；没跑过的保持空串
  const trials = outcome.trials.map((t): TrialRow => (t.row.file === '' && t.obs != null ? { ...t.row, file: trialRel(t.row) } : t.row));
  const segments = readSegments(dir);
  const ledger = readLedger(dir);
  // 费用按 start.json 里记下的单价折算（V1.8-09）：与预算闸用的是同一份费率、同一个价格版本。
  // 开跑记录里没有单价（V1.8 之前开的运行）：费用按当前价格表折算，报表里明说"没有记下各模型用的单价"——不冒充开跑时记下的那一份
  const recorded = readStart(dir)?.pricing ?? null;
  const budgets: RunBudgets = { maxCalls: outcome.options.maxCalls, maxInputTokens: outcome.options.maxInputTokens, maxOutputTokens: outcome.options.maxOutputTokens, maxCost: outcome.options.maxCost };
  const served = servedOf(trials);
  const run: RunRecord = {
    schemaVersion: 1, runId, createdAt, status, plannedTrials: plan.trials,
    ...(outcome.halt != null ? { halt: outcome.halt } : {}),
    ...(segments.length > 0 ? { segments } : {}),
    repeat: plan.repeat, models: plan.models.map((m) => m.id), agents: plan.agents.map((a) => a.id), trials,
    retries: plan.retries, maxCalls: outcome.budgetMax,
    // 有流水账：请求数与被拒数按它（发出去了就算，哪怕轨迹文件被重跑覆盖）；没有（oracle 回放、自测的直接落盘）：按记账器
    requests: ledger.legacy ? outcome.requests : Math.max(ledger.attempts, outcome.requests),
    budgetDenied: ledger.legacy ? outcome.budgetDenied : Math.max(ledger.denied, outcome.budgetDenied),
    // 这次运行设了哪些预算（2026-12-26 之前只存了请求上限——只设费用 / token 上限时矩阵会写成"未设预算"）
    budgets,
    agentDimensions: Object.fromEntries(plan.agents.map((a) => [a.id, a.dimensions])),
    agentRequired: Object.fromEntries(plan.agents.map((a) => [a.id, a.required])),
    // 哪些 agent 的循环协议是测评台假设（V1.8-12）：读结果的人要看得见
    ...(Object.keys(protocolAssumptionsOf(plan)).length > 0 ? { agentProtocolAssumptions: protocolAssumptionsOf(plan) } : {}),
    costs: costsOf(root, plan.models, trials, recorded, ledger.legacy ? null : ledger) ?? undefined,
    ...ledgerFields(dir),
    ...(recorded != null ? { pricing: recorded, perModelRates: true } : {}),
    source: sourceRevision(root),
    scope: scopeOf(plan),
    ...(outcome.acceptedUnknownUsage === true ? { acceptedUnknownUsage: true } : {}),
    // 接口自报的模型与指纹（V1.19）：跨运行比较据此判"供应商在同一个模型名下换没换模型"
    ...(served != null ? { served } : {}),
  };
  writeJsonAtomic(path.join(dir, 'run.json'), run);
  // 实验清单：用了什么配置、跑了多久、什么版本——不重跑就能回答"这次结果是在什么条件下得到的"
  const manifest: Manifest = {
    runId, createdAt, startedAt: segments[0]?.startedAt ?? outcome.startedAt, endedAt: outcome.endedAt, status,
    ...(outcome.halt != null ? { halt: outcome.halt } : {}),
    ...(segments.length > 0 ? { segments } : {}),
    programVersion: EVALSET_VERSION, resultSchemaVersion: run.schemaVersion, nodeVersion: process.versions.node,
    agents: plan.agents.map((a) => ({ id: a.id, cases: a.cases.length, dimensions: a.dimensions })),
    models: plan.models.map((m) => ({ id: m.id, providerModel: m.cfg?.model ?? null })),
    repeat: plan.repeat, retries: plan.retries, concurrency: outcome.options.concurrency, timeoutMs: outcome.options.timeoutMs ?? null,
    // 每个 agent 实际用的超时：--timeout 压过档案，档案压过程序默认——光看 --timeout 的值看不出用了哪个
    timeoutByAgent: Object.fromEntries(plan.agents.map((a) => [a.id, effectiveTimeoutMs(a.agent, outcome.options.timeoutMs ?? null)])),
    // 请求体附带哪些字段也记下：不重跑就能回答"这次发的到底是什么请求"
    requestExtrasByAgent: Object.fromEntries(plan.agents.map((a) => [a.id, a.agent.contract.protocol?.requestExtras ?? {}])),
    // 声明为测评台假设的循环协议照实进清单：这些 agent 的结果不是在核实过的循环行为下跑的
    ...(Object.keys(protocolAssumptionsOf(plan)).length > 0 ? { protocolAssumptionsByAgent: protocolAssumptionsOf(plan) } : {}),
    abortAfter: outcome.abortAfter ?? 0, budgets,
    actuals: { requests: run.requests ?? outcome.requests, budgetDenied: run.budgetDenied ?? outcome.budgetDenied, inputTokens: outcome.budgetInputTokens, outputTokens: outcome.budgetOutputTokens, costUsd: outcome.budgetCostUsd, usageUnknown: outcome.usageUnknown },
    pricingCheckedAt: run.costs?.pricingCheckedAt ?? null,
    ...(run.ledger != null ? { ledger: run.ledger } : {}),
    ...(run.pricing != null ? { pricing: run.pricing } : {}),
    ...(outcome.acceptedUnknownUsage === true ? { acceptedUnknownUsage: true } : {}),
    source: run.source,
    // 接口自报的模型与指纹、实际发出的采样字段（V1.19）：不重跑就能回答"那次到底是哪个模型、在哪个分布上跑的"
    ...(served != null ? { served } : {}),
    sampling: samplingOfPlan(plan),
  };
  writeJsonAtomic(path.join(dir, 'manifest.json'), manifest);
  sweepTmp(dir);
  // latest 指向最近一次落盘；latest-complete 只在完整落盘时更新——两者分开，"最近"不冒充"最近完整"
  writeJsonAtomic(path.join(root, 'results', 'latest.json'), { runId, at: createdAt });
  if (status === 'completed') writeJsonAtomic(path.join(root, 'results', 'latest-complete.json'), { runId, at: createdAt });
  return run;
}

/** 一次性落盘（oracle 回放与自测走这里）：开跑记录 → 逐个写轨迹文件 → 收尾。
 *  真实付费运行不走这里，而是 openRun → 每跑完一个轮次 writeTrial → closeRun（见 llm-evalset.ts）。
 *  pricing：开跑时记下的价格版本（与命令行一样记进 start.json；不给 = 没有价格表或没有真实模型）。 */
export function persistRun(root: string, runId: string, plan: Plan, outcome: RunOutcome, input?: PlanInput, createdAt: string = new Date().toISOString(), pricing: RunPricing | null = null): RunRecord {
  const budgets: RunBudgets = { maxCalls: outcome.options.maxCalls, maxInputTokens: outcome.options.maxInputTokens, maxOutputTokens: outcome.options.maxOutputTokens, maxCost: outcome.options.maxCost };
  const dir = openRun(root, runId, { schemaVersion: 1, runId, createdAt, programVersion: EVALSET_VERSION, plan: stampOf(plan, input), plannedTrials: plan.trials, budgets,
    concurrency: outcome.options.concurrency, timeoutMs: outcome.options.timeoutMs, abortAfter: outcome.abortAfter ?? 0, ...(pricing != null ? { pricing } : {}) }, { lock: true });
  try {
    appendSegment(dir, { startedAt: outcome.startedAt, endedAt: null, trials: 0, requests: 0 });
    const trials = outcome.trials.map((t): TrialResult => (t.obs != null && t.row.file === '' ? { row: writeTrial(dir, t, outcome.endedAt, outcome.startedAt), obs: t.obs } : t));
    appendSegment(dir, { startedAt: outcome.startedAt, endedAt: outcome.endedAt, trials: trials.filter((t) => t.row.file !== '').length, requests: outcome.requests });
    return closeRun(root, runId, plan, { ...outcome, trials }, outcome.halt == null ? 'completed' : outcome.halt.reason, createdAt);
  } finally { releaseRunLock(dir); }
}

// ---------- 没收尾的运行：重建与续跑 ----------

/** 没轮到的轮次的占位（未定·interrupted）：进程被硬杀后读命令重建时用 */
const UNCLOSED = { reason: 'interrupted' as const, message: '这个轮次没有落盘：运行没有收尾（进程被硬杀、断电，或还在跑）' };
/** 没收尾的运行：锁说明了"是还在跑，还是真的断了"（读命令只读，不拿锁） */
const lockNote = (lock: LockStatus): string => lock.state === 'live' ? `；此刻${lock.lock != null ? `进程 ${lock.lock.pid} ` : ''}正在写它（${lock.detail}）`
  : lock.state === 'stale' ? `；此刻没有进程在写它（${lock.detail}）` : lock.state === 'free' ? '' : `；有一把判不准的锁（${lock.detail}）`;

/** 此前分段的请求数：有流水账按流水账（发出去了就算），并逐轮交叉核对（逐轮合计多于流水账 = 流水账少了行，异常，取保守的大数）。
 *  保守的大数还要算上 run.json 记的请求数与已收尾 / 已补记的分段记录：V1.8 之前的旧段发过的请求只在那些地方留痕——
 *  旧运行续过一次之后有了流水账，那几次数就从流水账上看不出来，但钱确实花过（独立审查 I-3）。 */
const spentRequests = (ledger: ReturnType<typeof readLedger>, onDisk: TrialResult[], recorded: { requests?: number; segments?: RunSegment[] } = {}): { requests: number; trialRequests: number } => {
  const trialRequests = onDisk.reduce((s, t) => s + (t.row.metrics?.requests ?? 0), 0);
  // 开着的段（被硬杀停在"开了没关"）里的请求数是开段时的占位 0，不算
  const closedSegments = (recorded.segments ?? []).filter((x) => x.endedAt != null || x.closedAt != null).reduce((n, x) => n + x.requests, 0);
  return { requests: Math.max(ledger.attempts, trialRequests, recorded.requests ?? 0, closedSegments), trialRequests };
};
const sumOf = (rows: TrialRow[], k: 'requests' | 'inputTokens' | 'outputTokens'): number => rows.reduce((s, r) => s + (r.metrics?.[k] ?? 0), 0);

export interface Recovered {
  run: RunRecord;
  start: StartRecord;
  /** 按开跑时的输入重建的计划；对不上（用例集 / 档案 / 登记变过）时为 null，并说明原因 */
  plan: Plan | null;
  planProblem: string | null;
  /** 重建出来的全部轮次：落了盘的 + 没轮到的占位 */
  rows: TrialResult[];
  onDisk: number;
  unreadable: number;
}

/** 结果目录里有 start.json 与轨迹文件、却没有 run.json：这次运行没有收尾。读命令在内存里把它重建出来——
 *  落了盘的轮次原样读回，没轮到的记"未定·interrupted"，状态 running。不写盘（读命令不改动结果）。 */
export function recoverRun(root: string, runId: string): Recovered | null {
  const resolved = resolveRunDir(root, runId);
  if (resolved.error != null) return null;
  const dir = resolved.dir;
  if (fs.existsSync(path.join(dir, 'run.json'))) return null; // 已经收尾
  const start = readStart(dir);
  if (start == null) return null;
  const { results: onDisk, unreadable } = readTrials(dir);
  const ledger = readLedger(dir);
  let plan: Plan | null = null;
  let planProblem: string | null = null;
  try {
    const rebuilt = rebuild(root, start.plan);
    if (rebuilt.problems.length > 0) planProblem = `开跑时的计划重建不出来：${rebuilt.problems[0] ?? ''}`;
    else if (planFingerprint(rebuilt) !== start.plan.fingerprint) planProblem = '开跑之后用例集 / agent 档案 / 模型登记变过，原计划对不上了';
    else plan = rebuilt;
  } catch (e) { planProblem = e instanceof Error ? e.message : String(e); }
  const have = new Set(onDisk.map((t) => trialKey(t.row)));
  const rows: TrialResult[] = plan == null ? [...onDisk]
    : [...onDisk, ...jobsOf(plan).filter((job) => !have.has(jobKey(job.model.id, job.agentId, job.caseDef.id, job.trial))).map((job) => notRun(job, UNCLOSED))];
  rows.sort(bySlot);
  const planned = plan?.trials ?? start.plannedTrials;
  const segments = readSegments(dir);
  const { requests } = spentRequests(ledger, onDisk, { segments });
  const problems = ledgerProblems(dir, { segments }, onDisk.map((t) => t.row));
  // 被硬杀的运行没有 run.json：价格版本取 start.json 里记下的那一份（与收尾后的报表同一口径，V1.8-09）
  const recorded = start.pricing ?? null;
  const servedRows = servedOf(rows.map((t) => t.row));
  const run: RunRecord = {
    schemaVersion: 1, runId, createdAt: start.createdAt, status: 'running', plannedTrials: planned,
    halt: { reason: 'interrupted', at: null,
      message: `这次运行没有收尾（进程被硬杀、断电，或还在跑）：计划 ${planned} 个轮次，落盘 ${onDisk.length} 个${planProblem != null ? `；${planProblem}` : ''}${unreadable > 0 ? `；有 ${unreadable} 个轨迹文件读不出来` : ''}${problems.length > 0 ? `；账目异常：${problems.join('；')}` : ''}${ledger.incomplete.length > 0 ? `；有 ${ledger.incomplete.length} 次请求发出后没有结果（在途被中断，消耗未知）` : ''}${lockNote(lockStatus(dir))}` },
    ...(segments.length > 0 ? { segments } : {}),
    repeat: start.plan.repeat, models: plan?.models.map((m) => m.id) ?? start.plan.models, agents: plan?.agents.map((a) => a.id) ?? uniq(onDisk.map((t) => t.row.agent)),
    trials: rows.map((t) => t.row), retries: start.plan.retries, maxCalls: start.budgets.maxCalls, budgets: start.budgets,
    // 有流水账：请求数按它，被拒次数也查得到；没有（V1.8 之前）：只含落了盘的轮次，被硬杀时在途的请求不在内，被拒次数无处可查（不写）
    requests,
    ...(!ledger.legacy ? { budgetDenied: ledger.denied } : {}),
    ...(plan != null ? { agentDimensions: Object.fromEntries(plan.agents.map((a) => [a.id, a.dimensions])), agentRequired: Object.fromEntries(plan.agents.map((a) => [a.id, a.required])) } : {}),
    costs: plan != null ? costsOf(root, plan.models, rows.map((t) => t.row), recorded, ledger.legacy ? null : ledger) ?? undefined : undefined,
    ...ledgerFields(dir),
    ...(recorded != null ? { pricing: recorded, perModelRates: true } : {}),
    ...(plan != null ? { scope: scopeOf(plan) } : {}),
    // 落了盘的轮次里接口自报过的模型与指纹照带（V1.19）：没收尾的运行也看得出供应商有没有中途换模型
    ...(servedRows != null ? { served: servedRows } : {}),
  };
  return { run, start, plan, planProblem, rows, onDisk: onDisk.length, unreadable };
}

/** 程序在执行途中出了自身异常（或进程被叫停后收尾失败）：把已经落盘的轮次收成一份"被中断"的结果。
 *  花过钱的轮次不能只剩半截目录——读命令虽然重建得出来，但一份封了盘的结果更省心。
 *  请求数以请求流水账为准：异常发生在请求发出之后、轨迹落盘之前时，那一次请求照样在账上。 */
export function salvageRun(dir: string, plan: Plan, startedAt: string, message: string): RunOutcome {
  const start = readStart(dir);
  const onDisk = readTrials(dir).results;
  const ledger = readLedger(dir);
  const have = new Set(onDisk.map((t) => trialKey(t.row)));
  const rows: TrialResult[] = [...onDisk, ...jobsOf(plan).filter((job) => !have.has(jobKey(job.model.id, job.agentId, job.caseDef.id, job.trial)))
    .map((job) => notRun(job, { reason: 'interrupted', message }))];
  rows.sort(bySlot);
  const real = onDisk.map((t) => t.row);
  const { requests } = spentRequests(ledger, onDisk, { segments: readSegments(dir) });
  // 这一段自己的：流水账里归这一段的 sent 行（没有流水账时退回落盘轮次的合计）
  const mine = ledger.bySegment[startedAt]?.sent ?? sumOf(real, 'requests');
  return {
    trials: rows, requests, budgetDenied: ledger.legacy ? 0 : ledger.denied, budgetMax: start?.budgets.maxCalls ?? null,
    budgetInputTokens: sumOf(real, 'inputTokens'), budgetOutputTokens: sumOf(real, 'outputTokens'), budgetCostUsd: null,
    usageUnknown: real.filter((r) => r.metrics?.unknown === true).length, abortAfter: start?.abortAfter ?? 0,
    halt: { reason: 'interrupted', message, at: new Date().toISOString() },
    ran: { trials: real.length, requests: mine },
    options: { concurrency: start?.concurrency ?? 1, maxCalls: start?.budgets.maxCalls ?? null, maxInputTokens: start?.budgets.maxInputTokens ?? null, maxOutputTokens: start?.budgets.maxOutputTokens ?? null, maxCost: start?.budgets.maxCost ?? null, timeoutMs: start?.timeoutMs ?? null },
    startedAt, endedAt: new Date().toISOString(),
  };
}

export interface ResumePlan {
  runId: string;
  dir: string;
  start: StartRecord;
  plan: Plan;
  /** 此前分段已有结果的轮次：原样保留，不重跑 */
  prior: TrialRow[];
  /** 还要跑的轮次数 */
  toRun: number;
  /** 盘上已有的轨迹文件数 */
  onDisk: number;
  /** 其中被中断 / 熔断截断、这次要重跑的 */
  redo: number;
  /** 此前分段已经发生的消耗——按请求流水账逐笔（没有流水账的旧结果按落盘轮次合计，只是下界） */
  spent: ResumeSpent;
  segments: RunSegment[];
}

export interface ResumeSpent extends CarrySpent {
  /** 有没有流水账；没有（V1.8 之前的结果）→ 请求数只是落盘轮次的合计 */
  ledger: boolean;
  /** 被拒次数查得到吗（没有 run.json、也没有流水账的那一段查不到） */
  deniedKnown: boolean;
  /** 用量未知的尝试逐次清单（哪个模型、哪一段、哪一轮次、什么原因） */
  unknown: AttemptRef[];
  /** 此前的实际请求数查不全：没有流水账的真实模型运行（V1.8 之前）且落盘轮次发过请求；或者这次运行含 V1.8 之前的旧段
   *  （第一次续跑旧运行时记在新段上的 legacyPrior）——旧段发过的请求后来有了流水账也查不回来 */
  legacyUnknown: boolean;
  /** 落盘轮次的请求数合计（交叉核对用） */
  trialRequests: number;
  /** 流水账与逐轮结果 / 分段记录交叉核对的出入；空 = 一致 */
  crossCheck: string[];
  /** 流水账里序号重复的行数（两个进程同时给这个运行记过账）：大于 0 就不能续跑——序号不再唯一，账目不可信 */
  duplicates: number;
}

/** 续跑前的准备：读 start.json、重建计划并核对指纹、找出还没跑的轮次、把此前的消耗算出来。
 *  任何一步对不上都返回一句人话的错误——宁可让所有者开一次新的运行，也不把两份计划的结果混在一起。
 *  此前的消耗以请求流水账为准（V1.8-01：此前只加落盘轮次的请求数，被中断重跑的轮次把前一段的请求盖掉了，预算可以被打穿）；
 *  用量未知的尝试逐次带回，续跑时逐笔重放——设了 token / 费用额度，上一段关掉的闸这一段开头还是关的。 */
export function prepareResume(root: string, runId: string): ResumePlan | { error: string } {
  const resolved = resolveRunDir(root, runId);
  if (resolved.error != null) return { error: resolved.error };
  const dir = resolved.dir;
  const start = readStart(dir);
  if (start == null) return { error: `没有可续跑的运行 ${runId}（results/${runId}/start.json 不存在或读不出来——V1.5 之前的结果不能续跑，请开一次新的运行）` };
  const closed = fs.existsSync(path.join(dir, 'run.json'));
  let budgetDenied: number | null = null;
  let recorded: { requests?: number; budgetDenied?: number; segments?: RunSegment[] } | null = null;
  if (closed) {
    let run: RunRecord;
    try { run = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')) as RunRecord; } catch { return { error: `results/${runId}/run.json 读不出来（损坏）——先备份这个目录，再开一次新的运行` }; }
    if (!Array.isArray(run.trials)) return { error: `results/${runId}/run.json 不是一次运行的结果（没有 trials）` };
    if (run.status === 'completed') return { error: `运行 ${runId} 已经完成，不需要续跑` };
    budgetDenied = run.budgetDenied ?? null;
    recorded = run;
  }
  let plan: Plan;
  try { plan = rebuild(root, start.plan); } catch (e) { return { error: `续跑被拒：原计划重建不出来（${e instanceof Error ? e.message : String(e)}）——请开一次新的运行` }; }
  if (plan.problems.length > 0 || planFingerprint(plan) !== start.plan.fingerprint) {
    return { error: `续跑被拒：原计划对不上了（${plan.problems[0] ?? '开跑之后用例集 / agent 档案 / 模型登记变过'}）——两段的结果不能混在一份运行里；请开一次新的运行` };
  }
  const { results: onDisk, unreadable } = readTrials(dir);
  if (unreadable > 0) return { error: `results/${runId} 里有 ${unreadable} 个轨迹文件读不出来——先备份这个目录，再决定是开新运行还是人工处理` };
  const prior = onDisk.filter((t) => isFinal(t.row)).map((t) => t.row);
  const slots = jobsOf(plan).length;
  const toRun = slots - prior.length;
  const ledger = readLedger(dir);
  const segments = readSegments(dir);
  // 已收尾的分段记录以 segments.jsonl 为准（被硬杀的运行没有 run.json，分段记录只在它里面；旧段发过的请求只在那里留痕）
  const { requests, trialRequests } = spentRequests(ledger, onDisk, { requests: recorded?.requests, segments: segments.length > 0 ? segments : recorded?.segments });
  const real = plan.models.some((m) => m.cfg != null);
  // V1.8 之前的旧段：没有流水账的旧运行本身就是；或者此前某一次续跑在段记录上留了 legacyPrior（之后有了流水账，旧段发过的请求照样查不全）
  const legacyHistory = ledger.legacy ? real && trialRequests > 0 : segments.some((s) => s.legacyPrior === true);
  let spent: ResumeSpent;
  if (!ledger.legacy) {
    // 含旧段的运行：V1.8 之前落盘的轨迹文件（没有 segment 标记）的用量也要带回预算闸——流水账里没有它们
    const oldRows = legacyHistory ? onDisk.filter((t) => t.segment == null) : [];
    const oldKnown = oldRows.filter((t) => t.row.metrics != null && t.row.metrics.unknown !== true);
    const oldUnknown = oldRows.filter((t) => t.row.metrics?.unknown === true);
    spent = {
      requests, denied: ledger.denied, trialRequests, ledger: true, deniedKnown: true,
      // 已知用量的逐笔 + 用量未知的逐笔（带 unknown 标记，续跑时重放进预算闸）
      usages: [...ledger.usages, ...ledger.unknown.map((ref) => ({ model: ref.model, usage: UNKNOWN_USAGE })),
        ...oldKnown.map((t) => ({ model: t.row.model, usage: { inputTokens: t.row.metrics.inputTokens, outputTokens: t.row.metrics.outputTokens, cacheHitTokens: t.row.metrics.cacheHitTokens, reasoningTokens: t.row.metrics.reasoningTokens } })),
        ...oldUnknown.map((t) => ({ model: t.row.model, usage: UNKNOWN_USAGE }))],
      unknown: [...ledger.unknown, ...oldUnknown.map((t) => ({ seq: null, segment: '', model: t.row.model, agent: t.row.agent, caseId: t.row.caseId, trial: t.row.trial, turn: 0, attempt: 0, outcome: 'legacy' as const }))],
      legacyUnknown: legacyHistory,
      crossCheck: ledgerProblems(dir, { requests: recorded?.requests, budgetDenied: budgetDenied ?? undefined, segments }, onDisk.map((t) => t.row)),
      duplicates: duplicateLines(ledger),
    };
  } else {
    // V1.8 之前的结果：没有请求流水账。用量按落盘轮次（已知 / 未知分开），未知的指向轮次（哪一段查不到）
    const known = onDisk.filter((t) => t.row.metrics != null && t.row.metrics.unknown !== true);
    const unknownRows = onDisk.filter((t) => t.row.metrics?.unknown === true);
    spent = {
      requests, denied: budgetDenied ?? 0, trialRequests, ledger: false, deniedKnown: budgetDenied != null,
      usages: known.map((t) => ({ model: t.row.model, usage: { inputTokens: t.row.metrics.inputTokens, outputTokens: t.row.metrics.outputTokens, cacheHitTokens: t.row.metrics.cacheHitTokens, reasoningTokens: t.row.metrics.reasoningTokens } })),
      unknown: unknownRows.map((t) => ({ seq: null, segment: '', model: t.row.model, agent: t.row.agent, caseId: t.row.caseId, trial: t.row.trial, turn: 0, attempt: 0, outcome: 'legacy' })),
      legacyUnknown: legacyHistory, crossCheck: [], duplicates: 0,
    };
  }
  return { runId, dir, start, plan, prior, toRun, onDisk: onDisk.length, redo: onDisk.length - prior.length, spent, segments };
}

/** 用量未知的逐次清单的一句话：哪个模型、哪一段、哪一轮次、第几轮第几次、什么原因（最多列 max 条，其余报总数）。
 *  V1.8 之前的旧段只知道是哪个轮次、不知道是哪一次（outcome = legacy） */
export function describeUnknown(list: AttemptRef[], max = 5): string {
  const legacy = (u: AttemptRef): string => (u.model === '' ? 'V1.8 之前的旧段（哪一轮查不到）' : `${u.model} ${u.agent}/${u.caseId}#${u.trial}（V1.8 之前的旧段，哪一次查不到）`);
  const one = (u: AttemptRef): string => (u.outcome === 'legacy' ? legacy(u)
    : `${u.model} ${u.agent}/${u.caseId}#${u.trial} 第 ${u.turn} 轮第 ${u.attempt} 次${u.segment !== '' ? `（段 ${u.segment}）` : ''}·${u.outcome}`);
  return list.slice(0, max).map(one).join('、') + (list.length > max ? `……（共 ${list.length} 次）` : '');
}

/** 续跑被拒的理由（V1.8-01 / V1.8-05）；null = 可以续跑。
 *  只拦真要发请求的：没有要跑的轮次（只是封盘）不拦。两道闸：
 *   ① 含 V1.8 之前的旧段（没有请求流水账）的真实模型运行、且发过请求：此前的实际请求数查不全——带任何预算都不能续跑，未知不能按 0 算
 *      （旧运行续过一次之后有了流水账也一样：旧段发过的请求查不回来）；
 *   ② 此前的分段里有拿不到用量的尝试：设了 token / 费用额度，闸在上一段已经关了，续跑不能绕过——除非所有者显式接受（--accept-unknown-usage）。 */
export function resumeRefusal(spent: ResumeSpent, budgets: RunBudgets, toRun: number, acceptUnknown: boolean): string | null {
  if (toRun <= 0) return null;
  const limited = budgets.maxCalls != null || budgets.maxInputTokens != null || budgets.maxOutputTokens != null || budgets.maxCost != null;
  if (spent.legacyUnknown && limited) {
    return spent.ledger
      ? `续跑被拒：这次运行含 V1.8 之前的分段（那时没有请求流水账），此前的实际请求数查不全（已知至少 ${spent.requests} 次，被中断重跑的轮次在旧段里发过的请求不在内）——带着预算不能续跑，未知不能按 0 算。请开一次新的运行`
      : `续跑被拒：这次运行没有请求流水账（V1.8 之前跑的），此前分段实际发过多少请求查不全（落盘的轮次合计 ${spent.requests} 次，被中断重跑的轮次发过的请求不在内）——带着预算不能续跑，未知不能按 0 算。请开一次新的运行`;
  }
  const tokenOrCost = budgets.maxInputTokens != null || budgets.maxOutputTokens != null || budgets.maxCost != null;
  if (spent.unknown.length > 0 && tokenOrCost && !acceptUnknown) {
    return `续跑被拒：此前的分段里有 ${spent.unknown.length} 次尝试拿不到用量（${describeUnknown(spent.unknown, 3)}）——设了 token / 费用额度，闸在上一段已经关了，续跑不能绕过。确认接受这一点（这些消耗不进账）就加 --accept-unknown-usage 续跑（会记进 manifest）；或者去掉 token / 费用额度开一次新的运行`;
  }
  return null;
}

/** 程序在开跑 / 执行途中出错后：只有"确定没发过任何请求、也没有任何结果、开跑记录都没写下来、也不是续跑"时才回收结果目录（V1.8-11）。
 *  start.json 已经写下就不回收——那是一次开始了的运行，保留下来、封成 interrupted（任务书：已有 start.json 或请求账目时，失败应保留运行记录）。
 *  请求已经发出去、只是结果没落盘的运行更必须留着——那些请求花没花钱要从流水账上查；被硬杀截断的半行同样算发过。
 *  返回是否回收了。 */
export function reclaimIfUntouched(dir: string, priorCount: number): boolean {
  if (priorCount > 0 || fs.existsSync(path.join(dir, 'start.json')) || readLedger(dir).attempts > 0 || readTrials(dir).results.length > 0) return false;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { return false; }
  return true;
}

/** 开跑失败后的回收（V1.8-11）：只有"确定是自己的、还没开始"的目录才回收。目录是别的进程刚抢建的不回收——
 *  同名并发只成一个，输的那个一走来删赢的那个的目录就糟了（RunExistsError：独占 mkdir 没抢到）。返回是否回收了。 */
export function reclaimFailedOpen(dir: string, e: unknown): boolean {
  if (e instanceof RunExistsError || !fs.existsSync(dir)) return false;
  return reclaimIfUntouched(dir, 0);
}

// ---------- 同一个运行的排他写入权（V1.9-04）----------

/** 锁文件放在运行目录里：results/<runId>/run.lock。原子创建（O_EXCL）就是"拿到了"；没拿到就读出持有者，看它还在不在。
 *  没有它的时候，两个进程同时 `run --resume` 同一个运行，各自读到"还剩一次额度"就各发一次，流水账各编一个 seq=1——账面只计 1、模型计数却是 2。 */
export const LOCK_FILE = 'run.lock';
/** 回收残留锁时要先立的那块"回收牌"：两个进程同时来回收，只许一个动手 */
const RECLAIM_FILE = 'run.lock.reclaim';
/** 锁文件在、内容却读不出来：这么久都没写完就当残留（写入是一次系统调用，活着的进程不会让空锁留这么久） */
const UNREADABLE_STALE_MS = 60_000;

export interface LockRecord {
  schemaVersion: 1; runId: string; pid: number; host: string;
  /** 拿锁的墙钟时刻（只给人看，不参与判断——改时钟不影响它） */
  startedAt: string;
  /** 拿锁时系统已经开机多少毫秒。开机时长只增不减、不受改时钟影响：比现在的大，就是上一次开机留下的 */
  uptimeMs: number;
  programVersion: string;
}
/** 判定一把锁要看的三样东西（纯判定，自测可以换掉） */
export interface LockEnv { host: string; uptimeMs: number; isAlive: (pid: number) => boolean | null; imageOf: (pid: number) => string | null }
export type LockState = 'free' | 'live' | 'stale' | 'foreign' | 'unreadable';
export interface LockStatus { state: LockState; lock: LockRecord | null; detail: string }
export type LockAcquire = { ok: true; reclaimed: LockRecord | null } | { ok: false; status: LockStatus };

export const lockFileOf = (dir: string): string => path.join(dir, LOCK_FILE);

const nodeImage = (): string => path.basename(process.execPath).toLowerCase();
/** 进程还在吗：true / false；拿不准（权限不够等）给 null——调用方按"还在"处理 */
const processAlive = (pid: number): boolean | null => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH' ? false : null; }
};
/** 这个 PID 现在是什么程序（只取映像名）；查不到给 null。只在"PID 还在"时才会问到 */
const processImage = (pid: number): string | null => {
  try {
    if (process.platform === 'win32') {
      // CSV 一行："映像名","PID",…——第二列就是它，对不上就不认（tasklist 找不到进程时输出的是一句 INFO，不是 CSV）
      const text = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }); // 无弹窗铁律
      return new RegExp(`^"([^"]+)","${pid}",`, 'm').exec(text)?.[1]?.toLowerCase() ?? null;
    }
    return execFileSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8', timeout: 5000 }).trim().split('\n')[0] || null;
  } catch { return null; }
};
export const realLockEnv = (): LockEnv => ({ host: os.hostname(), uptimeMs: os.uptime() * 1000, isAlive: processAlive, imageOf: processImage });

/** 判定一把锁是活的还是残留的。不碰盘——"进程还在吗 / 开机多久了 / 是什么映像"由 env 给。
 *  只有三情况算残留（可以回收）：持有它的进程已经不在；它是上一次开机留下的；那个 PID 还在、但已经不是 node（编号被别的程序用上了）。
 *  拿不准的一律按活的算——宁可拒绝，也不误回收活进程正写着的运行。 */
export function judgeLock(lock: LockRecord, env: LockEnv): LockStatus {
  if (lock.host !== env.host) return { state: 'foreign', lock, detail: `锁来自另一台机器（${lock.host}，进程 ${lock.pid}，始于 ${lock.startedAt}）——本机查不了那边的进程` };
  const alive = env.isAlive(lock.pid);
  if (alive === false) return { state: 'stale', lock, detail: `持有它的进程 ${lock.pid} 已经不在（始于 ${lock.startedAt}）` };
  if (lock.uptimeMs > env.uptimeMs + 1000) return { state: 'stale', lock, detail: `它是上一次开机留下的（进程 ${lock.pid}，始于 ${lock.startedAt}）` };
  if (alive === true) {
    const image = env.imageOf(lock.pid);
    if (image != null && image !== nodeImage()) return { state: 'stale', lock, detail: `PID ${lock.pid} 现在是 ${image}，不是 node——原来的进程早就退出了，编号被别的程序用上了` };
  }
  return { state: 'live', lock, detail: alive === null ? `查不了进程 ${lock.pid} 还在不在（始于 ${lock.startedAt}）——按还在算` : `进程 ${lock.pid} 还在（始于 ${lock.startedAt}）` };
}

const readLockAt = (file: string): { exists: boolean; rec: LockRecord | null; ageMs: number | null } => {
  if (!fs.existsSync(file)) return { exists: false, rec: null, ageMs: null };
  // 文件时刻先取：内容是空的 / 坏的更要靠它判断"是刚出现还是放很久了"
  let ageMs: number | null = null;
  try { ageMs = Date.now() - fs.statSync(file).mtimeMs; } catch { /* 读不到时刻就当不知道（按活的算） */ }
  try {
    const rec = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LockRecord>;
    const ok = rec != null && rec.schemaVersion === 1 && Number.isInteger(rec.pid) && typeof rec.host === 'string' && typeof rec.startedAt === 'string' && typeof rec.uptimeMs === 'number';
    return { exists: true, rec: ok ? rec as LockRecord : null, ageMs };
  } catch { return { exists: true, rec: null, ageMs }; }
};
const unreadableState = (ageMs: number | null): LockStatus => ageMs != null && ageMs > UNREADABLE_STALE_MS
  ? { state: 'stale', lock: null, detail: '锁文件是空的或坏的，而且超过一分钟没动过——是没写完就死掉的残留' }
  : { state: 'unreadable', lock: null, detail: '锁文件在，但内容读不出来（可能刚被建、正写着，或被截断）' };
/** 这个运行此刻有没有人写着（只读的 dry-run、没收尾的重建与自测用）：不拿锁、不写盘 */
export function lockStatus(dir: string, env: LockEnv = realLockEnv()): LockStatus {
  const at = readLockAt(lockFileOf(dir));
  return !at.exists ? { state: 'free', lock: null, detail: '' } : at.rec != null ? judgeLock(at.rec, env) : unreadableState(at.ageMs);
}
/** 被拒时给所有者看的一句话：谁来拒、为什么、怎么办 */
export function lockRefusal(runId: string, status: LockStatus): string {
  const base = `运行 ${runId} 此刻不能写`;
  if (status.state === 'foreign') return `${base}：${status.detail}。确认那边已经不在跑，再删掉 results/${runId}/${LOCK_FILE} 重试`;
  if (status.state === 'unreadable') return `${base}：${status.detail}。稍等再试；确认没有进程在跑这个运行之后，删掉 results/${runId}/${LOCK_FILE}`;
  return `${base}：另一个进程正在写它（${status.detail}）——同一个运行同一时刻只许一个进程写。等它收尾再续跑；确认那个进程已经不在了，就删掉 results/${runId}/${LOCK_FILE} 再试`;
}

const createExclusive = (file: string, text: string): boolean => {
  try { fs.writeFileSync(file, text, { encoding: 'utf8', flag: 'wx' }); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false; throw e; }
};

/** 拿一个运行的排他写入权。拿到了 → 调用方在收尾（或出错封盘）之后必须 releaseRunLock。
 *  别的活进程拿着、锁来自别的机器、内容读不出来 → 立刻拒绝，带上原因。
 *  残留的锁（进程已经不在 / 上一次开机留下的 / PID 被别的程序用上了）→ 回收：回收本身也要排队——先原子地立一块回收牌，牌被活进程拿着就拒绝。 */
export function acquireRunLock(dir: string, runId: string, env: LockEnv = realLockEnv()): LockAcquire {
  const mine: LockRecord = { schemaVersion: 1, runId, pid: process.pid, host: env.host, startedAt: new Date().toISOString(), uptimeMs: env.uptimeMs, programVersion: EVALSET_VERSION };
  const file = lockFileOf(dir);
  if (createExclusive(file, JSON.stringify(mine))) return { ok: true, reclaimed: null };
  const seen = lockStatus(dir, env);
  if (seen.state !== 'stale') return { ok: false, status: seen };
  const claim = path.join(dir, RECLAIM_FILE);
  const takeClaim = (): LockStatus | null => {
    const held = readLockAt(claim);
    if (held.exists) {
      const holder: LockStatus = held.rec != null ? judgeLock(held.rec, env) : unreadableState(held.ageMs);
      if (holder.state !== 'stale') return { state: holder.state === 'unreadable' ? 'unreadable' : 'live', lock: holder.lock, detail: `另一个进程正在回收这个运行的残留锁（${holder.detail}）——稍等再试` };
      try { fs.unlinkSync(claim); } catch { /* 被别人先拆了 */ }
    }
    return createExclusive(claim, JSON.stringify(mine)) ? null : { state: 'live', lock: null, detail: '另一个进程正在回收这个运行的残留锁——稍等再试' };
  };
  const blocked = takeClaim();
  if (blocked != null) return { ok: false, status: blocked };
  try {
    // 拿着回收牌再看一眼：这期间别的进程可能已经回收并换上了新锁
    const again = lockStatus(dir, env);
    if (again.state === 'free') return createExclusive(file, JSON.stringify(mine)) ? { ok: true, reclaimed: null } : { ok: false, status: lockStatus(dir, env) };
    if (again.state !== 'stale') return { ok: false, status: again };
    try { fs.unlinkSync(file); } catch { /* 已经不在了 */ }
    if (!createExclusive(file, JSON.stringify(mine))) return { ok: false, status: lockStatus(dir, env) };
    return { ok: true, reclaimed: again.lock };
  } finally { try { fs.unlinkSync(claim); } catch { /* 已经拆了 */ } }
}

/** 放锁：只删自己那一份（PID 与主机都对得上）——锁已经换了主人时不替别人删。没有锁文件就什么都不做。 */
export function releaseRunLock(dir: string, env: LockEnv = realLockEnv()): void {
  const at = readLockAt(lockFileOf(dir));
  if (at.rec == null || at.rec.pid !== process.pid || at.rec.host !== env.host) return;
  try { fs.unlinkSync(lockFileOf(dir)); } catch { /* 已经不在了 */ }
}

/** 续跑开段：先把上一段（被硬杀的那一段停在"开了没关"）幂等地关上——按流水账把它的实际数字补上——再开新的一段。
 *  顺序不能反：先开新段再关，新段会被当成"没收尾的旧段"一起补上错的数字，这一段真的被硬杀时就查不到它了。
 *  legacyPrior：续的是 V1.8 之前的旧运行（没有流水账）——记在新段上，之后的续跑都认得"这次运行含旧段"，带着预算一律拒（独立审查 I-3）。 */
export function beginResumeSegment(dir: string, now: Date = new Date(), legacyPrior = false): { segmentStart: string; closed: number } {
  const closed = closeOpenSegments(dir);
  const segmentStart = now.toISOString();
  appendSegment(dir, { startedAt: segmentStart, endedAt: null, trials: 0, requests: 0, ...(legacyPrior ? { legacyPrior: true } : {}) });
  return { segmentStart, closed };
}

/** 按价格表折算一次运行的费用：逐模型汇总用量 → 单价 × 用量。没登记价格的模型记 null（未知），绝不记 0。
 *  有轮次接口没报用量的模型同样记 null 并点名（usageUnknown）——少算的那部分不是 0。
 *  用量的基数：有请求流水账（V1.8 起）按流水账里每一次报了用量的尝试——被重跑覆盖的轮次，前一段发过的请求也花了钱，
 *  与预算闸同一个基数（独立审查 I-5：此前只加最终轮次的，多段运行的费用报表比预算闸少算）；没有流水账的旧结果只有最终轮次的用量。
 *  口径是「按官方单价的用量折算」，不是供应商账单；oracle（不发请求）不参与，纯 oracle 返回 null。 */
export function costsOf(root: string, models: Array<{ id: string; cfg: ModelConfig | null }>, trials: TrialRow[], recorded: RunPricing | null = null, ledger: Pick<LedgerSummary, 'usages' | 'byModel'> | null = null): RunRecord['costs'] | null {
  // 给了开跑时记下的单价就用它（V1.8-09：与预算闸同一份费率、同一个价格版本，价格表此后改了也不重算）；没给才读当前价格表
  const resolve = (): { meta: { currency: string; checkedAt: string }; ratesFor: (id: string, name: string) => Rates | null } | null => {
    if (recorded != null) return { meta: recorded, ratesFor: (id) => recorded.rates[id] ?? null };
    let file: ReturnType<typeof loadPricing> = null;
    try { file = loadPricing(root); } catch { return null; } // 坏价格表当没有：费用未知，validate 另行报红
    if (file == null) return null;
    const p = file;
    // 单价与预算闸、运行前粗估同一口径：先模型名、再登记 id；单价不可用同样按未知
    return { meta: p, ratesFor: (id, name) => usableRates(p, name, id) };
  };
  const price = resolve();
  if (price == null) return null;
  const sums = new Map<string, { name: string; input: number; cacheHit: number; output: number; unreported: number; attempts: number; known: number }>();
  for (const m of models) if (m.cfg != null) sums.set(m.id, { name: m.cfg.model, input: 0, cacheHit: 0, output: 0, unreported: 0, attempts: 0, known: 0 });
  if (sums.size === 0) return null; // 没有真实模型：不产生费用字段，避免「$0.00」冒充
  const add = (s: { input: number; cacheHit: number; output: number; known: number }, u: Usage): void => { s.input += u.inputTokens; s.cacheHit += u.cacheHitTokens; s.output += u.outputTokens; s.known += 1; };
  if (ledger != null) {
    // 流水账口径：这个模型发过的每一次尝试都算，报了用量的逐笔累加；报了用量的一笔都没有（全是失败 / 超时 / 在途）→ 这个模型的费用算不全，按未知
    for (const [id, t] of Object.entries(ledger.byModel)) { const s = sums.get(id); if (s != null) s.attempts = t.attempts; }
    for (const u of ledger.usages) { const s = sums.get(u.model); if (s != null) add(s, u.usage); }
    for (const s of sums.values()) if (s.attempts > 0 && s.known === 0) s.unreported = 1;
  } else {
    for (const t of trials) {
      const s = sums.get(t.model);
      if (s == null) continue;
      if (t.metrics?.unknown === true) { s.unreported += 1; continue; } // 这一轮的用量是占位的 0：不计入，免得把费用算小
      s.input += t.metrics?.inputTokens ?? 0;
      s.cacheHit += t.metrics?.cacheHitTokens ?? 0;
      s.output += t.metrics?.outputTokens ?? 0;
    }
  }
  const perModel: Record<string, number | null> = {};
  const unknown: string[] = [];
  const usageUnknown: string[] = [];
  let total = 0;
  for (const [id, s] of sums) {
    if (s.unreported > 0) { perModel[id] = null; usageUnknown.push(id); continue; } // 有轮次没报用量：这个模型的费用算不全 → 未知
    const usd = costWithRates(price.ratesFor(id, s.name), { inputTokens: s.input, cacheHitTokens: s.cacheHit, outputTokens: s.output, reasoningTokens: 0 });
    perModel[id] = usd;
    if (usd == null) unknown.push(id); // 未知不进合计；totalUsd 是已知项的部分合计，unknown 点名谁没算
    else total += usd;
  }
  const allUnknown = unknown.length + usageUnknown.length === sums.size;
  const costs = { currency: price.meta.currency, pricingCheckedAt: price.meta.checkedAt, basis: 'usage' as const, models: perModel, totalUsd: allUnknown ? null : total, unknown };
  return usageUnknown.length > 0 ? { ...costs, usageUnknown } : costs;
}

export interface LoadedRun {
  run: RunRecord; dir: string;
  /** 这次运行没有收尾，是按轨迹文件在内存里重建出来的 */ recovered: boolean;
  /** manifest.json（实验清单；旧结果或没收尾的运行没有 → null）。跨运行比较拿程序版本 / 源码摘要 / 价格表版本用 */
  manifest: Record<string, unknown> | null;
}

export function loadRun(root: string, runId?: string | null): LoadedRun {
  const resultsDir = path.join(root, 'results');
  let id = runId ?? null;
  if (id == null || id === '') {
    try {
      const latest = JSON.parse(fs.readFileSync(path.join(resultsDir, 'latest.json'), 'utf8') as string) as { runId?: string };
      id = latest.runId ?? null;
    } catch { throw new Error('没有可读的运行结果（results/latest.json 不存在）——先跑一次 run'); }
  }
  if (id == null) throw new Error('results/latest.json 里没有 runId');
  const dir = runDirOrThrow(root, id); // 所有读命令（matrix / show / compare / inspect / diff / export）都从这里进：同一道边界闸
  const file = path.join(dir, 'run.json');
  if (!fs.existsSync(file)) {
    // 没收尾的运行也要 ID 一致：目录被改过名就不能当作「这次运行」重建
    const start = readStart(dir);
    if (start != null) { const mismatch = idMismatch('start.json', start.runId, id); if (mismatch != null) throw new Error(mismatch); }
    // 没有 run.json 但轨迹文件都在：进程被硬杀的运行，重建出来给 owner 看（状态 running，带横幅）
    const recovered = recoverRun(root, id);
    if (recovered != null) return { run: recovered.run, dir, recovered: true, manifest: readManifest(dir) };
    throw new Error(`没有这次运行的结果：results/${id}/run.json`);
  }
  let run: RunRecord;
  try { run = JSON.parse(fs.readFileSync(file, 'utf8') as string) as RunRecord; } catch (e) { throw new Error(`results/${id}/run.json 读不出来（${e instanceof Error ? e.message : String(e)}）`); }
  if (!Array.isArray(run.trials)) throw new Error(`results/${id}/run.json 不是一次运行的结果（没有 trials）`);
  const mismatch = idMismatch('run.json', run.runId, id);
  if (mismatch != null) throw new Error(mismatch);
  return { run, dir, recovered: false, manifest: readManifest(dir) };
}

/** 读结果目录里的 manifest.json（实验清单）：没有或读不出来 → null（读命令不为此报错，inspect / export 各自说明） */
export function readManifest(dir: string): Record<string, unknown> | null {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8') as string) as Record<string, unknown>;
    return m != null && typeof m === 'object' ? m : null;
  } catch { return null; }
}
