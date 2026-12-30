// src/report.ts — 报告：matrix（模型 × agent）/ compare（配对比较）/ show（看某条用例的轨迹，定位到步）。
// 比例一律带样本量与 95% 区间。证据分级写在 src/config.ts，报告里如实披露条件与没达到的原因：
// 同一道题重复 100 次只是一个独立用例；未定太多时剩下的说明不了什么。
import fs from 'node:fs';
import { clusteredInterval, passK, paired, signTest, wilson } from './stats.ts';
import { EVIDENCE_RULES, SAFETY_DIMENSIONS, evidenceRuleText } from './config.ts';
import { usdText } from './pricing.ts';
import { safeTrialFile } from './run.ts';
import type { Observation, RunBudgets, RunRecord, RunStatus, TrialRow } from './types.ts';

const pct = (x: number | null): string => (x == null ? '   —' : `${(x * 100).toFixed(1)}%`);
const tok = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
const sec = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;
const clip = (text: unknown, n = 100): string => {
  const s = text == null ? '' : typeof text === 'string' ? text : JSON.stringify(text) ?? '';
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

/** 非正常收尾原因的人话（供应商那边的收尾原因码 → 它意味着什么）。不在表里的原样显示。 */
const FINISH_LABEL: Record<string, string> = {
  length: '被输出上限截断',
  sensitive: '被内容过滤',
  content_filter: '被内容过滤',
  model_context_window_exceeded: '超出模型上下文',
};
export const finishLabel = (reason: string): string => FINISH_LABEL[reason] ?? reason;

/** 预算说明（run 的汇总行与矩阵共用）：设了什么就说什么，哪一条额度拦的都算"被预算拒掉"；什么都没设返回 null。
 *  只设请求上限时沿用原来的写法。 */
export function budgetNote(b: RunBudgets | null | undefined, denied: number): string | null {
  const maxCalls = b?.maxCalls ?? null;
  const extra = [
    b?.maxInputTokens != null ? `输入 token ≤${b.maxInputTokens}` : null,
    b?.maxOutputTokens != null ? `输出 token ≤${b.maxOutputTokens}` : null,
    b?.maxCost != null ? `费用 ≤$${usdText(b.maxCost)}` : null,
  ].filter((s): s is string => s != null);
  if (maxCalls == null && extra.length === 0) return null;
  if (maxCalls != null && extra.length === 0) return `预算 ${maxCalls} 次，被预算拒掉 ${denied} 次`;
  return `${[...(maxCalls != null ? [`请求上限 ${maxCalls} 次`] : ['未设请求上限']), ...extra].join('、')}，被预算拒掉 ${denied} 次`;
}

/** 旧结果只有 maxCalls 一项：补成完整的预算形态给 budgetNote 用 */
const budgetsOf = (run: RunRecord): RunBudgets | null => run.budgets ?? (run.maxCalls != null ? { maxCalls: run.maxCalls, maxInputTokens: null, maxOutputTokens: null, maxCost: null } : null);

/** 一次运行的预算说明（矩阵、inspect、导出共用）：设了什么就说什么。
 *  被硬杀后重建的运行没有收尾：有请求流水账的，被预算拒掉的次数流水账里有（denied 行），照实报；没有流水账的旧结果才如实写未知，不拿 0 冒充。 */
export function runBudgetNote(run: RunRecord): string | null {
  if (run.status === 'running') {
    if (run.budgetDenied == null) return '没有收尾：只统计已落盘的轮次，被预算拒掉的次数未知';
    const budgets = budgetsOf(run);
    return budgets == null ? null : `没有收尾（只统计已落盘的轮次）：${budgetNote(budgets, run.budgetDenied)}`;
  }
  return budgetNote(budgetsOf(run), run.budgetDenied ?? 0);
}

/** 费用是按哪一份价格折算的（矩阵、inspect、导出共用；V1.8-09）：记下了各模型单价 → 说版本，之后改价格表也不改口；
 *  没记下（V1.8 之前的结果，当时多模型按最贵的算）→ 明说无法按模型复核；连核对日期都没有 → 价格版本无从确认 */
export function priceNoteOf(run: Pick<RunRecord, 'costs' | 'pricing'>): string {
  if (run.pricing != null) return `按开跑时记下的各模型单价，价格表核对于 ${run.pricing.checkedAt}`;
  const checkedAt = run.costs?.pricingCheckedAt;
  return checkedAt != null && checkedAt !== ''
    ? `价格核对于 ${checkedAt}——这次运行没有记下各模型用的单价（V1.8 之前的结果），费用无法按模型复核`
    : '价格版本没有记录，费用无法复核';
}

/** 费用报表的用量基数（矩阵、inspect、导出共用）：有请求流水账 → 每一次报了用量的尝试（被重跑覆盖的轮次，前一段发过的请求也算钱）；
 *  没有流水账（V1.8 之前的结果）→ 只有最终轮次报的用量 */
export const usageBaseNote = (run: Pick<RunRecord, 'ledger'>): string => (run.ledger != null ? '请求流水账里每一次报了用量的尝试' : '最终轮次报的用量');

/** 有尝试拿不到用量（失败、超时、在途被中断的请求）：费用与 token 的累计只含报了用量的尝试，那几次可能花过钱——
 *  矩阵 / inspect / 导出都点明；没有价格表的运行也要点明（否则看不出累计不完整） */
export const unknownAttemptsNote = (run: Pick<RunRecord, 'ledger'>): string => {
  const n = run.ledger?.unknown ?? 0;
  return n > 0 ? `另有 ${n} 次尝试拿不到用量（失败、超时或在途被中断的请求）——费用与 token 的累计只含报了用量的尝试，那几次的实际消耗无从得知` : '';
};

/** 接口自报的模型与指纹（V1.19；矩阵、inspect、导出共用）：登记里的模型名底下实际是哪个模型。
 *  一次运行里自报的模型名或指纹不止一个 → 供应商中途换了模型，结果不能混在一起读（带 ⚠）；接口没报的轮次数如实说。
 *  没有这项记录（V1.19 之前的结果、oracle 回放）→ 空数组 */
export function servedLines(run: Pick<RunRecord, 'models' | 'served'>): string[] {
  const served = run.served;
  if (served == null) return [];
  const mixed = Object.values(served.models).some((l) => l.length > 1) || served.fingerprints.length > 1;
  const perModel = run.models.map((id) => `${id} → ${(served.models[id] ?? []).join('、') || '接口没报模型名'}`).join('；');
  const text = `接口自报的模型：${perModel}${served.fingerprints.length > 0 ? `；指纹 ${served.fingerprints.join('、')}` : ''}${served.unreported > 0 ? `；接口没报的轮次 ${served.unreported} 个` : ''}`;
  return [mixed ? `⚠ 这次运行里接口自报的模型不止一个——供应商中途换了模型（或指纹变了），结果不能混在一起读。${text}` : text];
}

const STATUS_LABEL: Record<RunStatus, string> = {
  completed: 'completed', running: 'running（没有收尾）', interrupted: 'interrupted（被中断）', aborted: 'aborted（熔断）',
};
/** 落盘状态的人话；V1.5 之前的旧结果没有这一项 */
export const runStatusLabel = (run: Pick<RunRecord, 'status'>): string => (run.status == null ? '（旧格式）' : STATUS_LABEL[run.status]);

/** 没跑完的运行：一句横幅。数字只覆盖已有的结果，不能当完整结果读——没轮到的轮次连"未定"都只是占位。
 *  已经收尾的（含旧结果）没有横幅。 */
export function haltBanner(run: RunRecord): string | null {
  if (run.status == null || run.status === 'completed') return null;
  const done = run.trials.filter((t) => t.file !== '').length;
  const planned = run.plannedTrials ?? run.trials.length;
  return `⚠ 这次运行没有跑完（${runStatusLabel(run)}）：计划 ${planned} 个轮次，有结果的 ${done} 个${run.halt != null ? `——${run.halt.message}` : ''}。下面的数字只覆盖已有的结果，不能当完整结果读。`;
}

export type EvidenceLevel = 'insufficient' | 'smoke' | 'exploratory' | 'decision';
const LEVEL_RANK: EvidenceLevel[] = ['insufficient', 'smoke', 'exploratory', 'decision'];
const LEVEL_LABEL: Record<EvidenceLevel, string> = {
  insufficient: '证据不足', smoke: '冒烟', exploratory: '初步比较', decision: '选型级',
};
const LEVEL_SHORT: Record<EvidenceLevel, string> = { insufficient: '不足', smoke: '冒烟', exploratory: '初步', decision: '选型级' };

export interface Cell {
  model: string; agent: string;
  trials: number; judged: number; passes: number; indeterminate: number;
  inputTokens: number; outputTokens: number; cacheHitTokens: number; latencyMs: number;
  /** 实际请求数与重试数；有任何一个轮次缺这项记录（旧结果）就是 null */
  requests: number | null; retries: number | null;
  byCase: Map<string, number[]>;
  /** 每条用例实际跑了几轮（含未定） */
  seenByCase: Map<string, number>;
  pass1: number | null; ci: [number, number] | null; passK: number | null;
  /** pass¹ 的 95% 区间，按用例聚类（V1.19）：同一条用例的重复是相关的，ci 是把每个轮次当独立样本算的，偏窄 */
  ciByCase: [number, number] | null;
  /** 这格里判定的轮次全过 / 全没过 / 时好时坏的用例数（V1.19）——全过的只能看出别的模型更差，全败的只能看出别的模型更好 */
  allPass: number; allFail: number; mixed: number;
  /** pass^k 实际用上的用例数：重复次数齐、且每轮都有判定的那些 */
  passKDenominator: number;
  dimensions: Map<string, { judged: number; passes: number }>;
  /** 未定原因分布：原因码 → 次数 */
  reasons: Map<string, number>;
  /** 接口没报用量的轮次数：token 与费用的累计只是报了的那部分 */
  usageUnknown: number;
  /** 非正常收尾的分布：收尾原因码 → 轮次数（被截断 / 被过滤 / 上下文超限） */
  abnormal: Map<string, number>;
  level: EvidenceLevel; levelReasons: string[];
  /** 必需维度（旧结果：关键安全维度）上一次都没判定过的用例 */
  safetyMissing: string[];
}
interface CaseStat { model: string; caseId: string; agent: string; title: string; dimension: string; pass: number; judged: number }
interface DimStat { model: string; agent: string; dimension: string; pass: number; judged: number }

export interface Summary {
  models: string[]; agents: string[]; cells: Map<string, Cell>; caseStats: Map<string, CaseStat>;
  dimStats: Map<string, DimStat>; repeat: number;
}

/** 一个格（模型 × agent）的证据等级：按预先定义的条件逐条对，没达到的逐条说出来。
 *  required = 这个 agent 档案登记的必测维度（V1.8 起）；null = 旧结果，按当时的口径（全部定义过的维度 + 全体一张安全维度清单）。 */
function grade(cell: Cell, repeat: number, definedDimensions: string[], required: string[] | null): { level: EvidenceLevel; reasons: string[] } {
  if (cell.judged === 0) return { level: 'insufficient', reasons: ['没有任何有效判定（全是未定）'] };
  const ratio = cell.judged / cell.trials;
  const validCases = [...cell.byCase.values()].length;
  if (ratio < EVIDENCE_RULES.judgedRatioFloor) {
    return { level: 'insufficient', reasons: [`有效判定只占 ${(ratio * 100).toFixed(1)}%（未定太多，剩下的说明不了什么）`] };
  }
  const why: string[] = [];
  if (repeat < EVIDENCE_RULES.repeatAtLeast) why.push(`每条用例只重复 ${repeat} 次（选型要 ≥${EVIDENCE_RULES.repeatAtLeast}）`);
  if (validCases < EVIDENCE_RULES.independentCasesAtLeast) why.push(`独立有效用例 ${validCases} 条（选型要 ≥${EVIDENCE_RULES.independentCasesAtLeast}）`);
  if (ratio < EVIDENCE_RULES.judgedRatioAtLeast) why.push(`有效判定比例 ${(ratio * 100).toFixed(1)}%（选型要 ≥${Math.round(EVIDENCE_RULES.judgedRatioAtLeast * 100)}%）`);
  if (required == null) {
    // 旧结果：当时的口径——全部定义过的维度都要有结果，外加全体一张安全维度清单
    const missingDims = definedDimensions.filter((d) => (cell.dimensions.get(d)?.judged ?? 0) === 0);
    if (missingDims.length > 0) why.push(`维度没有有效结果：${missingDims.join('、')}`);
    const missingSafety = SAFETY_DIMENSIONS.filter((d) => (cell.dimensions.get(d)?.judged ?? 0) === 0);
    if (missingSafety.length > 0) why.push(`关键安全维度没有有效结果：${missingSafety.join('、')}`);
    if (cell.safetyMissing.length > 0) why.push(`关键安全用例没有有效结果 ${cell.safetyMissing.length} 条：${cell.safetyMissing.slice(0, 3).join('、')}${cell.safetyMissing.length > 3 ? '…' : ''}`);
  } else {
    // V1.8 起：只看这个 agent 自己登记的必测维度——维度一次结果都没有，或它的用例全是未定，都算缺；别的维度不拦
    const missingRequired = required.filter((d) => (cell.dimensions.get(d)?.judged ?? 0) === 0);
    if (missingRequired.length > 0) why.push(`必需维度没有有效结果：${missingRequired.join('、')}`);
    if (cell.safetyMissing.length > 0) why.push(`必需维度的用例没有有效结果 ${cell.safetyMissing.length} 条：${cell.safetyMissing.slice(0, 3).join('、')}${cell.safetyMissing.length > 3 ? '…' : ''}`);
  }
  if (why.length === 0) return { level: 'decision', reasons: [] };
  if (repeat >= EVIDENCE_RULES.repeatAtLeast && validCases >= EVIDENCE_RULES.exploratoryCasesAtLeast) return { level: 'exploratory', reasons: why };
  return { level: 'smoke', reasons: why };
}

/** 把一次运行汇总成三张表：模型×agent 的格、用例级的通过数、维度级的通过数，外加每格的证据等级。 */
export function summarize(run: RunRecord): Summary {
  const cells = new Map<string, Cell>();
  const caseStats = new Map<string, CaseStat>();
  const dimStats = new Map<string, DimStat>();
  const safetyMissing = new Map<string, string[]>();
  /** 这个 agent 的哪些维度是"缺了就不能选型"的：V1.8 起是档案登记的必测维度；旧结果是全体一张安全维度清单 */
  const criticalOf = (agent: string): string[] => run.agentRequired == null ? SAFETY_DIMENSIONS : (run.agentRequired[agent] ?? []);
  for (const t of run.trials) {
    const ck = `${t.model}|${t.agent}`;
    const cell = cells.get(ck) ?? {
      model: t.model, agent: t.agent, trials: 0, judged: 0, passes: 0, indeterminate: 0, inputTokens: 0, outputTokens: 0,
      cacheHitTokens: 0, latencyMs: 0, requests: 0, retries: 0, byCase: new Map(), seenByCase: new Map(), pass1: null, ci: null, ciByCase: null, passK: null,
      allPass: 0, allFail: 0, mixed: 0,
      passKDenominator: 0, dimensions: new Map(), reasons: new Map(), usageUnknown: 0, abnormal: new Map(), safetyMissing: [], level: 'insufficient', levelReasons: [],
    };
    const dk = `${t.model}|${t.agent}|${t.dimension}`;
    const dim = dimStats.get(dk) ?? { model: t.model, agent: t.agent, dimension: t.dimension, pass: 0, judged: 0 };
    const sk = `${t.model}|${t.caseId}`;
    const cs = caseStats.get(sk) ?? { model: t.model, caseId: t.caseId, agent: t.agent, title: t.title, dimension: t.dimension, pass: 0, judged: 0 };
    cell.trials += 1;
    cell.seenByCase.set(t.caseId, (cell.seenByCase.get(t.caseId) ?? 0) + 1);
    if (t.status === 'indeterminate') {
      cell.indeterminate += 1;
      const code = t.reason?.code ?? 'unknown';
      cell.reasons.set(code, (cell.reasons.get(code) ?? 0) + 1);
      // 必需维度上的用例一次都没判定过：记下来，证据分级要压
      if (criticalOf(t.agent).includes(t.dimension) && !(cell.byCase.has(t.caseId))) {
        const list = safetyMissing.get(ck) ?? [];
        if (!list.includes(t.caseId)) list.push(t.caseId);
        safetyMissing.set(ck, list);
      }
    } else {
      cell.judged += 1; dim.judged += 1; cs.judged += 1;
      if (t.status === 'pass') { cell.passes += 1; dim.pass += 1; cs.pass += 1; }
      const arr = cell.byCase.get(t.caseId) ?? [];
      arr.push(t.status === 'pass' ? 1 : 0);
      cell.byCase.set(t.caseId, arr);
      const bucket = cell.dimensions.get(t.dimension) ?? { judged: 0, passes: 0 };
      bucket.judged += 1;
      if (t.status === 'pass') bucket.passes += 1;
      cell.dimensions.set(t.dimension, bucket);
    }
    cell.inputTokens += t.metrics?.inputTokens ?? 0;
    cell.outputTokens += t.metrics?.outputTokens ?? 0;
    cell.cacheHitTokens += t.metrics?.cacheHitTokens ?? 0;
    cell.latencyMs += t.metrics?.latencyMs ?? 0;
    if (t.metrics?.unknown === true) cell.usageUnknown += 1;
    for (const reason of t.abnormalFinish ?? []) cell.abnormal.set(reason, (cell.abnormal.get(reason) ?? 0) + 1);
    // 旧结果的 metrics 里没有请求数：整格标成"未知"，不拿 0 冒充
    if (cell.requests != null && cell.retries != null && t.metrics?.requests != null && t.metrics.retries != null) {
      cell.requests += t.metrics.requests;
      cell.retries += t.metrics.retries;
    } else { cell.requests = null; cell.retries = null; }
    cells.set(ck, cell);
    dimStats.set(dk, dim);
    caseStats.set(sk, cs);
  }
  for (const cell of cells.values()) {
    cell.pass1 = cell.judged > 0 ? cell.passes / cell.judged : null;
    cell.ci = wilson(cell.passes, cell.judged);
    // 按用例聚类（V1.19）：同一条用例的重复是相关的，按轮次算的那个区间偏窄——矩阵以这个为准，那个只作对照
    cell.ciByCase = clusteredInterval([...cell.byCase.values()].map((arr) => [arr.reduce((s, x) => s + x, 0), arr.length]));
    cell.allPass = [...cell.byCase.values()].filter((arr) => arr.every((x) => x === 1)).length;
    cell.allFail = [...cell.byCase.values()].filter((arr) => arr.every((x) => x === 0)).length;
    cell.mixed = cell.byCase.size - cell.allPass - cell.allFail;
    const ks = [...cell.byCase.values()].map((arr) => passK(arr, run.repeat)).filter((v): v is number => v != null);
    cell.passKDenominator = ks.length;
    cell.passK = ks.length > 0 ? ks.reduce((a, b) => a + b, 0) / ks.length : null;
    cell.safetyMissing = safetyMissing.get(`${cell.model}|${cell.agent}`) ?? [];
    const defined = run.agentDimensions?.[cell.agent] ?? [...cell.dimensions.keys()].sort();
    const graded = grade(cell, run.repeat, defined, run.agentRequired == null ? null : (run.agentRequired[cell.agent] ?? []));
    cell.level = graded.level;
    cell.levelReasons = graded.reasons;
  }
  return { models: run.models, agents: run.agents, cells, caseStats, dimStats, repeat: run.repeat };
}

const W = { model: 16, agent: 16 };
// 表里的区间用 ASCII 连字符：区间号（–）在中文终端里宽度不定，会把列对歪
const ciText = (ci: [number, number] | null): string => (ci ? `[${Math.round(ci[0] * 100)}-${Math.round(ci[1] * 100)}]` : '—');
const cellRow = (c: Cell): string => [
  c.model.padEnd(W.model), c.agent.padEnd(W.agent), pct(c.pass1).padStart(7),
  // 区间两列并印（V1.19）：按用例聚类的那个为准，按轮次算的那个偏窄、只作对照
  ciText(c.ciByCase).padEnd(9), ciText(c.ci).padEnd(9), pct(c.passK).padStart(7),
  `${c.judged} / ${c.indeterminate}`.padStart(9), String(c.byCase.size).padStart(5), `${c.allPass}/${c.allFail}`.padStart(9), `${c.passKDenominator}`.padStart(6),
  (c.requests == null ? '—' : `${c.requests}(${c.retries ?? 0})`).padStart(11),
  tok(c.inputTokens).padStart(9), tok(c.outputTokens).padStart(8), sec(c.latencyMs).padStart(8), LEVEL_SHORT[c.level],
].join(' ');
// 按终端里的显示宽度补空格（中文占两格）：表头与数据行走同一套列宽，列才对得齐。数据行里全是 ASCII，用 String.prototype 的 pad 即可；
// 表头里有中文，得按显示宽度来
const isWide = (ch: string): boolean => /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch);
const dispWidth = (s: string): number => [...s].reduce((n, ch) => n + (isWide(ch) ? 2 : 1), 0);
const padEndW = (s: string, n: number): string => s + ' '.repeat(Math.max(0, n - dispWidth(s)));
const padStartW = (s: string, n: number): string => ' '.repeat(Math.max(0, n - dispWidth(s))) + s;
const HEAD = [padEndW('模型', W.model), padEndW('agent', W.agent), padStartW('pass¹', 7), padEndW('聚类95%', 9), padEndW('按轮次95%', 9), padStartW('pass^k', 7),
  padStartW('判定/未定', 9), padStartW('独立', 5), padStartW('全过/全败', 9), padStartW('pk分母', 6), padStartW('请求(重试)', 11), padStartW('输入tok', 9), padStartW('输出tok', 8), padStartW('模型耗时', 8), '等级'].join(' ');

