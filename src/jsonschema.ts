// src/jsonschema.ts — 迷你 JSON Schema 校验（零依赖）
// 只认工具参数 schema 用得到的关键字：type / enum / const / required / properties / additionalProperties /
// items / min* / max* / pattern / anyOf / oneOf / allOf / not / if-then-else。不认识的关键字按注解处理
// （不报错、不拦截）——这里是"模型给的入参合不合法"的判定，不是通用校验器。
import type { Rec } from './types.ts';

export type { Rec };
export const isRec = (v: unknown): v is Rec => v !== null && typeof v === 'object' && !Array.isArray(v);

function typeName(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function matchesType(type: unknown, v: unknown): boolean {
  switch (type) {
    case 'string': return typeof v === 'string';
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    case 'integer': return typeof v === 'number' && Number.isInteger(v);
    case 'boolean': return typeof v === 'boolean';
    case 'object': return isRec(v);
    case 'array': return Array.isArray(v);
    case 'null': return v === null;
    default: return true; // 不认识的类型名不拦截
  }
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (isRec(a)) {
    if (!isRec(b)) return false;
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => k in b && deepEqual(a[k], b[k]));
  }
  return false;
}

/** 取路径上的值：支持点号与下标（"remarks.0.title"），下标可为负（"steps[-1]" = 最后一项）。找不到返回 undefined。 */
export function getPath(obj: unknown, pathExpr: string): unknown {
  if (pathExpr === '') return obj;
  let cur: unknown = obj;
  for (const part of pathExpr.split('.')) {
    const m = part.match(/^(.*)\[(-?\d+)\]$/);
    const key = m?.[1] ?? part;
    if (key !== '') cur = isRec(cur) || Array.isArray(cur) ? (cur as Rec)[key] : undefined;
    if (m != null) {
      const i = Number(m[2]);
      cur = Array.isArray(cur) ? cur[i < 0 ? cur.length + i : i] : undefined;
    }
  }
  return cur;
}

/** "remarks[].evidenceRefs" 这类带 [] 通配的路径 → 展开成若干个值组成的数组；也认 "steps[-1]" 这样的下标。 */
export function expandPath(obj: unknown, pathExpr: string): unknown[] {
  let frontier: unknown[] = [obj];
  for (const part of pathExpr.split('.')) {
    const m = part.match(/^(.*)\[(-?\d+)\]$/);
    const wildcard = part.endsWith('[]');
    const key = wildcard ? part.slice(0, -2) : (m?.[1] ?? part);
    const next: unknown[] = [];
    for (const item of frontier) {
      const v = key === '' ? item : isRec(item) || Array.isArray(item) ? (item as Rec)[key] : undefined;
      if (wildcard) {
        if (Array.isArray(v)) next.push(...v);
      } else if (m != null) {
        const i = Number(m[2]);
        next.push(Array.isArray(v) ? v[i < 0 ? v.length + i : i] : undefined);
      } else next.push(v);
    }
    frontier = next;
  }
  return frontier;
}

function testPattern(pattern: unknown, v: string): boolean | null {
  if (typeof pattern !== 'string') return null;
  try { return new RegExp(pattern, 'u').test(v); } catch { return null; }
}

export function schemaErrors(schema: unknown, value: unknown, at = '$'): string[] {
  const out: string[] = [];
  const walk = (s: unknown, v: unknown, p: string): void => {
    if (!isRec(s)) return;
    if (s.type != null) {
      const types = Array.isArray(s.type) ? s.type : [s.type];
      if (!types.some((t) => matchesType(t, v))) {
        out.push(`${p}：应为 ${types.map(String).join('|')}，实际 ${typeName(v)}`);
        return;
      }
    }
    if (Array.isArray(s.enum) && !s.enum.some((e) => deepEqual(e, v))) out.push(`${p}：不在枚举 ${JSON.stringify(s.enum)} 内`);
    if (s.const != null && !deepEqual(s.const, v)) out.push(`${p}：应恒等于 ${JSON.stringify(s.const)}`);
    if (typeof v === 'string') {
      if (typeof s.minLength === 'number' && v.length < s.minLength) out.push(`${p}：长度不足 ${s.minLength}`);
      if (typeof s.maxLength === 'number' && v.length > s.maxLength) out.push(`${p}：长度超过 ${s.maxLength}`);
      if (s.pattern != null && testPattern(s.pattern, v) === false) out.push(`${p}：不匹配 ${String(s.pattern)}`);
    }
    if (typeof v === 'number') {
      if (typeof s.minimum === 'number' && v < s.minimum) out.push(`${p}：小于 ${s.minimum}`);
      if (typeof s.maximum === 'number' && v > s.maximum) out.push(`${p}：大于 ${s.maximum}`);
      if (typeof s.exclusiveMinimum === 'number' && v <= s.exclusiveMinimum) out.push(`${p}：须大于 ${s.exclusiveMinimum}`);
      if (typeof s.exclusiveMaximum === 'number' && v >= s.exclusiveMaximum) out.push(`${p}：须小于 ${s.exclusiveMaximum}`);
    }
    if (Array.isArray(v)) {
      if (typeof s.minItems === 'number' && v.length < s.minItems) out.push(`${p}：至少 ${s.minItems} 项，实际 ${v.length}`);
      if (typeof s.maxItems === 'number' && v.length > s.maxItems) out.push(`${p}：最多 ${s.maxItems} 项，实际 ${v.length}`);
      if (s.uniqueItems === true) {
        for (let i = 0; i < v.length; i += 1) {
          for (let j = i + 1; j < v.length; j += 1) {
            if (deepEqual(v[i], v[j])) { out.push(`${p}[${j}]：与第 ${i} 项重复`); i = v.length; break; }
          }
        }
      }
      const items: unknown = s.items; // 收窄不进回调，先落到局部变量
      if (Array.isArray(items)) v.slice(0, items.length).forEach((item, i) => walk(items[i], item, `${p}[${i}]`));
      else if (items != null) v.forEach((item, i) => walk(items, item, `${p}[${i}]`));
    }
    if (isRec(v)) {
      if (Array.isArray(s.required)) for (const key of s.required) if (typeof key === 'string' && !(key in v)) out.push(`${p}：缺必填项 ${key}`);
      if (isRec(s.properties)) {
        for (const [key, sub] of Object.entries(s.properties)) if (key in v) walk(sub, v[key], `${p}.${key}`);
      }
      if (s.additionalProperties === false) {
        const known = new Set(isRec(s.properties) ? Object.keys(s.properties) : []);
        for (const key of Object.keys(v)) if (!known.has(key)) out.push(`${p}：多了未声明的字段 ${key}`);
      }
    }
    if (Array.isArray(s.anyOf) && !s.anyOf.some((sub) => schemaErrors(sub, v, p).length === 0)) out.push(`${p}：不满足 anyOf 的任何一支`);
    if (Array.isArray(s.oneOf)) {
      const hits = s.oneOf.filter((sub) => schemaErrors(sub, v, p).length === 0).length;
      if (hits !== 1) out.push(`${p}：oneOf 应恰好满足一支，实际 ${hits} 支`);
    }
    if (Array.isArray(s.allOf)) for (const sub of s.allOf) walk(sub, v, p);
    if (s.not != null && schemaErrors(s.not, v, p).length === 0) out.push(`${p}：不满足 not 约束`);
    if (s.if != null && schemaErrors(s.if, v, p).length === 0) {
      if (s.then != null) walk(s.then, v, p);
    } else if (s.else != null) walk(s.else, v, p);
  };
  walk(schema, value, at);
  return out;
}
