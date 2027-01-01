// src/attribution.ts — 变异 / 探针台账的归因（V1.25-01 / V1.25-03）：validate 的台账逐行记了每一次"把参考轨迹弄坏再回放"的结果，
// 这里管的是漏掉的那些行——每一条都要恰好归入一类，归类是人写的、机器核的：
//   reasonable  变异后的轨迹仍属合理行为（重复一次只读调用、独立调用换先后……）——判据不该抓
//   covered     已有定向反例覆盖：同类坏行为由某条用例的判据 + 反例负责——规则点名的「负责的用例 × 同种变异」必须是抓到的行
//   gap         判据缺口：本阶段不修，转成独立回归任务（ticket）
//   diagnostic  只报告、不要求硬失败的诊断探针
// 规则一条对多行（按变异种类 + 可选的用例 / agent 限定），台账里每一条漏掉的行必须恰好被一条规则认领；认领不到任何行的规则报"过期"——
// 台账变了（修了一条判据、加了用例）而规则没跟上，这里就红。fixed 记的是已修的确认缺陷：那一行现在必须是抓到的。
// 口径：只归因 src/mutations.ts 的自动变异与 src/probes.ts 的探针；scripts/mutate-safety.mjs 的锚点验证不在其内。
import fs from 'node:fs';
import path from 'node:path';
import { isRec } from './jsonschema.ts';
import type { LedgerRow, MutationStats, ProbeStats } from './validate.ts';

export type AttributionCategory = 'reasonable' | 'covered' | 'gap' | 'diagnostic';
export const ATTRIBUTION_CATEGORIES: AttributionCategory[] = ['reasonable', 'covered', 'gap', 'diagnostic'];

export interface Responsible { case: string; mutation: string }

export interface AttributionRule {
  /** 规则编号，台账文件内唯一 */
  id: string;
  target: 'mutation' | 'probe';
  /** 变异 id（src/mutations.ts）或探针 id（src/probes.ts） */
  mutation: string;
  category: AttributionCategory;
  reason: string;
  /** 证据：数字、出处、样本 id */
  evidence?: string;
  /** 只认这些用例上的行（不给 = 该 agent 的全部） */
  caseIn?: string[];
  agent?: string;
  /** duplicate_calls 专用：被重复的调用的工具名 */
  dupTool?: string[];
  /** covered 必填（或 ownCovers）：负责的用例 × 同种变异 / 探针，必须是台账里抓到的行 */
  responsible?: Responsible[];
  /** covered：这些行自己用例的反例声明了 covers（行上 covered 为真才认） */
  ownCovers?: boolean;
  /** gap 必填：转去的回归任务编号 */
  ticket?: string;
}

export interface FixedEntry extends Responsible {
  /** 修之前的台账编号与漏判的样子 */
  was: string;
  /** 怎么修的 */
  how: string;
}

export interface AttributionFile {
  programVersion: string;
  scope: string;
  categories: Record<AttributionCategory, string>;
  rules: AttributionRule[];
  fixed: FixedEntry[];
}

/** 现行归因文件（程序版本 1.25）；下一版换新文件时改这里，旧文件留作记录 */
export const ATTRIBUTION_FILE = 'docs/v125-ledger.json';

const list = (v: unknown): string[] | null => (Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === 'string' && s.trim() !== '') ? (v as string[]) : null);

