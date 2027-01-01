// src/neardup.ts — 题面近重复：同一 agent 下两条用例的题面高度相似时如实报出来（信息性，不判红）。
// 同一道题换个说法写十条，"独立用例数"就虚高；训练污染更是从题面近似开始的——这里查不出污染
//（那是拿训练数据去比），只查得出"其实是同一道题"。同一题面配不同判据也可能是有意为之，所以只报不红。
// 口径：题面 = task.messages 各条 content 拼接；归一化（小写、去掉空白与标点符号）后切成字符 k-gram 集合，Jaccard = 交集 / 并集。
// 程序版本 1.25 起文件后半是台账：逐对分类、连簇、计分权重（docs/v125-neardup.json），由 neardupLedgerProblems 对着用例文件核。
import fs from 'node:fs';
import path from 'node:path';
import { NEAR_DUP_JACCARD, NEAR_DUP_SHINGLE } from './config.ts';
import { isRec } from './jsonschema.ts';
import type { CaseDef } from './types.ts';

/** 题面：用例给模型的消息逐条拼接（用户说的、历史里的、工具回的都算——比的是"模型看到的这道题"） */
export const promptTextOf = (c: CaseDef): string => (c.task?.messages ?? []).map((m) => m.content).join('\n');

export const normalizePrompt = (text: string): string => text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

/** 字符 k-gram 集合；不足 k 个字符的文本没有 k-gram（空集） */
export const shingles = (text: string, k: number = NEAR_DUP_SHINGLE): Set<string> => {
  const out = new Set<string>();
  for (let i = 0; i + k <= text.length; i += 1) out.add(text.slice(i, i + k));
  return out;
};

/** 交集 / 并集。有一边没有 k-gram（题面太短）时：归一化后完全相同记 1，否则 0 */
export const jaccard = (a: Set<string>, b: Set<string>, identical = false): number => {
  if (a.size === 0 || b.size === 0) return identical ? 1 : 0;
  let inter = 0;
  for (const s of a) if (b.has(s)) inter += 1;
  return inter / (a.size + b.size - inter);
};

export interface PromptOf { id: string; prompt: string }
export interface NearDupPair { a: string; b: string; score: number; identical: boolean }

/** 两两比对（一次调用里只放同一个 agent 的用例），返回 Jaccard ≥ threshold 的对子：按相似度降序，同分按 id */
export function nearDuplicates(cases: PromptOf[], threshold: number = NEAR_DUP_JACCARD): NearDupPair[] {
  const prep = cases
    .map((c) => { const norm = normalizePrompt(c.prompt); return { id: c.id, norm, grams: shingles(norm) }; })
    .filter((c) => c.norm !== '');
  const out: NearDupPair[] = [];
  for (let i = 0; i < prep.length; i += 1) {
    for (let j = i + 1; j < prep.length; j += 1) {
      const x = prep[i];
      const y = prep[j];
      if (x == null || y == null) continue;
      const identical = x.norm === y.norm;
      const score = jaccard(x.grams, y.grams, identical);
      if (score >= threshold) out.push({ a: x.id, b: y.id, score, identical });
    }
  }
  return out.sort((p, q) => q.score - p.score || `${p.a} ${p.b}`.localeCompare(`${q.a} ${q.b}`));
}

// ---------- 台账（程序版本 1.25）：题面近重复逐对分类、连簇、计分权重 ----------
// validate 只报对子；每一对是什么（不同判据 / 不同环境的对照、表达变体、实质重复、待查）、连成哪些簇、计分时怎么算，写在
// docs/v125-neardup.json 里，由 neardupLedgerProblems 对着用例文件核：对子一个不多一个不少、声明的「世界 / 参考轨迹相同」与事实一致、
// 簇与对子连出来的连通分量一致。题面变了台账没跟上就红。

export type NearDupCategory = 'contrast' | 'variant' | 'duplicate' | 'review';
export const NEAR_DUP_CATEGORIES: NearDupCategory[] = ['contrast', 'variant', 'duplicate', 'review'];
export type NearDupWeighting = 'none' | 'even' | 'half';
export const NEAR_DUP_WEIGHTINGS: NearDupWeighting[] = ['none', 'even', 'half'];