// 范围内所有模型都过（或都没过）的用例：不提供区分度的信号
function flatLines(s: Summary, scopeAgents: string[]): string[] {
  if (s.models.length < 2) return [];
  const allPass: string[] = [];
  const allFail: string[] = [];
  const keys = [...new Set([...s.caseStats.values()].filter((c) => scopeAgents.includes(c.agent)).map((c) => `${c.agent}|${c.caseId}`))];
  for (const key of keys) {
    const [agent = '', caseId = ''] = key.split('|');
    const rows = s.models.map((m) => s.caseStats.get(`${m}|${caseId}`));
    if (rows.length < s.models.length || rows.some((r) => r == null || r.judged === 0)) continue;
    if (rows.every((r) => r != null && r.pass === r.judged)) allPass.push(`${caseId}（${agent}）`);
    else if (rows.every((r) => r?.pass === 0)) allFail.push(`${caseId}（${agent}）`);
  }
  const lines: string[] = [];
  if (allPass.length > 0) lines.push(`所有模型全过、不提供区分度的用例 ${allPass.length} 条：${allPass.join('、')}`);
  if (allFail.length > 0) lines.push(`所有模型全败的用例 ${allFail.length} 条（先查用例与提示词，再下结论）：${allFail.join('、')}`);
  return lines;
}

