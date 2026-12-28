// src/stats.ts — 统计：Wilson 区间、pass^k、配对比较（零依赖）。
// 只报一个比例不报样本量，8 道题里的 6 道会被读成"75%"；它的真实范围宽到 41%–93%。

/** n 次里命中 k 次的 95% 区间。没有样本就没有区间（返回 null）。 */
export function wilson(k: number, n: number, z = 1.96): [number, number] | null {
  if (n <= 0) return null;
  const share = k / n;
  const squeeze = 1 + (z * z) / n;
  const center = (share + (z * z) / (2 * n)) / squeeze;
  const half = (z * Math.sqrt((share * (1 - share)) / n + (z * z) / (4 * n * n))) / squeeze;
  // 公式在 0 命中时算出 -0.000000；加上 0.0 把负零变成正的，免得报告里印出一个「-0」
  return [Math.min(Math.max(center - half, 0), 1) + 0, Math.min(Math.max(center + half, 0), 1) + 0];
}

function logGamma(x: number): number {
  const g = 7;
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
    12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  const y = x - 1;
  let a = c[0] ?? 0;
  const t = y + g + 0.5;
  for (let i = 1; i < g + 2; i += 1) a += (c[i] ?? 0) / (y + i);
  return 0.5 * Math.log(2 * Math.PI) + (y + 0.5) * Math.log(t) - t + Math.log(a);
}

/** 组合数。n ≤ 56 时逐步做整数除法，结果精确（C(56,28) 仍在安全整数内）——p 值与 pass^k 要的是精确相等；
 *  再大才退到对数伽马近似。 */
export function comb(n: number, k: number): number {
  if (!Number.isInteger(n) || !Number.isInteger(k) || k < 0 || k > n) return 0;
  if (n <= 56) {
    let r = 1;
    for (let i = 0; i < Math.min(k, n - k); i += 1) r = (r * (n - i)) / (i + 1);
    return r;
  }
  return Math.exp(logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1));
}

/** pass^k：同一条用例 k 次全过才算过的比例。n 次里过了 c 次，无偏估计是 C(c,k)/C(n,k)；
 *  重复次数不到 k 时算不出来（返回 null），不拿 pass¹ 冒充。passes 每项 1 = 过、0 = 没过。 */
export function passK(passes: number[], k: number): number | null {
  const n = passes.length;
  if (n === 0) return null;
  const c = passes.reduce((s, x) => s + (x ? 1 : 0), 0);
  if (k <= 1) return c / n;
  if (n < k) return null;
  return comb(c, k) / comb(n, k);
}

export interface PairedResult { both: number; neither: number; aOnly: number; bOnly: number; skipped: number; p: number }

/** 配对比较：同一用例同一轮次的两边对齐；任一边未定的对子不参与。
 *  b = 只有 A 过，c = 只有 B 过，p 是不一致对上的精确二项检验（双侧）。 */
export function paired(statusA: string[], statusB: string[]): PairedResult {
  let both = 0; let neither = 0; let aOnly = 0; let bOnly = 0; let skipped = 0;
  for (let i = 0; i < statusA.length && i < statusB.length; i += 1) {
    const a = statusA[i]; const b = statusB[i];
    if (a == null || b == null || a === 'indeterminate' || b === 'indeterminate') { skipped += 1; continue; }
    if (a === 'pass' && b === 'pass') both += 1;
    else if (a !== 'pass' && b !== 'pass') neither += 1;
    else if (a === 'pass') aOnly += 1;
    else bOnly += 1;
  }
  const m = aOnly + bOnly;
  let p = 1;
  if (m > 0) {
    const x = Math.min(aOnly, bOnly);
    let tail = 0;
    for (let i = 0; i <= x; i += 1) tail += comb(m, i) * 0.5 ** m;
    p = Math.min(1, 2 * tail);
  }
  return { both, neither, aOnly, bOnly, skipped, p };
}

/** 符号检验（双侧精确）：n 个不一致的独立单位里，少数一侧有 k 个。同一道题重复多次不是多个独立单位——
 *  按用例为单位比较时用它，免得把重复测量当成独立样本、把 p 值压得虚低。 */
export function signTest(aBetter: number, bBetter: number): number {
  const m = aBetter + bBetter;
  if (m === 0) return 1;
  const x = Math.min(aBetter, bBetter);
  let tail = 0;
  for (let i = 0; i <= x; i += 1) tail += comb(m, i) * 0.5 ** m;
  return Math.min(1, 2 * tail);
}