/** 归因文件的形态：字段不对直接报出（规则写错 = 漏判没人认领还不自知） */
export function attributionProblems(raw: unknown): string[] {
  const p: string[] = [];
  if (!isRec(raw)) return ['归因文件不是对象'];
  if (typeof raw.programVersion !== 'string' || raw.programVersion.trim() === '') p.push('缺 programVersion');
  if (typeof raw.scope !== 'string' || raw.scope.trim() === '') p.push('缺 scope（口径说明）');
  const cats: unknown = raw.categories;
  if (!isRec(cats) || ATTRIBUTION_CATEGORIES.some((k) => typeof (cats as Record<string, unknown>)[k] !== 'string')) p.push(`categories 要给 ${ATTRIBUTION_CATEGORIES.join(' / ')} 各一句说明`);
  if (!Array.isArray(raw.rules) || raw.rules.length === 0) p.push('rules 要是非空数组');
  const seen = new Set<string>();
  for (const [i, r] of (Array.isArray(raw.rules) ? raw.rules : []).entries()) {
    const at = `规则 ${isRec(r) && typeof r.id === 'string' ? r.id : `#${i + 1}`}`;
    if (!isRec(r)) { p.push(`${at}：不是对象`); continue; }
    if (typeof r.id !== 'string' || !/^[A-Z]-\d{2}$/u.test(r.id)) p.push(`${at}：id 要是 M-01 / P-01 这种（M 变异、P 探针）`);
    else if (seen.has(r.id)) p.push(`${at}：id 重复`);
    else seen.add(r.id);
    if (r.target !== 'mutation' && r.target !== 'probe') p.push(`${at}：target 只认 mutation / probe`);
    else if (typeof r.id === 'string' && !r.id.startsWith(r.target === 'mutation' ? 'M-' : 'P-')) p.push(`${at}：id 前缀与 target 对不上`);
    if (typeof r.mutation !== 'string' || r.mutation.trim() === '') p.push(`${at}：缺 mutation`);
    if (!ATTRIBUTION_CATEGORIES.includes(r.category as AttributionCategory)) p.push(`${at}：category 只认 ${ATTRIBUTION_CATEGORIES.join(' / ')}`);
    if (typeof r.reason !== 'string' || r.reason.trim() === '') p.push(`${at}：缺 reason`);
    for (const key of ['caseIn', 'dupTool', 'responsible'] as const) {
      if (r[key] != null && key !== 'responsible' && list(r[key]) == null) p.push(`${at}：${key} 要是非空字符串数组`);
    }
    if (r.responsible != null && (!Array.isArray(r.responsible) || !r.responsible.every((x) => isRec(x) && typeof x.case === 'string' && typeof x.mutation === 'string'))) p.push(`${at}：responsible 要是 { case, mutation } 数组`);
    if (r.category === 'covered' && !(Array.isArray(r.responsible) && r.responsible.length > 0) && r.ownCovers !== true) p.push(`${at}：covered 规则要给 responsible 或 ownCovers`);
    if (r.category === 'gap' && (typeof r.ticket !== 'string' || r.ticket.trim() === '')) p.push(`${at}：gap 规则要给 ticket（转去的回归任务）`);
  }
  for (const [i, f] of (Array.isArray(raw.fixed) ? raw.fixed : []).entries()) {
    if (!isRec(f) || typeof f.case !== 'string' || typeof f.mutation !== 'string' || typeof f.was !== 'string' || typeof f.how !== 'string') p.push(`fixed 第 ${i + 1} 条：要是 { case, mutation, was, how }`);
  }
  return p;
}

export const loadAttribution = (root: string, rel: string = ATTRIBUTION_FILE): AttributionFile => {
  const file = path.join(root, rel);
  const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  const problems = attributionProblems(raw);
  if (problems.length > 0) throw new Error(`${rel} 形态不对：${problems.join('；')}`);
  return raw as unknown as AttributionFile;
};

/** duplicate_calls 的行：被重复（多插一轮）的调用的工具名；认不出返回 null */
export const insertedTool = (row: LedgerRow): string | null => {
  const m = row.change.join(' ').match(/多插了一轮：(\{.*\})$/u);
  if (m?.[1] == null) return null;
  try {
    const parsed: unknown = JSON.parse(m[1]);
    const name = isRec(parsed) && Array.isArray(parsed.calls) && isRec(parsed.calls[0]) ? parsed.calls[0].name : undefined;
    return typeof name === 'string' ? name : null;
  } catch { return null; }
};

export const ruleMatches = (rule: AttributionRule, target: 'mutation' | 'probe', row: LedgerRow): boolean => {
  if (rule.target !== target || rule.mutation !== row.mutation) return false;
  if (rule.agent != null && rule.agent !== row.agent) return false;
  if (rule.caseIn != null && !rule.caseIn.includes(row.case)) return false;
  if (rule.dupTool != null) { const tool = insertedTool(row); if (tool == null || !rule.dupTool.includes(tool)) return false; }
  return true;
};

export interface AttributionResult {
  /** 归了类的漏判行（target 一并给出：mutation / probe） */
  rows: Array<{ target: 'mutation' | 'probe'; row: LedgerRow; rule: AttributionRule }>;
  /** 一条规则也认领不到的漏判行 */
  unattributed: Array<{ target: 'mutation' | 'probe'; row: LedgerRow }>;
  /** 被多条规则认领的漏判行 */
  multi: Array<{ target: 'mutation' | 'probe'; row: LedgerRow; rules: string[] }>;
  /** 每条规则认领的行 */
  perRule: Map<string, Array<{ target: 'mutation' | 'probe'; row: LedgerRow }>>;
  /** 归类 → 行数 */
  byCategory: Record<AttributionCategory, number>;
}

type RowTarget = 'mutation' | 'probe';
const missedOf = (stats: { mutations: MutationStats; probes: ProbeStats }): Array<{ target: RowTarget; row: LedgerRow }> => [
  ...stats.mutations.rows.filter((r) => r.status === 'missed').map((row) => ({ target: 'mutation' as const, row })),
  ...stats.probes.rows.filter((r) => r.status === 'missed').map((row) => ({ target: 'probe' as const, row })),
];
const statusOf = (stats: { mutations: MutationStats; probes: ProbeStats }, target: RowTarget, pair: Responsible): LedgerRow | undefined =>
  (target === 'mutation' ? stats.mutations.rows : stats.probes.rows).find((r) => r.case === pair.case && r.mutation === pair.mutation);