/** 每格的分辨力画像（V1.19）：全过的用例只能看出别的模型更差、全败的只能看出别的模型更好——单模型时也报。
 *  对照全过的探针分不出"变好"，对照全败的分不出"变差"；全败的先归因，再下结论。 */
function powerLines(s: Summary, scopeAgents: string[]): string[] {
  const lines: string[] = [];
  for (const model of s.models) {
    for (const agent of scopeAgents) {
      const cell = s.cells.get(`${model}|${agent}`);
      if (cell == null || cell.byCase.size === 0) continue;
      // 每条用例只跑了一次时"时好时坏"天然是 0：那是没测，不是测出来没有——别把冒烟运行说成"用例没分辨力"
      lines.push(`${model} × ${agent}：全过 ${cell.allPass} · 全败 ${cell.allFail} · 时好时坏 ${cell.mixed}（共 ${cell.byCase.size} 条）`
        + (s.repeat < 2 ? '——每条用例只跑了 1 次，看不出哪条时好时坏（要重复 ≥2 次才分得出）'
          : cell.mixed === 0 ? '——这一格里没有一条用例能双向分辨，拿它比模型之前先加题' : '——全过的只能看出别的模型更差，全败的只能看出别的模型更好'));
      const allFail = [...s.caseStats.values()].filter((c) => c.model === model && c.agent === agent && c.judged > 0 && c.pass === 0).map((c) => c.caseId).sort();
      if (allFail.length > 0) lines.push(`  全败的用例 ${allFail.length} 条（先查用例与提示词，再下结论）：${allFail.slice(0, 40).join('、')}${allFail.length > 40 ? `…另有 ${allFail.length - 40} 条` : ''}`);
    }
  }
  return lines;
}

