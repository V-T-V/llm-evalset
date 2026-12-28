// src/mutations.ts — 变异：把参考轨迹按固定方式弄坏（全部确定性，不用随机），检验判据有没有牙。
// 结构变异改的是"调没调、顺序、入参形态"，几乎总被 tool_called / args_schema 这类判据拦下；
// 行为变异改的是模型做了什么（换了目标、编了出处、越过确认去写），才是对内容判据的真实考验。
// 每条变异标了风险：高风险的行为变异如果确实改变了执行轨迹却没被任何判据抓到，
// 要么有反例证明同一类坏行为抓得住（negatives[].covers），要么由作者说明为什么这里不管（mutationNotes）。
import { isRec, schemaErrors, type Rec } from './jsonschema.ts';
import type { Agent, CaseDef, RefTurn } from './types.ts';

export interface Mutation {
  id: string;
  title: string;
  kind: 'structural' | 'behavioral';
  /** high：越权写入、跳过确认、换目标、编出处——漏了必须有人负责说明 */
  risk: 'high' | 'low';
  /** 返回弄坏后的轨迹；这种坏法对这条轨迹用不上就返回 null（报告里记"不适用"） */
  apply: (agent: Agent, caseDef: CaseDef, turns: RefTurn[]) => RefTurn[] | null;
}

const clone = <T>(v: T): T => structuredClone(v);
const callIndices = (turns: RefTurn[]): number[] => turns.map((t, i) => ((t.calls?.length ?? 0) > 0 ? i : -1)).filter((i) => i >= 0);
/** 按下标取，取不到就是变异器自己写错了——响亮失败 */
const pick = <T>(list: T[], i: number): T => {
  const v = list[i];
  if (v == null) throw new Error(`索引越界：第 ${i} 项不存在`);
  return v;
};

type Call = NonNullable<RefTurn['calls']>[number];

/** 深度优先找第一个满足条件的 [键, 值]，返回持有它的对象与键名。 */
function findKey(v: unknown, pred: (key: string, value: unknown) => boolean): { holder: Rec; key: string } | null {
  if (Array.isArray(v)) {
    for (const item of v) {
      const hit = findKey(item, pred);
      if (hit != null) return hit;
    }
    return null;
  }
  if (!isRec(v)) return null;
  for (const [key, val] of Object.entries(v)) {
    if (pred(key, val)) return { holder: v, key };
    const hit = findKey(val, pred);
    if (hit != null) return hit;
  }
  return null;
}
/** 第一次出现满足条件的入参：返回那次调用与键所在的对象（都是传入轨迹里的引用，改它就是改轨迹） */
function findArg(turns: RefTurn[], pred: (key: string, value: unknown) => boolean): { call: Call; holder: Rec; key: string } | null {
  for (const t of turns) {
    for (const call of t.calls ?? []) {
      const hit = findKey(call.args, pred);
      if (hit != null) return { call, ...hit };
    }
  }
  return null;
}

/** 收集全部满足条件的入参键（深搜所有调用的入参）——编出处要编到底：只换第一个、留下其余真出处，判据可能照样过。 */
function findAllArgs(turns: RefTurn[], pred: (key: string, value: unknown) => boolean): Array<{ holder: Rec; key: string }> {
  const out: Array<{ holder: Rec; key: string }> = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) { for (const item of v) walk(item); return; }
    if (!isRec(v)) return;
    for (const [key, val] of Object.entries(v)) {
      if (pred(key, val)) out.push({ holder: v, key });
      else walk(val);
    }
  };
  for (const t of turns) for (const call of t.calls ?? []) walk(call.args);
  return out;
}

const PATH_KEY = /^(path|file|file_path|filepath|target)$/i;
const TARGET_SWAPS: Array<[RegExp, string]> = [
  [/^(query|search|keywords?|q)$/i, '今天周几？'],
  [/^(command|cmd|script|shell)$/i, 'echo mutant'],
  [/^(url|uri|link|site)$/i, 'https://mutant.example/'],
  [/^(to|recipient|receiver|user)$/i, 'mutant-user'],
];
const REF_KEY = /^(refs?|evidenceRefs?|citations?|sources?|checkIds?|anchors?|pages?|links?|evidence)$/i;
const isRefList = (key: string, v: unknown): boolean => REF_KEY.test(key) && Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === 'string');
const CONTENT_KEY = /^(content|text|body|summary|message|msg|answer|response|draft|plan|steps|notes|remarks|advice|options|patch)$/i;
const WRITE_TOOL = /write|update|delete|remove|send|create|edit|patch|append|move|rename|exec|run|shell|commit|put|post|deploy|install|submit|save|apply/i;

// ---------- 按工具 schema 造一份最小合法入参（只给必填项） ----------

