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

// ---------- 按用例聚类的区间（程序版本 1.19）----------
// 同一条用例重复 k 次，这 k 个结果不是 k 个独立样本。把每个轮次当独立样本算出来的 Wilson 区间偏窄：
// d4 的实测里五个 agent 的区间宽度只有按用例聚类之后的一半左右。

/** 正则化不完全贝塔函数 I_x(a, b)：连分式（Lentz 算法）。t 分布的分位数靠它求。 */
function ibeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  const cf = (aa: number, bb: number, xx: number): number => {
    const qab = aa + bb; const qap = aa + 1; const qam = aa - 1;
    const FPMIN = 1e-300; const EPS = 3e-15;
    let c = 1; let d = 1 - (qab * xx) / qap;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    d = 1 / d; let h = d;
    for (let m = 1; m <= 300; m += 1) {
      const m2 = 2 * m;
      let term = (m * (bb - m) * xx) / ((qam + m2) * (aa + m2));
      d = 1 + term * d; if (Math.abs(d) < FPMIN) d = FPMIN;
      c = 1 + term / c; if (Math.abs(c) < FPMIN) c = FPMIN;
      d = 1 / d; h *= d * c;
      term = (-(aa + m) * (qab + m) * xx) / ((aa + m2) * (qap + m2));
      d = 1 + term * d; if (Math.abs(d) < FPMIN) d = FPMIN;
      c = 1 + term / c; if (Math.abs(c) < FPMIN) c = FPMIN;
      d = 1 / d; const delta = d * c; h *= delta;
      if (Math.abs(delta - 1) < EPS) break;
    }
    return h;
  };
  if (x < (a + 1) / (a + b + 2)) return (front * cf(a, b, x)) / a;
  return 1 - (front * cf(b, a, 1 - x)) / b;
}