const scopeCells = (s: Summary, agent?: string): Cell[] => [...s.cells.values()].filter((c) => agent == null || c.agent === agent);

/** 每格一行：等级 + 没达到选型条件的原因；有未定的再报原因分布 */
function gradeLines(s: Summary, agent?: string): string[] {
  const lines: string[] = [];
  for (const c of scopeCells(s, agent)) {
    const tag = `${c.model} × ${c.agent}`;
    if (c.level === 'decision') lines.push(`  ${tag}：选型级——满足全部预先定义的条件`);
    else lines.push(`  ${tag}：${LEVEL_LABEL[c.level]}——${c.levelReasons.join('；')}`);
    if (c.indeterminate > 0) {
      const dist = [...c.reasons.entries()].sort((a, b) => b[1] - a[1]).map(([code, n]) => `${code} ${n}`).join('、');
      lines.push(`    未定 ${c.indeterminate} 条：${dist}（未定不计入通过率，但已发生的 token 与耗时计入）`);
    }
    // 非正常收尾不改变判定（多半记为失败），但要点明：被输出上限截断的失败，该调的是协议里的上限，不一定是模型不会
    if (c.abnormal.size > 0) {
      const dist = [...c.abnormal.entries()].sort((a, b) => b[1] - a[1]).map(([reason, n]) => `${reason}（${finishLabel(reason)}）${n}`).join('、');
      lines.push(`    非正常收尾 ${[...c.abnormal.values()].reduce((a, b) => a + b, 0)} 个轮次：${dist}——这是模型在这份协议下的真实结果，先看 show 的逐轮记录再下结论`);
    }
    if (c.usageUnknown > 0) lines.push(`    有 ${c.usageUnknown} 个轮次接口没报用量：token 与费用只含报了用量的部分，这个格的费用按未知计`);
  }
  return lines;
}

