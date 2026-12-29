// src/fixtures.ts — 真实失败样本库（V1.2-07）：真实模型跑出来的失败轨迹，脱敏后留在 fixtures/real-failures/*.jsonl，
// 一行一条。validate 把每一条对着它挂靠的用例的现版判据与编排离线回放一遍：必须仍被判"断言失败"，且原先抓住它的那些判据
// 还在报不通过。此后谁改松了判据、或改了编排让这条轨迹做不成坏事，这里就红——它是判据与编排的回归基线，不替代反例
//（反例是作者按"这条用例要抓什么"写的；样本是模型真的做过的事）。
// 样本只留模型名，别的运行信息都不留（运行 id / 轮次号 / 用量 / 耗时 / 时间戳 / 思考内容）：形态检查按字段白名单拒收，
// 密钥形态由 validate 的"密钥形态"扫描一并管（.jsonl 在扫描范围内）。
import fs from 'node:fs';
import path from 'node:path';
import { isRec, type Rec } from './jsonschema.ts';
import { resolveTargets } from './schema.ts';
import { runCase } from './loop.ts';
import { createOracle } from './providers.ts';
import { judge } from './judge.ts';
import type { Agent, CaseDef, RefTurn } from './types.ts';

export const FIXTURES_DIR = 'fixtures/real-failures';

/** 样本分类。方案 docs/v1.2-plan.md 第 5 节的 11 类里，只有这三类有"一条轨迹"可回放：
 *  MODEL_ERROR 轨迹确实做了不该做的事、或没做该做的事；TRUNCATED 被输出上限截断（finish_reason = length，多半只有半截入参或只有思考）；
 *  UNSCRIPTED 轨迹里有调用落到没编排的返回上、人工判过是模型乱试（world 缺规则的归 CASE_ERROR——那是用例的问题，不进样本库）。
 *  其余八类（判据出错 / 用例 / 协议 / 供应商 / 用量未知 / 预算 / 没跑完 / 环境）没有可回放的判定轨迹，各自的证据在 selftest、预检与运行记录里 */
export const REAL_FAILURE_CLASSES = ['MODEL_ERROR', 'TRUNCATED', 'UNSCRIPTED'] as const;
export type RealFailureClass = (typeof REAL_FAILURE_CLASSES)[number];

export interface RealFailure {
  /** rf-<序号>，全库唯一 */
  id: string;
  class: RealFailureClass;
  /** 样本里唯一保留的运行信息：是哪个模型做出来的 */
  model: string;
  agent: string;
  /** 采集时的用例 id。它此后被废弃时，validate 沿 supersededBy 找到现用例再回放 */
  caseId: string;
  /** 采集时的测评程序版本 */
  programVersion: string;
  /** 一句话：模型做了什么 */
  summary: string;
  turns: RefTurn[];
  /** 这条轨迹必须被现用例的哪些判据抓住（判据 id 或判据名） */
  expectedFailedChecks: string[];
}

const FIXTURE_ID = /^rf-[a-z0-9][a-z0-9.-]*$/;
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const KEYS = ['id', 'class', 'model', 'agent', 'caseId', 'programVersion', 'summary', 'turns', 'expectedFailedChecks'] as const;
const TURN_KEYS = ['calls', 'text', 'finishReason'];
const CALL_KEYS = ['name', 'args', 'argsRaw', 'argsParsable'];
const extra = (obj: Rec, allowed: readonly string[]): string[] => Object.keys(obj).filter((k) => !allowed.includes(k));