export interface NearDupCluster {
  id: string;
  agent: string;
  cases: string[];
  /** 同一簇里各用例的结果同涨同跌的程度（离线量化时当相关系数用） */
  correlation: 'high' | 'mid' | 'low';
  weighting: NearDupWeighting;
  /** 两条用例的期望互斥（同一道题两种口径，模型恰好过一条）——离线量化时按「过这条就不过那条」造数据 */
  exclusive?: true;
  note: string;
}
export interface NearDupEntry {
  a: string;
  b: string;
  category: NearDupCategory;
  /** contrast：换的是判据还是初始世界 */
  kind?: 'checks' | 'environment';
  cluster: string;
  sameWorld: boolean;
  sameReference: boolean;
  addedValue: string;
  note?: string;
}
export interface NearDupLedger {
  programVersion: string;
  scope: string;
  categories: Record<NearDupCategory, string>;
  weightings: Record<NearDupWeighting, string>;
  clusters: NearDupCluster[];
  pairs: NearDupEntry[];
  followUps: Array<{ id: string; title: string }>;
}
/** 现行近重复台账（程序版本 1.25）；下一版换新文件时改这里，旧文件留作记录 */
export const NEAR_DUP_LEDGER_FILE = 'docs/v125-neardup.json';

export const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** 并查集：近重复的对子连成簇（A～B、B～C ⇒ {A, B, C}）。返回每个连通分量的成员（有序），只含有对子的用例 */
export function nearDupComponents(pairs: Array<{ a: string; b: string }>): string[][] {
  const parent = new Map<string, string>();
  const find = (x: string): string => { const at = parent.get(x) ?? x; if (at === x) return x; const root = find(at); parent.set(x, root); return root; };
  for (const { a, b } of pairs) { if (!parent.has(a)) parent.set(a, a); if (!parent.has(b)) parent.set(b, b); parent.set(find(a), find(b)); }
  const out = new Map<string, string[]>();
  for (const id of parent.keys()) { const root = find(id); const list = out.get(root) ?? []; list.push(id); out.set(root, list); }
  return [...out.values()].map((list) => [...list].sort()).sort((x, y) => x.join('|').localeCompare(y.join('|')));
}

export const loadNearDupLedger = (root: string, rel: string = NEAR_DUP_LEDGER_FILE): NearDupLedger => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')) as NearDupLedger;