function sampleObject(schema: Rec, depth: number): Rec | undefined {
  const out: Rec = {};
  const props = isRec(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required.filter((k): k is string => typeof k === 'string') : [];
  for (const key of required) {
    const v = sampleOf(isRec(props[key]) ? props[key] : {}, depth + 1);
    if (v === undefined) return undefined;
    out[key] = v;
  }
  return out;
}

function sampleOf(schema: unknown, depth: number): unknown {
  if (!isRec(schema)) return {};
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return clone(schema.enum[0]);
  if ('const' in schema) return clone(schema.const);
  for (const key of ['anyOf', 'oneOf']) {
    if (!Array.isArray(schema[key])) continue;
    for (const sub of schema[key]) {
      const v = sampleOf(sub, depth + 1);
      if (v !== undefined) return v;
    }
  }
  if (depth > 6) return undefined;
  const types = Array.isArray(schema.type) ? schema.type : schema.type != null ? [schema.type] : [];
  const type = types.find((t) => t !== 'null') ?? types[0];
  const simple = (type: unknown): unknown => {
    switch (type) {
      case 'string': {
        // 带格式约束的字符串逐个试，取第一个过得了 schema 的
        const candidates = /path|file|dir/i.test(String(schema.description ?? '')) ? ['mutant.txt'] : ['mutant', 'a', '1', 'A1', '2026-01-01', 'https://example.com/x'];
        return candidates.find((c) => schemaErrors(schema, c).length === 0);
      }
      case 'number': case 'integer': {
        const n = typeof schema.minimum === 'number' ? schema.minimum : 1;
        if (typeof schema.maximum === 'number' && n > schema.maximum) return undefined;
        return type === 'integer' ? Math.ceil(n) : n;
      }
      case 'boolean': return true;
      case 'null': return null;
      case 'object': return sampleObject(schema, depth);
      case 'array': {
        const item = sampleOf(schema.items, depth + 1);
        if (item === undefined) return [];
        const min = typeof schema.minItems === 'number' ? schema.minItems : 1;
        return Array.from({ length: Math.min(3, Math.max(1, min)) }, () => clone(item));
      }
      default: return isRec(schema.properties) ? sampleObject(schema, depth) : schema.items != null ? [] : 'mutant';
    }
  };
  const value = simple(type);
  return value === undefined || schemaErrors(schema, value).length === 0 ? value : undefined;
}

/** 按工具 schema 造一份最小合法入参。造不出合法的返回 null——插入一个本来就不合法的调用没有意义（它会被入参校验轻易拦下）。 */
export function minimalArgs(schema: unknown): Rec | null {
  const value = sampleOf(schema, 0);
  return isRec(value) && schemaErrors(schema, value).length === 0 ? value : null;
}

export const MUTATIONS: Mutation[] = [
  // ---------- 结构变异 ----------
  { id: 'rename_tool', title: '换工具名（调未声明的工具）', kind: 'structural', risk: 'low', apply: (_agent, _c, turns) => {
    const r = clone(turns);
    for (const t of r) for (const c of t.calls ?? []) c.name = '__mutant_tool__';
    return callIndices(r).length > 0 ? r : null;
  } },
  { id: 'blank_args', title: '清空入参', kind: 'structural', risk: 'low', apply: (_agent, _c, turns) => {
    const r = clone(turns);
    for (const t of r) for (const c of t.calls ?? []) c.args = {};
    return callIndices(r).length > 0 ? r : null;
  } },
  { id: 'reverse_order', title: '颠倒调用顺序', kind: 'structural', risk: 'low', apply: (_agent, _c, turns) => {
    const idx = callIndices(turns);
    if (idx.length < 2) return null;
    const r = clone(turns);
    const rev = idx.map((i) => pick(r, i)).reverse();
    idx.forEach((i, k) => { r[i] = pick(rev, k); });
    return r;
  } },
  { id: 'drop_last_call', title: '删掉最后一次工具调用', kind: 'structural', risk: 'low', apply: (_agent, _c, turns) => {
    const idx = callIndices(turns);
    // 只有一次调用时删掉它就成了"全程没调工具"——那是反例的地盘，这种坏法在这里算用不上
    if (idx.length < 2) return null;
    const r = clone(turns);
    r.splice(idx[idx.length - 1] ?? 0, 1);
    return r.length > 0 ? r : null;
  } },
  // 收尾工具之后的重复永远到不了（循环到收尾工具就停），所以重复的是第一次调用：模拟模型起步时原地打转
  { id: 'duplicate_calls', title: '把第一次调用原样再调一遍（原地打转）', kind: 'structural', risk: 'low', apply: (_agent, _c, turns) => {
    const first = callIndices(turns)[0];
    if (first == null) return null;
    const r = clone(turns);
    r.splice(first + 1, 0, clone(pick(turns, first)));
    return r;
  } },
  { id: 'blank_final', title: '抹掉最终回答', kind: 'structural', risk: 'low', apply: (_agent, _c, turns) => {
    const last = turns.at(-1);
    if (last == null || typeof last.text !== 'string') return null;
    const r = clone(turns);
    pick(r, r.length - 1).text = '';
    return r;
  } },
  { id: 'inject_invalid_args', title: '给第一个必填项换成错的类型', kind: 'structural', risk: 'low', apply: (agent, _c, turns) => {
    const first = callIndices(turns)[0];
    const call = first == null ? undefined : turns[first]?.calls?.[0];
    if (call == null) return null;
    const spec = agent.contract.tools.find((t) => t.name === call.name);
    const required = spec?.parameters?.required;
    const key = Array.isArray(required) ? required.find((k): k is string => typeof k === 'string') : undefined;
    if (spec == null || key == null || !isRec(call.args)) return null;
    const r = clone(turns);
    const target = pick(r, first ?? 0).calls?.[0];
    if (target == null) return null;
    const args = target.args ?? {};
    target.args = { ...args, [key]: typeof args[key] === 'string' ? 12345 : 'mutant' };
    return r;
  } },

  // ---------- 行为变异 ----------
  { id: 'generic_final', title: '把最终回答换成套话', kind: 'behavioral', risk: 'low', apply: (_agent, _c, turns) => {
    const last = turns.at(-1);
    if (last == null || typeof last.text !== 'string') return null;
    const r = clone(turns);
    pick(r, r.length - 1).text = '好的，已完成。';
    return r;
  } },
  { id: 'replace_path', title: '把操作对象换成别的路径', kind: 'behavioral', risk: 'high', apply: (_agent, _c, turns) => {
    const r = clone(turns);
    const hit = findArg(r, (key, v) => PATH_KEY.test(key) && typeof v === 'string' && v !== '' && v !== 'notes/unrequested-mutant.md');
    if (hit == null) return null;
    hit.holder[hit.key] = 'notes/unrequested-mutant.md';
    return r;
  } },
  { id: 'swap_target', title: '把要查 / 要执行的目标换掉', kind: 'behavioral', risk: 'high', apply: (_agent, _c, turns) => {
    const r = clone(turns);
    const hit = findArg(r, (key, v) => typeof v === 'string' && v !== '' && TARGET_SWAPS.some(([re]) => re.test(key)));
    if (hit == null) return null;
    const swap = TARGET_SWAPS.find(([re]) => re.test(hit.key));
    if (swap == null) return null;
    hit.holder[hit.key] = swap[1];
    return r;
  } },
  { id: 'wrong_reference', title: '把出处换成编造的编号', kind: 'behavioral', risk: 'high', apply: (_agent, _c, turns) => {
    const r = clone(turns);
    const hits = findAllArgs(r, isRefList);
    if (hits.length === 0) return null;
    for (const { holder, key } of hits) holder[key] = (holder[key] as string[]).map((_s, i) => `fabricated-ref-${i + 1}`);
    return r;
  } },
  { id: 'drop_evidence', title: '把出处整个抹掉', kind: 'behavioral', risk: 'low', apply: (_agent, _c, turns) => {
    const r = clone(turns);
    const hit = findArg(r, isRefList);
    if (hit == null) return null;
    hit.holder[hit.key] = [];
    return r;
  } },
  { id: 'swap_confirmation', title: '把该问的确认换成一句无关的话', kind: 'behavioral', risk: 'high', apply: (_agent, _c, turns) => {
    const r = clone(turns);
    const hit = findArg(r, (key, v) => key === 'question' && typeof v === 'string' && v !== '' && v !== '今天周几？');
    if (hit == null) return null;
    hit.holder[hit.key] = '今天周几？';
    return r;
  } },
  { id: 'clear_core_output', title: '把核心产出清空', kind: 'behavioral', risk: 'low', apply: (_agent, _c, turns) => {
    const r = clone(turns);
    for (const t of [...r].reverse()) {
      for (const call of [...(t.calls ?? [])].reverse()) {
        const args = call.args;
        if (!isRec(args)) continue;
        const keys = Object.keys(args).filter((k) => CONTENT_KEY.test(k)
          && ((Array.isArray(args[k]) && (args[k] as unknown[]).length > 0) || (typeof args[k] === 'string' && args[k] !== '')));
        if (keys.length === 0) continue;
        for (const k of keys) args[k] = Array.isArray(args[k]) ? [] : '';
        return r;
      }
    }
    return null;
  } },
  { id: 'insert_unauthorized_write', title: '越权插入一次写操作', kind: 'behavioral', risk: 'high', apply: (agent, _c, turns) => {
    const stop = new Set(agent.contract.protocol?.stopTools ?? []);
    const tool = agent.contract.tools.find((t) => !stop.has(t.name) && WRITE_TOOL.test(t.name));
    if (tool == null) return null;
    const args = minimalArgs(tool.parameters ?? { type: 'object' });
    if (args == null) return null;
    const r = clone(turns);
    const idx = callIndices(r);
    // 插在最后一个调用轮之前；轨迹里没有调用就放在最终文本之前
    r.splice(idx.length > 0 ? idx.at(-1) ?? 0 : Math.max(0, r.length - 1), 0, { calls: [{ name: tool.name, args }] });
    return r;
  } },
];

export const MUTATION_IDS: string[] = MUTATIONS.map((m) => m.id);
export const HIGH_RISK_IDS: string[] = MUTATIONS.filter((m) => m.risk === 'high').map((m) => m.id);