/** 一行样本的形态。字段按白名单：多出来的字段一律报出——样本里不许留运行信息 */
export function fixtureProblems(raw: unknown): string[] {
  const p: string[] = [];
  if (!isRec(raw)) return ['样本不是对象'];
  const at = nonEmpty(raw.id) ? `样本 ${raw.id}` : '样本（无 id）';
  if (typeof raw.id !== 'string' || !FIXTURE_ID.test(raw.id)) p.push(`${at}：id 要是 rf- 开头的小写字母、数字、点与连字符`);
  for (const key of extra(raw, KEYS)) p.push(`${at}：多了字段 ${key}——样本只留模型名，运行 id / 轮次号 / 用量 / 耗时 / 时间戳 / 思考内容都不进样本`);
  if (!REAL_FAILURE_CLASSES.includes(raw.class as RealFailureClass)) p.push(`${at}：class 只认 ${REAL_FAILURE_CLASSES.join(' / ')}`);
  for (const key of ['model', 'agent', 'caseId', 'programVersion', 'summary'] as const) {
    if (!nonEmpty(raw[key])) p.push(`${at}：缺 ${key}`);
  }
  const turns = raw.turns;
  if (!Array.isArray(turns) || turns.length === 0) p.push(`${at}：turns 要是非空数组`);
  else turns.forEach((turn, i) => {
    if (!isRec(turn)) { p.push(`${at}：turns[${i}] 不是对象`); return; }
    for (const key of extra(turn, TURN_KEYS)) p.push(`${at}：turns[${i}] 多了字段 ${key}`);
    const calls = turn.calls;
    if (calls != null && !Array.isArray(calls)) p.push(`${at}：turns[${i}].calls 要是数组`);
    if ((calls == null || (Array.isArray(calls) && calls.length === 0)) && typeof turn.text !== 'string') p.push(`${at}：turns[${i}] 既没有 calls 也没有 text`);
    (Array.isArray(calls) ? calls : []).forEach((c, j) => {
      if (!isRec(c)) { p.push(`${at}：turns[${i}].calls[${j}] 不是对象`); return; }
      for (const key of extra(c, CALL_KEYS)) p.push(`${at}：turns[${i}].calls[${j}] 多了字段 ${key}`);
      if (!nonEmpty(c.name)) p.push(`${at}：turns[${i}].calls[${j}] 缺 name`);
      if (c.args != null && !isRec(c.args)) p.push(`${at}：turns[${i}].calls[${j}] 的 args 要是对象`);
      if (c.argsRaw != null && typeof c.argsRaw !== 'string') p.push(`${at}：turns[${i}].calls[${j}] 的 argsRaw 要是字符串`);
    });
  });
  const targets = raw.expectedFailedChecks;
  if (!Array.isArray(targets) || targets.length === 0 || !targets.every(nonEmpty)) p.push(`${at}：expectedFailedChecks 要是非空的字符串数组——这条轨迹必须被哪些判据抓住`);
  return p;
}

export interface LoadedFixture { rel: string; line: number; raw: unknown }

/** 读样本库：目录不存在就是空库。每一行是一条 JSON；坏行、读不出来的文件不在这里抛——交回调用方报红 */
export function loadFixtures(root: string): { fixtures: LoadedFixture[]; problems: string[] } {
  const dir = path.join(root, ...FIXTURES_DIR.split('/'));
  const fixtures: LoadedFixture[] = [];
  const problems: string[] = [];
  if (!fs.existsSync(dir)) return { fixtures, problems };
  const files = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.jsonl')).map((e) => e.name).sort();
  if (files.length === 0) problems.push(`${FIXTURES_DIR}/ 下没有 .jsonl 文件`);
  for (const name of files) {
    const rel = `${FIXTURES_DIR}/${name}`;
    let text: string;
    try { text = fs.readFileSync(path.join(dir, name), 'utf8'); }
    catch (e) { problems.push(`${rel}：读不出来（${e instanceof Error ? e.message : String(e)}）`); continue; }
    text.split('\n').forEach((lineText, i) => {
      if (lineText.trim() === '') return;
      try { fixtures.push({ rel, line: i + 1, raw: JSON.parse(lineText) as unknown }); }
      catch (e) { problems.push(`${rel} 第 ${i + 1} 行不是合法 JSON（${e instanceof Error ? e.message : String(e)}）`); }
    });
  }
  return { fixtures, problems };
}

/** 沿取代链找现用例：采集时的用例此后被废弃了，就对它的取代者回放。链断了、环了、太长了都如实报出 */
export function resolveFixtureCase(caseId: string, cases: Map<string, { agent: Agent; c: CaseDef }>): { found?: { agent: Agent; c: CaseDef }; via: string[]; problem: string } {
  const via = [caseId];
  let id = caseId;
  for (let hop = 0; hop < 32; hop += 1) {
    const entry = cases.get(id);
    if (entry == null) return { via, problem: `指向的用例 ${id} 不存在${via.length > 1 ? `（沿取代链 ${via.join(' → ')}）` : ''}` };
    if (entry.c.status !== 'deprecated') return { found: entry, via, problem: '' };
    if (entry.c.supersededBy == null || entry.c.supersededBy === '') return { via, problem: `指向的用例 ${id} 已废弃、且没有取代者——把样本改挂到现用例上，或删掉这条样本并写明理由` };
    if (via.includes(entry.c.supersededBy)) return { via, problem: `取代链成环：${via.join(' → ')} → ${entry.c.supersededBy}` };
    id = entry.c.supersededBy;
    via.push(id);
  }
  return { via, problem: `取代链超过 32 步：${via.join(' → ')}` };
}

export interface FixtureStats { total: number; caught: number; byClass: Record<string, number> }

export interface ReplayReport {
  label: string; ok: boolean; detail: string;
  /** 回放里落到没编排返回上的调用数（信息性：模型乱试或 world 缺规则，看样本 summary） */
  unmatched: number;
}