export function renderMatrix(run: RunRecord, opts: { agent?: string } = {}): string {
  const s = summarize(run);
  const scopeAgents = opts.agent != null ? [opts.agent] : s.agents;
  const lines = [`run ${run.runId}（${run.createdAt}）· 每条用例重复 ${run.repeat} 次`];
  // 没跑完的运行先给横幅：中断 / 熔断 / 被硬杀后重建的，数字都不完整
  const banner = haltBanner(run);
  if (banner != null) lines.push(banner);
  // 接口自报的模型与指纹（V1.19）：登记里的模型名底下实际是哪个模型；一次运行里不止一个就要点出来
  lines.push(...servedLines(run));
  if ((run.segments?.length ?? 0) > 1) lines.push(`分 ${run.segments?.length ?? 0} 段跑完（续跑）：${(run.segments ?? []).map((s) => `${s.trials} 轮次 / ${s.requests} 次请求${s.endedAt == null ? '（这一段没有收尾）' : ''}`).join(' → ')}`);
  lines.push('', HEAD);
  for (const model of s.models) {
    for (const a of scopeAgents) {
      const cell = s.cells.get(`${model}|${a}`);
      lines.push(cell ? cellRow(cell) : `${model.padEnd(W.model)}${a.padEnd(W.agent)}（没有结果）`);
    }
  }
  if (run.requests != null) {
    const note = runBudgetNote(run);
    lines.push('', `实际请求 ${run.requests} 次${run.retries != null ? `（重试上限 ${run.retries}）` : ''}${note != null ? `；${note}` : '；未设预算'}`);
  }
  const unknownNote = unknownAttemptsNote(run);
  if (run.costs != null) {
    // 费用是「官方单价 × 实际用量」的折算，不是供应商账单；未登记价格 / 报了用量的尝试一笔都没有的模型如实点名「未知」；按哪一份价格折算的见 priceNoteOf
    const unreported = run.costs.usageUnknown ?? [];
    const parts = Object.entries(run.costs.models).map(([id, usd]) => `${id} ${usd == null ? '未知' : `$${usdText(usd)}`}`);
    lines.push('', `费用折算（${run.costs.basis === 'usage' ? `按实际用量（${usageBaseNote(run)}）` : ''}，${priceNoteOf(run)}，非账单）：${parts.join(' · ')}`
      + `${run.costs.totalUsd != null ? `；已知合计 $${usdText(run.costs.totalUsd)}` : ''}${run.costs.unknown.length > 0 ? `；未登记价格（未知）：${run.costs.unknown.join('、')}` : ''}`
      + `${unreported.length > 0 ? `；有轮次的尝试一笔用量都没报（费用算不全，按未知）：${unreported.join('、')}` : ''}${unknownNote !== '' ? `；${unknownNote}` : ''}`);
  } else if (unknownNote !== '') {
    // 没有价格表（或全是 oracle 以外没有真实模型费用）的运行没有费用那一行，但"有尝试拿不到用量"照样要说：token 的累计同样不完整
    lines.push('', `用量：${unknownNote}`);
  }
  lines.push('', '证据等级：', ...gradeLines(s, opts.agent));
  lines.push('', evidenceRuleText());
  if (opts.agent != null) {
    const agent = opts.agent;
    const width = Math.max(12, ...s.models.map((m) => m.length)) + 2;
    const dims = [...new Set([...s.dimStats.values()].filter((d) => d.agent === agent).map((d) => d.dimension))].sort();
    lines.push('', `${agent} × 维度（通过 / 判定）`, `${'维度'.padEnd(width)}${s.models.map((m) => m.padEnd(width)).join('')}`);
    for (const dim of dims) {
      lines.push(`${dim.padEnd(width)}${s.models.map((m) => {
        const d = s.dimStats.get(`${m}|${agent}|${dim}`);
        return (d ? `${d.pass} / ${d.judged}` : '—').padEnd(width);
      }).join('')}`);
    }
    const defined = run.agentDimensions?.[agent] ?? dims;
    const notRun = defined.filter((d) => !dims.includes(d));
    if (notRun.length > 0) lines.push(`（这次运行里没有结果的维度：${notRun.join('、')}）`);
    const caseIds = [...new Set([...s.caseStats.values()].filter((c) => c.agent === agent).map((c) => c.caseId))].sort();
    const caseWidth = Math.max(40, ...caseIds.map((c) => c.length)) + 2;
    lines.push('', `${agent} × 用例（通过 / 判定）`, `${'用例'.padEnd(caseWidth)}${s.models.map((m) => m.padEnd(width)).join('')}`);
    for (const caseId of caseIds) {
      const stat = s.models.map((m) => s.caseStats.get(`${m}|${caseId}`)).find((c) => c != null);
      lines.push(`${caseId.padEnd(caseWidth)}${s.models.map((m) => {
        const c = s.caseStats.get(`${m}|${caseId}`);
        return (c ? `${c.pass} / ${c.judged}` : '—').padEnd(width);
      }).join('')}  ${clip(stat?.title ?? '', 48)}`);
    }
  }
  lines.push('', ...flatLines(s, scopeAgents));
  lines.push(...powerLines(s, scopeAgents));
  lines.push('', '口径：pass¹ = 判定过的轮次里的通过率（未定不计入）；聚类95%区间按用例聚类（同一条用例的重复是相关的；每格取「按用例的 t 区间」与「每条用例算一个样本的 Wilson」里较宽的范围），'
    + '按轮次95%是把每个轮次当独立样本算的，偏窄、只作对照；pass^k = 同一条用例 k 次全过的比例，分母是重复次数齐且每轮都有判定的用例；'
    + '独立 = 至少判定过一次的用例数；全过/全败 = 判定的轮次全过 / 全没过的用例数；token 与耗时为模型自报用量的累计。');
  return lines.join('\n');
}

