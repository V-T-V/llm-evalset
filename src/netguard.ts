// src/netguard.ts — 回环地址的认定 + 网络护栏（V1.8-15）
//
// 护栏开着的时候，这一轮 fetch 只许访问回环地址，别的主机在发出前就拦下（连 DNS 都不查）。两道：
//  1. provider 发请求之前先看一眼地址——在扣预算、记流水之前（没发出去的请求不该有"已发出"的流水），也不重试（拦下是确定的，重试还是拦下）
//  2. 全局 fetch 再兜一层（不走 provider 的网络访问也跑不掉）；护栏下不跟随重定向——原生 fetch 跟着 3xx 走的时候不再经过这一层，
//     回环上的任何服务一个 302 就能把默认检查引到别的主机去（独立审查 I-4）。所以护栏开着时 redirect 一律 'error'：
//     碰到重定向 fetch 自己抛错、哪也不去。要靠重定向的端点在护栏下用不了，这是有意的
// 拒绝的说明只带主机名与端口——不带路径与查询串（那里面可能有凭证）。
//
// 谁带护栏：不发模型的命令（validate / drift / selftest / preflight / audit 与读命令）一律带——"默认检查不请求公网"靠机制，
// 哪天有人在里面加了网络访问会当场报错，而不是悄悄连出去。run 默认不带（真实模型要走公网）；
// 预检 / 自测给拉起的 run 子进程设 LLMEVAL_NET_GUARD=loopback-only——回环假端点照常，真实模型打不到。

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** 回环地址的端点不需要密钥（本机假端点、预检）；护栏放行的也是这一组 */
export function isLoopback(baseUrl: string): boolean {
  try { return LOOPBACK.has(new URL(baseUrl).hostname); } catch { return false; }
}

export const NET_GUARD_ENV = 'LLMEVAL_NET_GUARD';
export const NET_GUARD_VALUE = 'loopback-only';

/** 这个命令、这个环境要不要装护栏：设了变量就装；没设的时候，除了 run 都装 */
export function guardWanted(command: string, env: Record<string, string | undefined>): boolean {
  return env[NET_GUARD_ENV] === NET_GUARD_VALUE || command !== 'run';
}

/** 这个地址护栏放不放行：只认 http / https + 回环主机；别的协议、别的主机、解析不了的都拦 */
export function allowedByGuard(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'https:') && isLoopback(url);
  } catch {
    return false;
  }
}

let active = false;

const urlOf = (input: Request | string | URL): string => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

/** 护栏开着且这个地址不放行 → 返回拒绝的说明（只带主机名与端口）；否则 null */
export function guardRefusal(url: string): string | null {
  if (!active || allowedByGuard(url)) return null;
  let host = '（解析不了的地址）';
  try { host = new URL(url).host || '（没有主机名）'; } catch { /* 留默认 */ }
  return `网络护栏（${NET_GUARD_ENV}=${NET_GUARD_VALUE}）：这一轮只许访问回环地址，发出前拦下了 ${host}`;
}

/** 全局 fetch 那一层抛的错：provider 认得它，按"配置问题"处理——不当成"连不上"去重试 */
export class NetGuardError extends Error {
  constructor(message: string) { super(message); this.name = 'NetGuardError'; }
}
export const isNetGuardError = (e: unknown): e is NetGuardError => e instanceof NetGuardError;

/** 装在全局 fetch 上的那一层护栏（没装为 null）。自测先确认"入口确实装了"，再拿全局 fetch 去探测——
 *  没装的话探测就是一个真的外网请求，所以必须先问这一句 */
let installed: typeof fetch | null = null;
export const isGuardedFetch = (fn: unknown): boolean => installed != null && fn === installed;

/** 装护栏：之后的 fetch 只许回环地址。返回还原函数（还原到装之前的状态，自测用） */
export function installNetGuard(): () => void {
  const wasActive = active;
  const wasInstalled = installed;
  const real = globalThis.fetch;
  active = true;
  installed = null;
  if (typeof real !== 'function') return (): void => { active = wasActive; installed = wasInstalled; };
  const guarded: typeof fetch = (input, init) => {
    const refusal = guardRefusal(urlOf(input));
    if (refusal != null) throw new NetGuardError(refusal);
    // 不跟随重定向：跟着 3xx 走的第二跳不再经过这一层，护栏就等于没有（见文件头）
    return real(input, init == null ? { redirect: 'error' } : { ...init, redirect: 'error' });
  };
  globalThis.fetch = guarded;
  installed = guarded;
  return (): void => { active = wasActive; installed = wasInstalled; globalThis.fetch = real; };
}