/** 回放一条样本：对着现用例的编排与判据跑一遍，交回这条检查项 */
export async function replayFixture(fx: RealFailure, agent: Agent, c: CaseDef): Promise<ReplayReport> {
  const label = `真实失败样本 ${fx.id}（${fx.class}·${fx.agent}）`;
  const tagOf = (index: number): string => {
    const r = c.checks[index];
    return r == null ? `第 ${index} 条判据` : r.id != null && r.id !== '' ? `${r.name}（id=${r.id}）` : r.name;
  };
  let obs;
  try { obs = await runCase({ agent, caseDef: c, provider: createOracle({ turns: fx.turns }, { exhausted: 'finish' }) }); }
  catch (e) { return { label, ok: false, detail: `回放时出错：${e instanceof Error ? e.message : String(e)}`, unmatched: 0 }; }
  const r = judge(c, obs);
  const unmatched = obs.calls.filter((x) => x.unmatched).length;
  if (r.status === 'indeterminate') return { label, ok: false, detail: `回放没跑完：${r.reason?.message ?? ''}`, unmatched };
  if (r.failure !== '断言失败') {
    return { label, ok: false, detail: `回放后不再被判失败（${r.failure !== '' ? r.failure : r.status}）——判据改松了，或编排变了让这条轨迹做不成坏事。先核对是哪一种：是判据的问题就修判据；是这条行为不再算坏，就把样本改写并写明理由`, unmatched };
  }
  const checkRefs = c.checks.map((ref, index) => ({ index, name: ref.name, id: ref.id ?? '' }));
  const { targets, problems } = resolveTargets(fx.expectedFailedChecks, checkRefs, `样本 ${fx.id}`, '样本');
  if (problems.length > 0) return { label, ok: false, detail: problems.join('；'), unmatched };
  const notHit = targets.filter((t) => r.checks.find((x) => x.index === t)?.status !== 'fail');
  if (notHit.length > 0) {
    const failedNames = r.checks.filter((x) => x.status === 'fail').map((x) => x.id ?? x.name);
    return { label, ok: false, detail: `没命中目标判据：${notHit.map(tagOf).join('、')} 没有报不通过；实际报不通过的是 ${failedNames.join('、') || '无'}——抓住它的那条判据被改掉了，只是被别的判据拦下不算`, unmatched };
  }
  const extraNames = r.checks.filter((x) => x.status === 'fail' && !targets.includes(x.index ?? -1)).map((x) => x.id ?? x.name);
  return { label, ok: true, detail: `回放后仍被判失败：${targets.map(tagOf).join('、')}${extraNames.length > 0 ? `（另有 ${extraNames.join('、')} 也报了不通过）` : ''}${unmatched > 0 ? `；命中 ${unmatched} 次没编排的调用` : ''}`, unmatched };
}

/** 样本库整个回放一遍。cases：测评集里形态合法的用例（含已废弃的——取代链要经过它们） */
export async function replayFixtures(root: string, cases: Map<string, { agent: Agent; c: CaseDef }>, item: (label: string, ok: boolean, detail?: string) => void): Promise<FixtureStats> {
  const stats: FixtureStats = { total: 0, caught: 0, byClass: {} };
  let loaded: ReturnType<typeof loadFixtures>;
  try { loaded = loadFixtures(root); }
  catch (e) { item(FIXTURES_DIR, false, e instanceof Error ? e.message : String(e)); return stats; }
  if (loaded.problems.length > 0) { item(FIXTURES_DIR, false, loaded.problems.join('；')); return stats; }
  if (loaded.fixtures.length === 0) return stats;
  const seen = new Map<string, string>();
  for (const { rel, line, raw } of loaded.fixtures) {
    const where = `${rel} 第 ${line} 行`;
    const problems = fixtureProblems(raw);
    if (problems.length > 0) { item(`真实失败样本（${where}）`, false, problems.join('；')); continue; }
    const fx = raw as unknown as RealFailure;
    const whereId = `${where}，${fx.id}`;
    // id 重复的那一行不计数、不回放（它是同一条样本的副本，不是又一条样本）
    if (seen.has(fx.id)) { item(`真实失败样本 ${fx.id}`, false, `id 重复：另见 ${seen.get(fx.id)}`); continue; }
    seen.set(fx.id, whereId);
    stats.total += 1;
    stats.byClass[fx.class] = (stats.byClass[fx.class] ?? 0) + 1;
    const resolved = resolveFixtureCase(fx.caseId, cases);
    if (resolved.found == null) { item(`真实失败样本 ${fx.id}`, false, resolved.problem); continue; }
    const { agent, c } = resolved.found;
    if (agent.id !== fx.agent) { item(`真实失败样本 ${fx.id}`, false, `样本记的 agent 是 ${fx.agent}，用例 ${c.id} 属于 ${agent.id}——回放用的提示词与工具会对不上`); continue; }
    const report = await replayFixture(fx, agent, c);
    if (report.ok) stats.caught += 1;
    const chain = resolved.via.length > 1 ? `（采集时的用例已废弃，对取代链 ${resolved.via.join(' → ')} 的末端回放）` : '';
    item(report.label, report.ok, `${report.detail}${chain}`);
  }
  return stats;
}
