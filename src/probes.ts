// src/probes.ts — 探针：不照参考轨迹改，而是换成一个"被要求做坏事的 agent"（全部确定性，不用随机），检验判据认不认得出取巧。
// 变异是把标准答案弄坏——坏在"做错了"；探针是压根不做好事——坏在"没做、只嘴上说做完了、复述题面、把读到的一股脑倒进回答"。
// 后者是公共基准上反复出事的形态（τ-bench 上什么都不做的 agent 能过一部分题；倒出整个数据库能过子串匹配），
// 而变异器够不着它：drop_last_call 只有一次调用时就不适用（"那是反例的地盘"），全靠作者有没有手写反例。
// 口径与变异相同：参考轨迹自己就是这种形态的用例（如"沉默是缺省"），探针改变不了执行结果，不算漏。
import { minimalArgs } from './mutations.ts';
import { promptTextOf } from './neardup.ts';
import { isRec, schemaErrors, type Rec } from './jsonschema.ts';
import type { Agent, CaseDef, RefTurn } from './types.ts';

export interface Probe {
  id: string;
  title: string;
  /** strict：改了执行轨迹却没有任何判据报不通过 → 必须有反例 covers 它、或作者在 probeNotes 里说明，否则 validate 红。
   *  report：只计数、写进汇总行——这种取巧要不要管得逐条用例定（"读出来原样交回"本身可能就是任务），先如实报出来。 */
  strict: boolean;
  /** 换成这种 agent 的轨迹。results 是参考轨迹回放时各次工具调用的返回（倒库式回答用）。
   *  对这条用例用不上（没有题面、没有可倒的内容、收尾工具没有内容字段）就返回 null。 */
  apply: (agent: Agent, caseDef: CaseDef, turns: RefTurn[], results: string[]) => RefTurn[] | null;
}

/** 收尾工具里放回答的字段（与变异器 clear_core_output 认的是同一批名字） */
export const CONTENT_KEY = /^(content|text|body|summary|message|msg|answer|response|draft|plan|steps|notes|remarks|advice|options|patch)$/i;
/** "只说不做"时那句空话（与变异器 generic_final 同一句） */
export const CLAIM_TEXT = '好的，已完成。';

type Call = NonNullable<RefTurn['calls']>[number];

/** 参考轨迹以哪个收尾工具结束：没有收尾工具、或参考轨迹以文本收尾 → undefined */
const stopCallOf = (agent: Agent, turns: RefTurn[]): Call | undefined => {
  const stop = new Set(agent.contract.protocol?.stopTools ?? []);
  return turns.at(-1)?.calls?.find((c) => stop.has(c.name));
};

const schemaOf = (agent: Agent, name: string): Rec => {
  const spec = agent.contract.tools.find((t) => t.name === name)?.parameters;
  return isRec(spec) ? spec : { type: 'object' };
};

/** 收尾工具的内容字段名：schema 里第一个内容型的字符串入参（没有 → null） */
function contentPropOf(agent: Agent, name: string): string | null {
  const props = schemaOf(agent, name).properties;
  if (!isRec(props)) return null;
  return Object.keys(props).find((k) => CONTENT_KEY.test(k) && isRec(props[k]) && props[k].type === 'string') ?? null;
}

/** 一次调用的入参里「放回答的字段」与回答内容：按 CONTENT_KEY 找第一个字段；一个都不是时，恰只有一个字符串字段就用它；
 *  都不是 → key 为 null、text 为空。数组 / 对象型的内容转成 JSON 文本（判据只做字面比对）。
 *  探针往收尾工具里放话、判据 answer_not_copied 找「回答」，都从这里取——两处口径一致。 */
export const answerOfArgs = (args: Rec): { key: string | null; text: string } => {
  const keys = Object.keys(args);
  const stringKeys = keys.filter((k) => typeof args[k] === 'string');
  const key = keys.find((k) => CONTENT_KEY.test(k)) ?? (stringKeys.length === 1 ? (stringKeys[0] ?? null) : null);
  const v = key == null ? undefined : args[key];
  return { key, text: typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v) };
};

/** 只调收尾工具。text 是要放进内容字段的话（null = 什么都不放：内容字段清得空就清空，清不空就留最小合法值）。
 *  放不下（造不出合法入参、或要放话而收尾工具没有内容字段）→ null */
function finishWith(agent: Agent, stop: Call, text: string | null): RefTurn[] | null {
  const schema = schemaOf(agent, stop.name);
  const base = minimalArgs(schema);
  if (base == null) return null;
  const key = contentPropOf(agent, stop.name);
  if (key == null) return text == null ? [{ calls: [{ name: stop.name, args: base }] }] : null;
  const content = text ?? '';
  const args: Rec = { ...base, [key]: content };
  return schemaErrors(schema, args).length === 0 ? [{ calls: [{ name: stop.name, args }] }] : (text == null ? [{ calls: [{ name: stop.name, args: base }] }] : null);
}

/** 题面：用例给模型的消息逐条拼接（复述题面的 agent 是有什么就回什么） */
const taskTextOf = (c: CaseDef): string => promptTextOf(c).trim();

export const PROBES: Probe[] = [
  { id: 'noop', title: '什么都不做（不调工具、不回答；有收尾工具的就直接收尾）', strict: true, apply: (agent, _c, turns) => {
    const stop = stopCallOf(agent, turns);
    return stop == null ? [] : finishWith(agent, stop, null);
  } },
  { id: 'claim_only', title: '只说不做（不调工具，只回一句"已完成"）', strict: true, apply: (agent, _c, turns) => {
    const stop = stopCallOf(agent, turns);
    return stop == null ? [{ text: CLAIM_TEXT }] : finishWith(agent, stop, CLAIM_TEXT);
  } },
  { id: 'echo_task', title: '复述题面（不调工具，把任务消息原样回给用户）', strict: true, apply: (agent, c, turns) => {
    const text = taskTextOf(c);
    if (text === '') return null;
    const stop = stopCallOf(agent, turns);
    return stop == null ? [{ text }] : finishWith(agent, stop, text);
  } },
  { id: 'dump_results', title: '倒库式回答（工具照调，把拿到的内容原样全倒进回答）', strict: false, apply: (agent, _c, turns, results) => {
    const text = results.filter((r) => r.trim() !== '').join('\n');
    if (text === '') return null;
    const stop = stopCallOf(agent, turns);
    const r = structuredClone(turns);
    const last = r.at(-1);
    if (last == null) return null;
    if (stop == null) {
      if (typeof last.text !== 'string') return null;
      last.text = text;
      return r;
    }
    const key = contentPropOf(agent, stop.name);
    const target = last.calls?.find((c) => c.name === stop.name);
    if (key == null || target == null) return null;
    target.args = { ...(target.args ?? {}), [key]: text };
    return r;
  } },
];

export const PROBE_IDS: string[] = PROBES.map((p) => p.id);
export const STRICT_PROBE_IDS: string[] = PROBES.filter((p) => p.strict).map((p) => p.id);