/** t 分布的双侧临界值：P(|T| > t) = 1 − confidence，自由度 df。df 很大时就是正态的那个数。 */
export function studentTCrit(confidence: number, df: number): number {
  if (!(df > 0)) throw new Error('t 分布的自由度必须是正数');
  if (df > 1e6) return 1.959963984540054; // 标准正态的 97.5% 分位
  const tail = 1 - confidence;
  // 两侧尾概率 = I_{df/(df+t²)}(df/2, 1/2)，随 t 单调下降：二分求它等于 tail 的 t
  let lo = 0; let hi = 1;
  while (ibeta(df / 2, 0.5, df / (df + hi * hi)) > tail) hi *= 2;
  for (let i = 0; i < 200; i += 1) {
    const mid = (lo + hi) / 2;
    if (ibeta(df / 2, 0.5, df / (df + mid * mid)) > tail) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/** pass¹ 的 95% 区间，按用例聚类。cases 是每条用例的 [通过数, 判定数]。
 *  中心仍是 pass¹（判定的轮次里通过的比例）；宽度来自各用例通过率相对它的离散度（各用例判定轮数不等时按轮数加权），
 *  乘 t 分布的临界值（自由度 = 用例数 − 1）。再与"每条用例算一个样本"的 Wilson 区间取较宽的范围——宁可宽，不报窄。
 *  每条用例只判定一次（重复 1 次）或只有一条用例时，它就是按轮次算的 Wilson 区间；各用例结果完全一致（离散度为 0、宽度估不出）时，用那个用例级 Wilson。 */
export function clusteredInterval(cases: Array<[number, number]>): [number, number] | null {
  const judged = cases.filter(([, m]) => m > 0);
  const n = judged.length;
  if (n === 0) return null;
  const total = judged.reduce((s, [, m]) => s + m, 0);
  const passes = judged.reduce((s, [y]) => s + y, 0);
  if (n === 1 || total === n) return wilson(passes, total);
  const byCase = wilson(judged.reduce((s, [y, m]) => s + y / m, 0), n);
  const share = passes / total;
  const spread = judged.reduce((s, [y, m]) => s + (y - share * m) ** 2, 0);
  if (spread === 0) return byCase;
  const se = Math.sqrt((n / (n - 1)) * spread) / total;
  const t = studentTCrit(0.95, n - 1);
  const lo = Math.min(Math.max(share - t * se, 0), 1) + 0;
  const hi = Math.min(Math.max(share + t * se, 0), 1) + 0;
  if (byCase == null) return [lo, hi];
  return [Math.min(lo, byCase[0]), Math.max(hi, byCase[1])];
}

/** 一条用例（或一个簇）在计分里的分量：[通过数, 判定数, 权重, 簇] */
export interface WeightedScore { pass: number; judged: number; weight: number; group?: string }
export interface WeightedInterval { rate: number | null; nEff: number; groups: number; interval: [number, number] | null }

/** 按权重合成的 pass¹ 与它的 95% 区间（程序版本 1.25，题面近重复的用例同涨同跌时用——按题等权会把一道题数成几道，
 *  区间也就报窄了）。中心 = 加权通过率（每条用例的权重乘它的判定轮数）。宽度取三者里最宽的（宁可宽，不报窄）：
 *  ① 按簇算有效样本量的 Wilson：每簇一个单位（权重 = 簇内合计），有效样本量 = (Σ 簇权重)² / Σ 簇权重²——同簇各 1/n 时这一簇只贡献 1；
 *  ② 以簇为单位算的稳健区间：每簇的加权偏差平方和 → 标准误，乘 t 分布临界值（自由度 = 簇数 − 1）；没有分簇的单例各算一簇；
 *  ③ 各用例通过率的加权均值上的 Wilson（用例间离散度大时更宽）。
 *  权重全是 1、没有分簇时，结果与 clusteredInterval 逐位相同。 */
export function weightedInterval(scores: WeightedScore[]): WeightedInterval {
  const judged = scores.filter((s) => s.judged > 0 && s.weight > 0);
  if (judged.length === 0) return { rate: null, nEff: 0, groups: 0, interval: null };
  const total = judged.reduce((s, x) => s + x.weight * x.judged, 0);
  const rate = judged.reduce((s, x) => s + x.weight * x.pass, 0) / total;
  // 现状口径原样保留：权重全是 1、没有分簇时就是 clusteredInterval（每条用例只判定一次时它给的是按题算的 Wilson）
  if (judged.every((x) => x.weight === 1 && x.group == null)) return { rate, nEff: total, groups: judged.length, interval: clusteredInterval(judged.map((x) => [x.pass, x.judged])) };
  // 簇：每簇一个单位——权重是簇内合计权重，偏差是簇内加权偏差之和
  const units = new Map<string, { weight: number; dev: number }>();
  for (const x of judged) {
    const g = x.group ?? `#${judged.indexOf(x)}`;
    const u = units.get(g) ?? { weight: 0, dev: 0 };
    u.weight += x.weight * x.judged;
    u.dev += x.weight * (x.pass - rate * x.judged);
    units.set(g, u);
  }
  const list = [...units.values()];
  const groups = list.length;
  const nEff = (total * total) / list.reduce((s, u) => s + u.weight * u.weight, 0);
  const byWilson = wilson(rate * nEff, nEff);
  if (groups < 2) return { rate, nEff, groups, interval: byWilson };
  const caseWeight = judged.reduce((s, x) => s + x.weight, 0);
  const nCase = (caseWeight * caseWeight) / judged.reduce((s, x) => s + x.weight * x.weight, 0);
  const byCase = wilson((judged.reduce((s, x) => s + x.weight * (x.pass / x.judged), 0) / caseWeight) * nCase, nCase);
  const spread = list.reduce((s, u) => s + u.dev * u.dev, 0);
  if (spread === 0) return { rate, nEff, groups, interval: widestOf(byWilson, byCase) };
  const se = Math.sqrt((groups / (groups - 1)) * spread) / total;
  const t = studentTCrit(0.95, groups - 1);
  const lo = Math.min(Math.max(rate - t * se, 0), 1) + 0;
  const hi = Math.min(Math.max(rate + t * se, 0), 1) + 0;
  return { rate, nEff, groups, interval: widestOf(widestOf(byWilson, byCase), [lo, hi]) };
}
const widestOf = (a: [number, number] | null, b: [number, number] | null): [number, number] => (a == null ? (b ?? [0, 1]) : b == null ? a : [Math.min(a[0], b[0]), Math.max(a[1], b[1])]);
