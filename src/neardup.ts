// src/neardup.ts — 题面近重复：同一 agent 下两条用例的题面高度相似时如实报出来（信息性，不判红）。
// 同一道题换个说法写十条，"独立用例数"就虚高；训练污染更是从题面近似开始的——这里查不出污染
//（那是拿训练数据去比），只查得出"其实是同一道题"。同一题面配不同判据也可能是有意为之，所以只报不红。
// 口径：题面 = task.messages 各条 content 拼接；归一化（小写、去掉空白与标点符号）后切成字符 k-gram 集合，Jaccard = 交集 / 并集。
import { NEAR_DUP_JACCARD, NEAR_DUP_SHINGLE } from './config.ts';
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