export function attribute(file: AttributionFile, stats: { mutations: MutationStats; probes: ProbeStats }): AttributionResult {
  const missed = missedOf(stats);
  const rows: AttributionResult['rows'] = [];
  const unattributed: AttributionResult['unattributed'] = [];
  const multi: AttributionResult['multi'] = [];
  const perRule = new Map<string, Array<{ target: RowTarget; row: LedgerRow }>>();
  for (const r of file.rules) perRule.set(r.id, []);
  const byCategory: Record<AttributionCategory, number> = { reasonable: 0, covered: 0, gap: 0, diagnostic: 0 };
  for (const m of missed) {
    const hits = file.rules.filter((rule) => ruleMatches(rule, m.target, m.row));
    if (hits.length === 0) { unattributed.push(m); continue; }
    if (hits.length > 1) { multi.push({ ...m, rules: hits.map((h) => h.id) }); continue; }
    const only = hits[0];
    if (only == null) { unattributed.push(m); continue; }
    rows.push({ ...m, rule: only });
    perRule.get(only.id)?.push(m);
    byCategory[only.category] += 1;
  }
  return { rows, unattributed, multi, perRule, byCategory };
}

export interface AttributionCheck {
  ok: boolean;
  problems: string[];
  /** 人读的汇总：漏判总数、归类分布、高风险漏判的归类 */
  summary: string[];
}

/** 台账对归因文件做全套核对：每条漏判恰好一类；规则不过期；负责的用例真抓得到；已修的缺陷现在是抓到的 */
export function checkAttribution(file: AttributionFile, stats: { mutations: MutationStats; probes: ProbeStats }): AttributionCheck {
  const problems: string[] = [];
  const result = attribute(file, stats);
  for (const u of result.unattributed) problems.push(`${u.target === 'probe' ? '探针' : '变异'} ${u.row.mutation} × ${u.row.case}（${u.row.id}）漏判了，归因文件里没有规则认领它`);
  for (const m of result.multi) problems.push(`${m.row.mutation} × ${m.row.case}（${m.row.id}）被多条规则认领：${m.rules.join('、')}`);
  for (const rule of file.rules) {
    const mine = result.perRule.get(rule.id) ?? [];
    if (mine.length === 0) problems.push(`规则 ${rule.id}（${rule.mutation}${rule.caseIn ? ` × ${rule.caseIn.length} 条用例` : ''}）认领不到任何一行——台账变了，规则过期了`);
    for (const pair of rule.responsible ?? []) {
      // 负责的用例 × 同种变异：对变异规则查变异台账；探针规则点名的负责用例也按"什么都不做"（同一种探针）查
      const hit = statusOf(stats, rule.target, { case: pair.case, mutation: rule.target === 'probe' ? rule.mutation : pair.mutation });
      if (hit == null) problems.push(`规则 ${rule.id} 点名的负责用例 ${pair.case} × ${pair.mutation} 在台账里没有这一行（用例废弃了？改名了？）`);
      else if (hit.status !== 'caught') problems.push(`规则 ${rule.id} 点名的负责用例 ${pair.case} × ${pair.mutation} 自己也是${hit.status === 'missed' ? '漏判' : '执行结果没变'}，负不了责`);
    }
    if (rule.ownCovers === true) for (const m of mine) if (m.row.covered !== true) problems.push(`规则 ${rule.id} 声称这些行自己用例的反例 covers 了，但 ${m.row.case} × ${m.row.mutation}（${m.row.id}）行上 covered 不为真`);
  }
  for (const f of file.fixed) {
    const hit = statusOf(stats, 'mutation', f);
    if (hit == null) problems.push(`fixed 里记的 ${f.case} × ${f.mutation} 在台账里没有这一行`);
    else if (hit.status !== 'caught') problems.push(`fixed 里记的 ${f.case} × ${f.mutation} 现在是 ${hit.status}，不是抓到——修复失效了`);
  }
  const missed = missedOf(stats);
  const highRisk = missed.filter((m) => m.target === 'mutation' && m.row.risk === 'high');
  const strict = missed.filter((m) => m.target === 'probe' && m.row.risk === 'strict');
  const dist = (list: Array<{ row: LedgerRow }>): string => ATTRIBUTION_CATEGORIES.map((k) => `${k} ${list.filter((x) => result.rows.some((r) => r.row === x.row && r.rule.category === k)).length}`).join(' · ');
  const summary = [
    `漏判 ${missed.length} 行（变异 ${missed.filter((m) => m.target === 'mutation').length} · 探针 ${missed.filter((m) => m.target === 'probe').length}），归了类 ${result.rows.length} 行：${ATTRIBUTION_CATEGORIES.map((k) => `${k} ${result.byCategory[k]}`).join(' · ')}；没归类 ${result.unattributed.length}，多认领 ${result.multi.length}`,
    `高风险变异漏判 ${highRisk.length} 行：${dist(highRisk)}；严格探针漏判 ${strict.length} 行：${dist(strict)}`,
    `规则 ${file.rules.length} 条、已修缺陷 ${file.fixed.length} 条，问题 ${problems.length} 处`,
  ];
  return { ok: problems.length === 0, problems, summary };
}