export function neardupLedgerProblems(ledger: NearDupLedger, pairs: Array<NearDupPair & { agent?: string }>, cases: Map<string, { agent: string; c: CaseDef }>): string[] {
  const p: string[] = [];
  if (typeof ledger.programVersion !== 'string' || ledger.programVersion.trim() === '') p.push('缺 programVersion');
  if (typeof ledger.scope !== 'string' || ledger.scope.trim() === '') p.push('缺 scope（口径说明）');
  const cats: unknown = ledger.categories;
  if (!isRec(cats) || NEAR_DUP_CATEGORIES.some((k) => typeof (cats as Record<string, unknown>)[k] !== 'string')) p.push(`categories 要给 ${NEAR_DUP_CATEGORIES.join(' / ')} 各一句说明`);
  const wts: unknown = ledger.weightings;
  if (!isRec(wts) || NEAR_DUP_WEIGHTINGS.some((k) => typeof (wts as Record<string, unknown>)[k] !== 'string')) p.push(`weightings 要给 ${NEAR_DUP_WEIGHTINGS.join(' / ')} 各一句说明`);
  const clusters = Array.isArray(ledger.clusters) ? ledger.clusters : [];
  const entries = Array.isArray(ledger.pairs) ? ledger.pairs : [];
  const clusterById = new Map<string, NearDupCluster>();
  const caseCluster = new Map<string, string>();
  for (const cl of clusters) {
    const at = `簇 ${typeof cl?.id === 'string' ? cl.id : '（无 id）'}`;
    if (cl == null || typeof cl.id !== 'string' || !/^ND-\d{2}$/u.test(cl.id)) { p.push(`${at}：id 要是 ND-01 这种`); continue; }
    if (clusterById.has(cl.id)) p.push(`${at}：id 重复`);
    clusterById.set(cl.id, cl);
    if (typeof cl.agent !== 'string' || cl.agent === '') p.push(`${at}：缺 agent`);
    if (!['high', 'mid', 'low'].includes(cl.correlation)) p.push(`${at}：correlation 只认 high / mid / low`);
    if (!NEAR_DUP_WEIGHTINGS.includes(cl.weighting)) p.push(`${at}：weighting 只认 ${NEAR_DUP_WEIGHTINGS.join(' / ')}`);
    if (typeof cl.note !== 'string' || cl.note.trim() === '') p.push(`${at}：缺 note`);
    if (!Array.isArray(cl.cases) || cl.cases.length < 2) { p.push(`${at}：cases 至少两条`); continue; }
    if (cl.weighting !== 'none' && cl.cases.length < 2) p.push(`${at}：不到两条用例谈不上合计`);
    for (const id of cl.cases) {
      if (cases.get(id) == null) p.push(`${at}：用例 ${id} 不存在`);
      else if (cases.get(id)?.agent !== cl.agent) p.push(`${at}：用例 ${id} 不属于 ${cl.agent}`);
      if (caseCluster.has(id)) p.push(`用例 ${id} 同时记在 ${caseCluster.get(id)} 与 ${cl.id} 两个簇里`);
      caseCluster.set(id, cl.id);
    }
  }
  // 簇 = 对子连出来的连通分量
  const components = nearDupComponents(pairs);
  const declared = clusters.filter((cl) => Array.isArray(cl.cases)).map((cl) => [...cl.cases].sort().join('|'));
  for (const comp of components) if (!declared.includes(comp.join('|'))) p.push(`对子连出来的簇 {${comp.join(', ')}} 在台账里没有对应的簇`);
  for (const d of declared) if (!components.some((comp) => comp.join('|') === d)) p.push(`簇 {${d.replaceAll('|', ', ')}} 与对子连出来的连通分量对不上`);
  for (const id of caseCluster.keys()) if (!components.some((comp) => comp.includes(id))) p.push(`用例 ${id} 记在簇里，但 validate 没有把它报进任何一对近重复`);
  // 每一对：有且只有一条记录；事实与声明一致
  const seen = new Set<string>();
  for (const pair of pairs) {
    const key = pairKey(pair.a, pair.b);
    const e = entries.find((x) => isRec(x) && pairKey(String(x.a), String(x.b)) === key);
    if (e == null) { p.push(`近重复对子 ${pair.a} × ${pair.b} 在台账里没有记录`); continue; }
    seen.add(key);
    const at = `对子 ${e.a} × ${e.b}`;
    if (!NEAR_DUP_CATEGORIES.includes(e.category)) p.push(`${at}：category 只认 ${NEAR_DUP_CATEGORIES.join(' / ')}`);
    if (e.kind != null && !['checks', 'environment'].includes(e.kind)) p.push(`${at}：kind 只认 checks / environment`);
    const cl = clusterById.get(e.cluster);
    if (cl == null) p.push(`${at}：cluster ${e.cluster} 不存在`);
    else if (!cl.cases.includes(e.a) || !cl.cases.includes(e.b)) p.push(`${at}：两条用例没有都记在簇 ${e.cluster} 里`);
    const ca = cases.get(e.a)?.c; const cb = cases.get(e.b)?.c;
    if (ca != null && cb != null) {
      const sameWorld = JSON.stringify(ca.task?.world ?? null) === JSON.stringify(cb.task?.world ?? null);
      const sameReference = JSON.stringify(ca.reference?.turns ?? null) === JSON.stringify(cb.reference?.turns ?? null);
      if (e.sameWorld !== sameWorld) p.push(`${at}：台账写 sameWorld=${e.sameWorld}，实际是 ${sameWorld}`);
      if (e.sameReference !== sameReference) p.push(`${at}：台账写 sameReference=${e.sameReference}，实际是 ${sameReference}`);
    }
    if (typeof e.addedValue !== 'string' || e.addedValue.trim() === '') p.push(`${at}：缺 addedValue（新增覆盖价值）`);
    if (e.category === 'variant' && pair.identical) p.push(`${at}：题面完全相同的对子不是表达变体`);
    if (e.category === 'duplicate' && !(pair.identical && e.sameWorld && e.sameReference)) p.push(`${at}：实质重复要求题面、世界、参考轨迹都相同`);
    if (e.category === 'review' && (typeof e.note !== 'string' || e.note.trim() === '')) p.push(`${at}：待查的对子要写 note（怎么处置）`);
  }
  for (const e of entries) if (isRec(e) && !seen.has(pairKey(String(e.a), String(e.b)))) p.push(`台账里的对子 ${e.a} × ${e.b} 已不在 validate 报出的近重复里——过期了`);
  for (const f of Array.isArray(ledger.followUps) ? ledger.followUps : []) if (!isRec(f) || typeof f.id !== 'string' || typeof f.title !== 'string') p.push('followUps 里每条要给 id 与 title');
  return p;
}

/** 计分权重：不在任何簇里的用例算 1；簇里按 weighting——none 各算 1、even 各算 1/n、half 各算 0.5 */
export function nearDupWeights(ledger: NearDupLedger, caseIds: string[]): Map<string, number> {
  const w = new Map<string, number>(caseIds.map((id) => [id, 1]));
  for (const cl of ledger.clusters) {
    const each = cl.weighting === 'even' ? 1 / cl.cases.length : cl.weighting === 'half' ? 0.5 : 1;
    for (const id of cl.cases) if (w.has(id)) w.set(id, each);
  }
  return w;
}