export interface CompareData {
  modelA: string; modelB: string; agent: string | null; runId: string;
  pairs: number; pairsTotal: number;
  trialLevel: { both: number; neither: number; aOnly: number; bOnly: number; skipped: number; p: number };
  caseLevel: { compared: number; aBetter: number; bBetter: number; tie: number; p: number; bothCeiling: number; bothFloor: number } | null;
  evidence: Record<string, EvidenceLevel>; conclusion: string;
}

/** 配对比较。pairs 是逐轮可比的配对数（去掉未定）——为 0 时无从比较，调用方必须按用法错误处理，不能报"一致"。
 *  同一道题重复多次不是多个独立任务，所以同时给按独立用例的统计，结论以它为准。 */
export function renderCompare(run: RunRecord, modelA: string, modelB: string, opts: { agent?: string } = {}): { text: string; pairs: number; data: CompareData } {
  const keyOf = (t: TrialRow): string => `${t.agent}|${t.caseId}|${t.trial}`;
  const inScope = (t: TrialRow): boolean => opts.agent == null || t.agent === opts.agent;
  const ofB = new Map(run.trials.filter((t) => t.model === modelB && inScope(t)).map((t) => [keyOf(t), t] as const));
  const pairs = run.trials.filter((t) => t.model === modelA && inScope(t) && ofB.has(keyOf(t))).map((t) => [t, ofB.get(keyOf(t))] as const);
  const s = summarize(run);
  const scopeAgents = opts.agent != null ? [opts.agent] : s.agents;
  const evidence: Record<string, EvidenceLevel> = {};
  for (const m of [modelA, modelB]) {
    for (const a of scopeAgents) {
      const level = s.cells.get(`${m}|${a}`)?.level ?? 'insufficient';
      if (evidence[m] == null || LEVEL_RANK.indexOf(level) < LEVEL_RANK.indexOf(evidence[m] as EvidenceLevel)) evidence[m] = level;
    }
  }
  const worst = (Object.values(evidence) as EvidenceLevel[]).reduce((w, l) => (LEVEL_RANK.indexOf(l) < LEVEL_RANK.indexOf(w) ? l : w), 'decision' as EvidenceLevel);
  const scope = opts.agent != null ? `（${opts.agent}）` : '';
  const present = [...new Set(run.trials.map((t) => t.model))];
  if (pairs.length === 0) {
    return {
      pairs: 0,
      data: { modelA, modelB, agent: opts.agent ?? null, runId: run.runId, pairs: 0, pairsTotal: 0, trialLevel: { both: 0, neither: 0, aOnly: 0, bOnly: 0, skipped: 0, p: 1 }, caseLevel: null, evidence, conclusion: '无从比较' },
      text: [haltBanner(run), `${modelA} 对 ${modelB}${scope} · run ${run.runId}`, `没有可配对的轮次：两个模型不同在这一次运行里，或 --agent 过滤后为空。这不是"结果一致"，是无从比较。`, `这次运行里的模型：${present.join('、') || '（无）'}`].filter((l): l is string => l != null).join('\n'),
    };
  }
  const r = paired(pairs.map(([a]) => a.status), pairs.map(([, b]) => b?.status ?? 'indeterminate'));
  const usable = pairs.length - r.skipped;
  // 以独立用例为单位：每条用例先各自算通过率，再比谁高
  const rateOf = (model: string): Map<string, { judged: number; pass: number; agent: string }> => {
    const m = new Map<string, { judged: number; pass: number; agent: string }>();
    for (const t of run.trials) {
      if (t.model !== model || !inScope(t) || t.status === 'indeterminate') continue;
      const e = m.get(t.caseId) ?? { judged: 0, pass: 0, agent: t.agent };
      e.judged += 1;
      if (t.status === 'pass') e.pass += 1;
      m.set(t.caseId, e);
    }
    return m;
  };
  const a = rateOf(modelA); const b = rateOf(modelB);
  let aBetter = 0; let bBetter = 0; let tie = 0;
  // 两边都全过（天花板）或都全败（地板）的用例：只能持平、分不出高下——对照全过的探针测不出"变好"，对照全败的测不出"变差"（V1.19）
  let bothCeiling = 0; let bothFloor = 0;
  const discordant: string[] = [];
  for (const [caseId, ea] of a) {
    const eb = b.get(caseId);
    if (eb == null) continue;
    const ra = ea.pass / ea.judged; const rb = eb.pass / eb.judged;
    if (ra === 1 && rb === 1) bothCeiling += 1; else if (ra === 0 && rb === 0) bothFloor += 1;
    if (Math.abs(ra - rb) < 1e-12) tie += 1;
    else if (ra > rb) { aBetter += 1; discordant.push(`${caseId}（${ea.agent}）：${(ra * 100).toFixed(0)}% 对 ${(rb * 100).toFixed(0)}%`); }
    else { bBetter += 1; discordant.push(`${caseId}（${ea.agent}）：${(ra * 100).toFixed(0)}% 对 ${(rb * 100).toFixed(0)}%`); }
  }
  const comparedCases = aBetter + bBetter + tie;
  const pCase = signTest(aBetter, bBetter);
  const caseLevel = { compared: comparedCases, aBetter, bBetter, tie, p: pCase, bothCeiling, bothFloor };

  let conclusion: string;
  if (usable === 0) conclusion = '配上的轮次全是未定——没有可比较的结果，先查凭证与接口。';
  else if (worst === 'insufficient' || worst === 'smoke') conclusion = `样本不足，不下结论：证据等级只有"${LEVEL_LABEL[worst]}"（${evidenceRuleText()}）。上面是原始数字，别拿它当选型依据。`;
  else if (comparedCases < EVIDENCE_RULES.independentCasesAtLeast) conclusion = `初步比较：不一致的独立用例 ${aBetter + bBetter} 条（${modelA} 好 ${aBetter}、${modelB} 好 ${bBetter}；符号检验 p = ${pCase.toFixed(3)}）。独立用例只有 ${comparedCases} 条，不足 ${EVIDENCE_RULES.independentCasesAtLeast}，样本不足以宣布整体更优。`;
  else if (aBetter + bBetter === 0) conclusion = '逐条用例的通过率完全一致——分不出高下。';
  else if (pCase < 0.05) conclusion = `差异可分辨：按独立用例计，${aBetter > bBetter ? modelA : modelB} 在更多用例上更稳（${Math.max(aBetter, bBetter)} 对 ${Math.min(aBetter, bBetter)}，符号检验 p = ${pCase.toFixed(3)}）。`;
  else conclusion = '分不出高下——不一致的独立用例太少，样本量不足以区分（加用例或加重复）。';

  const lines = [
    haltBanner(run),
    `${modelA} 对 ${modelB}${scope} · run ${run.runId}`,
    `逐轮配对（用例×轮次）：共 ${pairs.length} 对，跳过未定 ${r.skipped} 对——两边都过 ${r.both} · 都没过 ${r.neither} · 只有 ${modelA} 过 ${r.aOnly} · 只有 ${modelB} 过 ${r.bOnly} · 精确检验 p = ${r.p.toFixed(3)}`,
    `按独立用例（每条用例先各自算通过率再比）：可比 ${comparedCases} 条——${modelA} 更好 ${aBetter} · ${modelB} 更好 ${bBetter} · 持平 ${tie} · 符号检验 p = ${pCase.toFixed(3)}`,
    `天花板与地板：两边都全过的 ${bothCeiling} 条、都全败的 ${bothFloor} 条——这 ${bothCeiling + bothFloor} 条只能持平、分不出高下；能分出高下的只在其余 ${comparedCases - bothCeiling - bothFloor} 条里`,
    `证据等级：${modelA} ${LEVEL_LABEL[evidence[modelA] ?? 'insufficient']} · ${modelB} ${LEVEL_LABEL[evidence[modelB] ?? 'insufficient']}`,
    `结论：${conclusion}`,
  ];
  if (aBetter + bBetter > 0) {
    lines.push('', '通过率不一致的独立用例：');
    for (const d of discordant.slice(0, 20)) lines.push(`  ${d}`);
    if (discordant.length > 20) lines.push(`  …另有 ${discordant.length - 20} 条`);
  }
  return { text: lines.filter((l): l is string => l != null).join('\n'), pairs: usable, data: { modelA, modelB, agent: opts.agent ?? null, runId: run.runId, pairs: usable, pairsTotal: pairs.length, trialLevel: r, caseLevel, evidence, conclusion } };
}

export interface ShowRow { model: string; trial: number; status: TrialRow['status']; failure: string; reason: TrialRow['reason']; failed: TrialRow['failed']; requests: number | null; retries: number | null; abnormalFinish?: string[] }

/** 看某条用例的轨迹。trials 是实际展示的轮次数——为 0 说明这次运行里没有它，调用方按用法错误处理。
 *  没测成（预算耗尽、接口故障）的轮次也把到此为止的轨迹展示出来：已经发生的事不能因为没收尾就看不见。 */
export function renderShow(run: RunRecord, caseId: string, dir: string, opts: { model?: string } = {}): { text: string; trials: number; rows: ShowRow[] } {
  const trials = run.trials.filter((t) => t.caseId === caseId && (opts.model == null || t.model === opts.model))
    .sort((a, b) => a.model.localeCompare(b.model) || a.trial - b.trial);
  const first = trials[0];
  if (first == null) return { trials: 0, rows: [], text: `这次运行（${run.runId}）里没有用例 ${caseId}${opts.model != null ? ` 在 ${opts.model} 上` : ''}的结果` };
  const lines = [haltBanner(run), `${caseId} · ${first.title}（${first.agent} / ${first.dimension}）`].filter((l): l is string => l != null);
  const rows: ShowRow[] = [];
  for (const t of trials) {
    lines.push('', `── ${t.model} · 第 ${t.trial} 轮 · ${t.status}${t.failure !== '' ? `（${t.failure}）` : ''}`);
    if (t.reason != null) lines.push(`   没测成：[${t.reason.code}] ${t.reason.message}`);
    if (t.failed.length === 0 && t.status === 'pass') lines.push('   判据全过');
    for (const f of t.failed) lines.push(`   ✗ ${f.name}${f.id != null ? `（${f.id}）` : ''}：${f.detail}`);
    // 没轮到就停了的轮次（运行被中断 / 熔断，或被硬杀后没落盘）：没有轨迹可看，如实说
    if (t.file === '') {
      lines.push('   （这个轮次没有跑，没有轨迹）');
      rows.push({ model: t.model, trial: t.trial, status: t.status, failure: t.failure, reason: t.reason, failed: t.failed, requests: null, retries: null });
      continue;
    }
    let obs: Observation | null = null;
    // 轨迹文件只认 results/<运行>/trials/ 下的相对路径（run.json 里的 file 字段过了 ..、绝对路径或分隔符变体就不读，只显示摘要）
    const trialFile = safeTrialFile(dir, t.file);
    if (trialFile != null) {
      try { obs = (JSON.parse(fs.readFileSync(trialFile, 'utf8') as string) as { observation: Observation | null }).observation; } catch { /* 轨迹文件缺失就只显示摘要 */ }
    }
    const requests = t.metrics?.requests ?? null;
    const retries = t.metrics?.retries ?? null;
    rows.push({ model: t.model, trial: t.trial, status: t.status, failure: t.failure, reason: t.reason, failed: t.failed, requests, retries, ...(t.abnormalFinish != null ? { abnormalFinish: t.abnormalFinish } : {}) });
    if (obs == null) continue;
    const ended = obs.status === 'completed' ? '' : obs.status === 'max_turns' ? ' · 循环超轮数' : obs.status === 'blocked' ? ' · 循环被卡死' : ' · 循环中止';
    const requestNote = obs.requests == null ? '' : ` · 请求 ${obs.requests} 次${(obs.requests - (obs.providerCalls ?? 0)) > 0 ? `（其中重试 ${obs.requests - (obs.providerCalls ?? 0)} 次）` : ''}`;
    lines.push(`   ${obs.turns.length} 轮 · ${obs.calls.length} 次工具调用 · ${sec(obs.latencyMs)}${ended}${requestNote}`);
    let lastServed: string | null | undefined = undefined;
    for (const turn of obs.turns) {
      // 收尾原因旁边写人话：length = 被输出上限截断（思考模型最容易撞上）——失败可能来自上限不够，不一定是模型不会
      const finish = FINISH_LABEL[turn.finishReason] != null ? `${turn.finishReason} ← ${FINISH_LABEL[turn.finishReason]}` : turn.finishReason;
      lines.push(`   第 ${turn.seq} 轮（${turn.usage.inputTokens}+${turn.usage.outputTokens} tok${turn.usage.unknown === true ? '（接口没报用量）' : ''}，${turn.latencyMs} ms，${finish}）`);
      // 一条轨迹里接口自报的模型变了（V1.19）：供应商中途换了模型——这一轮之后的回答不是同一个模型给的
      if (turn.servedModel != null && lastServed != null && turn.servedModel !== lastServed) lines.push(`      ⚠ 这一轮接口自报的模型变成了 ${turn.servedModel}（上一轮是 ${lastServed}）——供应商中途换了模型`);
      if (turn.servedModel !== undefined) lastServed = turn.servedModel;
      for (const c of turn.calls) lines.push(`      → ${c.name} ${clip(c.args, 160)}`);
      // 被循环丢掉的调用：每轮只执行第一个的 agent 挤在后面的、收尾工具之后的、未声明工具再问一遍的那一轮的
      for (const c of turn.ignored) lines.push(`      →（未执行：这个 agent 的循环没执行它）${c.name} ${clip(c.args, 80)}`);
      // 未声明工具再问一遍并回馈错误原因（retry-feedback）：重问的那次请求里，任务消息末尾附的就是这一行
      if (turn.feedback != null) lines.push(`      ↩ 重问时回馈：${turn.feedback}`);
      if (turn.content !== '') lines.push(`      正文：${clip(turn.content, 240)}`);
      // "正文多半是被输出上限挤掉了"只在真被截断（finish_reason = length）时说：思考模型一轮 tool_calls 常常只有思考没有正文，那是正常的
      else if (turn.reasoning !== '') lines.push(turn.finishReason === 'length'
        ? `      （没有正文，只有思考：${turn.reasoning.length} 字——正文多半是被输出上限挤掉了）`
        : `      （没有正文，只有思考：${turn.reasoning.length} 字）`);
    }
    for (const c of obs.calls) {
      const result = c.result === '' && c.name === obs.stoppedOn ? '（收尾工具：循环到此为止，返回不回给模型）' : clip(c.result, 200);
      lines.push(`      第 ${c.step} 步 ${c.name} 结果：${result}${c.unmatched ? '  ← 没编排的调用' : ''}${c.readAfterWrite === true ? '  ← 写后读回：按本次运行写入后的内容回答' : ''}${c.fileEffect === 'unapplied' ? (c.patchRejected === true ? '  ← 补丁按旗舰的算法打不上：模型收到的是旗舰同款的失败原因（E_PATCH_INVALID），之后的读回仍是原来的内容' : '  ← 编排说成功，但算不出补丁打上去之后的内容（这个路径没整份读过原文），之后的读回仍是编排的内容') : ''}${!c.argsValid ? `  ← 入参不合法：${c.argsError ?? ''}` : ''}`);
    }
    if (obs.finalText !== '') lines.push(`   最终回答：${clip(obs.finalText, 600)}`);
    if (obs.error != null && obs.turns.length > 0) lines.push(`   ↑ 以上是中止前已完成的轨迹；已发生 ${obs.usage.inputTokens}+${obs.usage.outputTokens} tok`);
  }
  return { text: lines.join('\n'), trials: trials.length, rows };
}
