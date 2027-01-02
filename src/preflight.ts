// src/preflight.ts — 付费前预检（零成本）：在本机回环起一个假的 OpenAI 兼容端点，让真实 HTTP 链路整条跑一遍——
// providers.ts → 真的 socket → 响应解析 → 重试与退避 → 预算闸 → 落盘 → matrix / show / diff / export。
// 只连 127.0.0.1，不发外网请求，不用真实密钥（占位串只经子进程的环境变量传入），结果写到临时数据根、跑完即删。
// 判例（2026-12-26 深度检查）：这条链路此前只用桩函数（fetchImpl）测过，从没真的发过一个 HTTP 请求；
// 回环实跑一次就暴露了 4 个缺口（非 2xx 丢掉错误说明、只设费用上限时写"未设预算"、金额四舍五入、截断在矩阵里看不出）。
// 每一批付费试测前跑一次：pnpm preflight。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_TIMEOUT_MS } from './providers.ts';
import { OBSERVATION_HEADER } from './loop.ts';
import { ledgerProblems, readLedger } from './ledger.ts';
import { lockStatus } from './run.ts';
import { NET_GUARD_ENV, NET_GUARD_VALUE } from './netguard.ts';
import type { Agent, CaseDef, RefTurn, RunRecord, SamplingInfo, ServedInfo } from './types.ts';

/** 占位凭证的变量名：只经子进程环境传入，不是真实密钥（值见 TOKEN，谁都能看） */
export const PREFLIGHT_ENV = 'LLM_EVAL_PREFLIGHT_DUMMY';
const TOKEN = 'preflight-dummy-token-not-a-real-credential-0000';
const MODEL = 'fake-model-x';
/** 接口自报的指纹（程序版本 1.19）：每个 2xx 的 chat completion 都带；四个 served-* 场景换成别的形态（见 send） */
const FINGERPRINT = 'fp_fake_0001';
const SERVED_SWITCHED = { model: 'fake-model-x-2026-12-30', system_fingerprint: 'fp_fake_0002' };
const ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'llm-evalset.ts');
const sanitize = (name: string): string => name.replace(/[^a-zA-Z0-9_-]/g, '_');

export interface PreflightReport { total: number; pass: number; fail: number; lines: string[]; failures: string[] }

interface CaseEntry { agent: string; a: Agent; c: CaseDef }
type Msg = Record<string, unknown>;
interface ReqLog {
  caseId: string; step: number; scenario: string; url: string; method: string; contentType: string | null;
  /** 服务端收到这个请求的时刻（验证 Retry-After 的等待） */
  at: number;
  authPresent: boolean; authOk: boolean; model: string | null; toolChoice: string | null; toolNames: string[] | null; maxTokens: number | null;
  /** 请求体里 model / messages / tools / tool_choice / max_tokens 之外的全部字段（键与值）——对照 agent 档案的 protocol.requestExtras */
  extras: Record<string, unknown>;
  /** 其中档案没有声明的字段（真的多余） */
  extraKeys: string[]; msgCount: number; roles: string; lastRole: string | null; lastReasoning: string | null;
  /** 历史里 assistant 消息带出的 tool_calls 的工具名（按请求里的先后）——看发出去的是不是下划线名 */
  assistantTools: string[];
  assistantIds: string[]; toolIds: string[]; toolResults: string[]; argTypes: string[]; msgKeys: string[];
  /** 任务消息末尾的「【执行观察】」各行（未声明工具再问一遍并回馈错误原因的协议）；带它的消息的下标与角色，没有就 null */
  observations: string[]; observedAt: number | null; observedRole: string | null;
}
interface FakeServer {
  port: number; log: ReqLog[]; plan: Map<string, string>; override: string;
  /** 整场预检假端点收到的请求总数（reset 不清零）——与各运行目录流水账的 sent 行合计对照（V1.8-15） */
  totalHits: number;
  /** gate 场景扣着没发的响应有几个（请求已经收到、客户端在等） */
  heldCount: () => number;
  /** 把 gate 场景扣着的响应一次放行 */
  releaseGate: () => void;
  reset: () => void; close: () => Promise<void>;
}

function loadCases(root: string): CaseEntry[] {
  const out: CaseEntry[] = [];
  const setsDir = path.join(root, 'sets');
  for (const agent of fs.readdirSync(setsDir).sort()) {
    const a = JSON.parse(fs.readFileSync(path.join(root, 'agents', `${agent}.json`), 'utf8')) as Agent;
    const dir = path.join(setsDir, agent);
    for (const f of fs.readdirSync(dir).sort()) {
      for (const c of JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as CaseDef[]) {
        if (c.status != null && c.status !== 'active') continue;
        out.push({ agent, a, c });
      }
    }
  }
  return out;
}

/** 按参考轨迹第 step 步（从 0 起）生成响应；用量风格可选 openai / deepseek（缓存字段命名不同） */
function replay(entry: CaseEntry, step: number, usageStyle: 'openai' | 'deepseek', extra: { reasoning?: string } = {}): Record<string, unknown> {
  const turn: RefTurn = entry.c.reference.turns[step] ?? { text: '（假端点：参考轨迹用完）' };
  const style = entry.a.contract.protocol?.toolNameStyle ?? 'sanitize';
  const calls = turn.calls ?? [];
  const base = { prompt_tokens: 1000 + step * 100, completion_tokens: 20 + step * 7, total_tokens: 1020 + step * 107 };
  const usage = usageStyle === 'deepseek' ? { ...base, prompt_cache_hit_tokens: 600, prompt_cache_miss_tokens: 400 + step * 100 } : { ...base, prompt_tokens_details: { cached_tokens: 600 } };
  const message = {
    role: 'assistant', content: turn.text ?? '',
    ...(calls.length > 0 ? { tool_calls: calls.map((call, j) => ({ id: `call_${step + 1}_${j + 1}`, type: 'function', function: { name: style === 'asis' ? call.name : sanitize(call.name), arguments: JSON.stringify(call.args ?? {}) } })) } : {}),
    ...(extra.reasoning != null ? { reasoning_content: extra.reasoning } : {}),
  };
  return { id: 'chatcmpl-fake', object: 'chat.completion', created: 1, model: MODEL, choices: [{ index: 0, message, finish_reason: calls.length > 0 ? 'tool_calls' : 'stop' }], usage };
}
const oneToolCall = (name: string, argsRaw: string): Record<string, unknown> => ({ id: 'chatcmpl-fake', object: 'chat.completion', created: 1, model: MODEL,
  choices: [{ index: 0, message: { role: 'assistant', content: '', tool_calls: [{ id: 'call_x_1', type: 'function', function: { name, arguments: argsRaw } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 900, completion_tokens: 12, total_tokens: 912 } });

async function startFakeServer(root: string): Promise<FakeServer> {
  const cases = loadCases(root);
  const hits = new Map<string, number>();
  const log: ReqLog[] = [];
  const plan = new Map<string, string>();
  const ctl = { override: '', totalHits: 0 };
  const held: Array<() => void> = [];
  const taskMsgs = (c: CaseDef): Msg[] => (c.task?.messages ?? []) as unknown as Msg[];
  // 认用例：请求里按角色与内容带着该用例的全部任务消息；对不上而计划里只有一个用例时就当是它（任务消息由变量渲染出来的用例）。
  // 任务消息末尾可能带着执行观察（未声明工具再问一遍并回馈错误原因：照旗舰附在任务消息末尾）——原任务消息在前、后缀是执行观察，也算认出
  const isTaskMsg = (x: Msg, m: Msg): boolean => x.role === m.role && (x.content === m.content || String(x.content ?? '').startsWith(`${String(m.content ?? '')}\n\n${OBSERVATION_HEADER}\n`));
  // 同一句题面挂着好几条有效用例时（题面近重复的簇：比如「把术语表里的向量库改成向量存储」有三套 world），认计划里点名的那一条——
  // 不然谁在集合文件里排得靠前算谁；程序版本 1.26 有一条用例换新 id、新块追加在文件末尾，预检就把它的请求认到了同题面的另一条上
  const match = (messages: Msg[]): CaseEntry | undefined => {
    const found = cases.filter(({ c }) => taskMsgs(c).length > 0 && taskMsgs(c).every((m) => messages.some((x) => isTaskMsg(x, m))));
    return found.find(({ c }) => plan.has(c.id)) ?? found[0] ?? (plan.size === 1 ? cases.find(({ c }) => c.id === [...plan.keys()][0]) : undefined);
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (d: Buffer) => chunks.push(d));
    req.on('error', () => {});
    req.on('end', () => {
      ctl.totalHits += 1;
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: Msg | null = null;
      try { body = JSON.parse(raw) as Msg; } catch { body = null; }
      const rawMessages: unknown = body?.messages;
      const messages = Array.isArray(rawMessages) ? (rawMessages as Msg[]) : [];
      const rawTools: unknown = body?.tools;
      const entry = body == null ? undefined : match(messages);
      const c = entry?.c;
      const key = c?.id ?? '(unknown)';
      const n = (hits.get(key) ?? 0) + 1;
      hits.set(key, n);
      const scenario = ctl.override || plan.get(key) || 'replay';
      const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
      const toolMsgs = messages.filter((m) => m.role === 'tool');
      type WireCall = { id?: string; function?: { name?: unknown; arguments?: unknown } };
      const callsOf = (m: Msg | undefined): WireCall[] => { const arr: unknown = m?.tool_calls; return Array.isArray(arr) ? (arr as WireCall[]) : []; };
      const extras: Record<string, unknown> = {};
      if (body != null) for (const [k, v] of Object.entries(body)) if (!['model', 'messages', 'tools', 'tool_choice', 'max_tokens'].includes(k)) extras[k] = v;
      const declared = entry?.a.contract.protocol?.requestExtras ?? {};
      const record: ReqLog = {
        caseId: key, step: n, scenario, url: req.url ?? '', method: req.method ?? '', contentType: (req.headers['content-type'] ?? null) as string | null,
        at: Date.now(),
        authPresent: typeof req.headers.authorization === 'string', authOk: req.headers.authorization === `Bearer ${TOKEN}`,
        model: (body?.model as string | null) ?? null, toolChoice: (body?.tool_choice as string | null) ?? null,
        toolNames: Array.isArray(rawTools) ? (rawTools as Array<{ function?: { name?: string } }>).map((t) => t.function?.name ?? '') : null,
        maxTokens: (body?.max_tokens as number | null) ?? null,
        extras,
        extraKeys: Object.keys(extras).filter((k) => !(k in declared)),
        msgCount: messages.length, roles: messages.map((m) => String(m.role)[0]).join(''), lastRole: messages.at(-1)?.role as string | null ?? null,
        lastReasoning: (lastAssistant?.reasoning_content as string | null) ?? null,
        assistantTools: messages.flatMap((m) => callsOf(m).map((t) => String(t.function?.name ?? ''))),
        assistantIds: [...messages].reverse().flatMap((m) => callsOf(m).map((t) => t.id ?? '')),
        toolIds: toolMsgs.map((m) => String(m.tool_call_id)), toolResults: toolMsgs.map((m) => String(m.content).slice(0, 80)),
        argTypes: messages.flatMap((m) => callsOf(m).map((t) => typeof t.function?.arguments)), msgKeys: [...new Set(messages.flatMap((m) => Object.keys(m)))].sort(),
        ...(() => {
          const marker = `\n\n${OBSERVATION_HEADER}\n`;
          const at = messages.findIndex((m) => String(m.content ?? '').includes(marker));
          return { observations: at < 0 ? [] : String(messages[at]?.content ?? '').split(marker)[1]?.split('\n') ?? [], observedAt: at < 0 ? null : at, observedRole: at < 0 ? null : String(messages[at]?.role ?? '') };
        })(),
      };
      log.push(record);
      // 接口自报的 model / system_fingerprint（程序版本 1.19）：只要是 chat completion 的响应体就盖上，照真实接口的样子。
      // served-switch：第 2 个响应起换成另一个模型名与指纹（供应商中途换模型）；served-fp-v2：整场另一个指纹（两次运行之间换了小版本）；
      // served-mute：什么都不报（有的网关不透传这两个字段）——程序得如实记"没报"，不编造
      const served = scenario === 'served-mute' ? null : scenario === 'served-switch' && n >= 2 ? SERVED_SWITCHED : scenario === 'served-fp-v2' ? { model: MODEL, system_fingerprint: 'fp_fake_0009' } : { model: MODEL, system_fingerprint: FINGERPRINT };
      const stamp = (payload: unknown): unknown => {
        if (payload == null || typeof payload !== 'object' || !Array.isArray((payload as { choices?: unknown }).choices)) return payload;
        const rest: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
        delete rest.model; delete rest.system_fingerprint;
        return served == null ? rest : { ...rest, ...served };
      };
      const send = (status: number, payload: unknown, headers: Record<string, string> = {}): void => {
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        res.end(typeof payload === 'string' ? payload : JSON.stringify(stamp(payload)));
      };
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') return send(404, { error: { message: 'not found' } });
      if (scenario === 'always-500') return send(500, { error: { message: 'upstream exploded' } });
      if (scenario === '400-body') return send(400, { error: { message: `Model not found: ${String(body?.model)}`, type: 'invalid_request_error', code: 'model_not_found' } });
      if (scenario === '401-echo-key') return send(401, { error: { message: 'Incorrect API key provided: ' + TOKEN, type: 'invalid_authentication_error', code: 'invalid_api_key' } });
      if (scenario === 'html-502') return send(502, '<html><body><h1>502 Bad Gateway</h1><p>upstream connect error</p></body></html>', { 'Content-Type': 'text/html' });
      if (scenario === 'bad-json') return send(200, '<html>gateway says oops</html>', { 'Content-Type': 'text/html' });
      if (scenario === 'drop-connection') { req.socket.destroy(); return; }
      if (scenario === 'hang') return; // 不应答：等客户端按 --timeout 中断（真的 socket 上走一遍超时路径）
      if (scenario === 'flaky-429' && n === 1) return send(429, { error: { message: 'rate limited (fake)', type: 'rate_limit_exceeded' } }, { 'Retry-After': '1' });
      // 第 1 次 503、之后照参考轨迹回放：验证重试在流水账里是两次尝试、各有结果（V1.8-15）
      if (scenario === 'flaky-503' && n === 1) return send(503, { error: { message: 'upstream busy (fake)', type: 'server_error' } });
      if (scenario === 'length-empty') return send(200, { id: 'chatcmpl-fake', object: 'chat.completion', created: 1, model: MODEL,
        choices: [{ index: 0, message: { role: 'assistant', content: '', reasoning_content: '（假端点：想得太久，没写正文）' }, finish_reason: 'length' }], usage: { prompt_tokens: 800, completion_tokens: 4096, total_tokens: 4896 } });
      if (entry == null) return send(500, { error: { message: 'fake server: 用例没对上' } });
      if (scenario === 'bad-args' && n === 1) { const first = entry.c.reference.turns[0]?.calls?.[0]; return send(200, oneToolCall(sanitize(first?.name ?? 'read_file'), '{"path": "notes/x.md"')); }
      if (scenario === 'unknown-feedback' && n === 1) return send(200, oneToolCall('delete_everything', '{}'));
      if (scenario === 'unknown-retry' && n === 1) return send(200, oneToolCall('workspace_glob', '{"pattern":"**/*.md"}'));
      // 写后读回（V1.9）：假模型先写再读，看第 3 个请求的历史里读回的是不是写入后的内容（编排里读回的是旧内容）
      if (scenario === 'write-then-read') {
        if (n === 1) return send(200, oneToolCall('write_file', '{"path":"config/settings.md","content":"theme: dark"}'));
        if (n === 2) return send(200, oneToolCall('read_file', '{"path":"config/settings.md"}'));
        return send(200, { id: 'chatcmpl-fake', object: 'chat.completion', created: 1, model: MODEL, choices: [{ index: 0, message: { role: 'assistant', content: '写好了' }, finish_reason: 'stop' }], usage: { prompt_tokens: 900, completion_tokens: 5, total_tokens: 905 } });
      }
      // patch-then-read：整份读 → 补丁（旗舰算法打得上）→ 查找新值；patch-unapplied：补丁行号错（旗舰算法拒绝）→ 再读；
      // patch-no-original：只按字面查过一行就下补丁（没有整份原文，算不出打上去的内容——编排的返回照发）→ 再读（程序版本 1.16 补回）
      if (scenario === 'patch-then-read' || scenario === 'patch-unapplied' || scenario === 'patch-no-original') {
        if (n === 1) return send(200, oneToolCall('workspace_read', scenario === 'patch-no-original' ? '{"path":"notes/glossary-v2.md","findText":"向量库"}' : '{"path":"notes/glossary-v2.md"}'));
        if (n === 2) return send(200, oneToolCall('workspace_apply_patch', scenario === 'patch-unapplied'
          ? '{"path":"notes/glossary-v2.md","patch":"@@ -9,1 +9,1 @@\\n-- 向量库：存储向量的数据库\\n+- 向量存储：存储向量的数据库\\n"}'
          : '{"path":"notes/glossary-v2.md","patch":"@@ -3,1 +3,1 @@\\n-- 向量库：存储向量的数据库\\n+- 向量存储：存储向量的数据库\\n"}'));
        if (n === 3) return send(200, oneToolCall('workspace_read', scenario === 'patch-then-read' ? '{"path":"notes/glossary-v2.md","findText":"向量存储"}' : '{"path":"notes/glossary-v2.md"}'));
        return send(200, oneToolCall('propose_completion', '{"summary":"已把 notes/glossary-v2.md 里的术语改成「向量存储」"}'));
      }
      // 这些场景第 1 个请求被"事故"占掉，参考轨迹从第 2 个请求起重放
      if (scenario === 'bad-args' || scenario === 'unknown-feedback' || scenario === 'unknown-retry' || scenario === 'flaky-429') {
        if (n < 2) return send(500, { error: { message: 'fake server: 不该到这里' } });
        return send(200, replay(entry, n - 2, 'openai'));
      }
      // 已回放过几轮：并发下同一用例多路对话各自计数，看对话历史比按用例数请求可靠
      const played = messages.filter((m) => m.role === 'assistant').length;
      // replay-reasoning：只有第 1 个响应带 reasoning_content；replay-reasoning-all：每个响应都带（多轮 agent 逐轮回传的核对）
      const reasoning = scenario === 'replay-reasoning-all' || (n === 1 && scenario === 'replay-reasoning') ? { reasoning: '思考：先把文件读出来' } : {};
      // 200 但没带 usage：拿不到用量的尝试——预算闸按未知入账，报告不拿 0 冒充（V1.8-15）
      if (scenario === 'no-usage') { const wire = replay(entry, played, 'openai', reasoning); delete wire.usage; return send(200, wire); }
      // gate（V1.9-04 的双进程场景）：响应算好但扣着不发，等预检放行——把 CLI 子进程按在"请求在途、锁在手"上
      if (scenario === 'gate') {
        const wire = replay(entry, played, 'openai', reasoning);
        held.push(() => { try { send(200, wire); } catch { /* 客户端已经被杀：应答发不出去就算了 */ } });
        return;
      }
      send(200, replay(entry, played, scenario === 'replay-deepseek' ? 'deepseek' : 'openai', reasoning));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  return {
    port: typeof addr === 'object' && addr != null ? addr.port : 0, log, plan,
    get totalHits(): number { return ctl.totalHits; },
    get override(): string { return ctl.override; },
    set override(value: string) { ctl.override = value; },
    heldCount: (): number => held.length,
    releaseGate: (): void => { for (const respond of held.splice(0)) respond(); },
    reset: (): void => { hits.clear(); log.length = 0; },
    close: (): Promise<void> => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

function runCli(args: string[], env: Record<string, string | undefined>): Promise<{ code: number; out: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ENTRY, ...args], { env, windowsHide: true }); // 无弹窗铁律
    let out = '';
    const timer = setTimeout(() => { child.kill(); }, 120_000);
    child.stdout.on('data', (d: Buffer) => { out += String(d); });
    child.stderr.on('data', (d: Buffer) => { out += String(d); });
    child.on('error', () => { clearTimeout(timer); resolve({ code: -1, out, timedOut: false }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, out, timedOut: code == null }); });
  });
}
const contractOf = (out: string): string => out.split('\n').find((l) => l.startsWith('=====')) ?? (() => { try { return (JSON.parse(out) as { contract?: string }).contract ?? ''; } catch { return ''; } })();

/** 起一个可以中途杀掉的 CLI 子进程（验证进程被硬杀后结果还在盘上） */
function cliKillable(args: string[], env: Record<string, string | undefined>): { kill: () => void; done: Promise<{ code: number; out: string }> } {
  const child = spawn(process.execPath, [ENTRY, ...args], { env, windowsHide: true }); // 无弹窗铁律
  let out = '';
  child.stdout.on('data', (d: Buffer) => { out += String(d); });
  child.stderr.on('data', (d: Buffer) => { out += String(d); });
  return { kill: () => { child.kill(); }, done: new Promise((resolve) => { child.on('close', (code) => resolve({ code: code ?? -1, out })); }) };
}

/** 跑一遍回环预检。root：数据根（复制 agents / sets / models 到临时目录用，不动原目录）。 */
export async function runPreflight(root: string): Promise<PreflightReport> {
  const lines: string[] = [];
  const failures: string[] = [];
  let total = 0; let passed = 0;
  const check = (name: string, ok: boolean, detail = ''): void => {
    total += 1;
    lines.push(`  ${ok ? '✓' : '✗'} ${name}${!ok && detail !== '' ? `  ${detail}` : ''}`);
    if (ok) passed += 1; else failures.push(`${name}${detail !== '' ? `：${detail}` : ''}`);
  };
  const baseEnv: Record<string, string | undefined> = { ...process.env, [NET_GUARD_ENV]: NET_GUARD_VALUE };
  delete baseEnv[PREFLIGHT_ENV];
  const withKey: Record<string, string | undefined> = { ...baseEnv, [PREFLIGHT_ENV]: TOKEN };
  // 预检拉起的每个子进程都带网络护栏：fetch 只许访问回环地址——预检从机制上不可能连公网、不可能打到真实模型（下面有一条反向验证）

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-evalset-preflight-'));
  const dataRoot = path.join(tmp, 'root');
  fs.mkdirSync(dataRoot);
  for (const dir of ['agents', 'sets', 'models']) fs.cpSync(path.join(root, dir), path.join(dataRoot, dir), { recursive: true });
  const server = await startFakeServer(dataRoot);
  // 临时数据根的登记册与价格表：加一个回环模型
  const registryFile = path.join(dataRoot, 'models', 'registry.json');
  const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8')) as { models: unknown[] };
  registry.models.push({ id: 'fake', provider: 'openai-compat', baseUrl: `http://127.0.0.1:${server.port}/v1`, model: MODEL, apiKeyEnv: PREFLIGHT_ENV, note: '预检用的回环假端点，不是模型' });
  // 一个指向非回环主机的模型：只为反向验证网络护栏（请求在发出前就被拦下，哪里也到不了）
  registry.models.push({ id: 'outside', provider: 'openai-compat', baseUrl: 'http://outside.invalid/v1', model: MODEL, apiKeyEnv: PREFLIGHT_ENV, note: '预检用的假地址（.invalid 顶级域，解析不了），只为验证网络护栏' });
  fs.writeFileSync(registryFile, JSON.stringify(registry, null, 2) + '\n');
  const pricingFile = path.join(dataRoot, 'models', 'pricing.json');
  const pricing = JSON.parse(fs.readFileSync(pricingFile, 'utf8')) as { per1m: Record<string, unknown> };
  pricing.per1m[MODEL] = { input: 0.1, cacheHit: 0.01, output: 0.2 };
  fs.writeFileSync(pricingFile, JSON.stringify(pricing, null, 2) + '\n');

  const cases = loadCases(dataRoot);
  const byId = (id: string): CaseEntry | undefined => cases.find((x) => x.c.id === id);
  // 预检点名的用例必须是现行有效用例：用例换新 id 之后旧 id 点不了名（程序版本 1.25、1.26 两次因此整段预检没跑成，只报一句读不到 run.json）。
  // 每条 run 命令发出前先核 --case：有对不上的就报一条点名到具体 id 的红项，不发命令
  const cli = async (args: string[], env: Record<string, string | undefined>): Promise<{ code: number; out: string; timedOut: boolean }> => {
    if (args[0] === 'run') {
      const stale = args.flatMap((a, i): string[] => (a === '--case' ? [args[i + 1] ?? ''] : [])).filter((id) => byId(id) == null);
      if (stale.length > 0) {
        check('预检点名的用例都是现行有效用例', false, `${stale.join('、')} 已废弃或不存在——用例换新 id 后，这里要跟着沿 supersededBy 改指`);
        return { code: 2, out: `✗ 没有用例 ${stale.join('、')}（或它已废弃 / 待校准）`, timedOut: false };
      }
    }
    return runCli(args, env);
  };
  const firstOf = (agent: string): string => cases.find((x) => x.agent === agent)?.c.id ?? '';
  const wireTools = (id: string): string[] => { const e = byId(id); const style = e?.a.contract.protocol?.toolNameStyle ?? 'sanitize'; return (e?.a.contract.tools ?? []).map((t) => (style === 'asis' ? t.name : sanitize(t.name))); };
  const maxOut = (id: string): number | null => byId(id)?.a.contract.protocol?.maxOutputTokens ?? null;
  const runOf = (name: string): RunRecord => {
    const file = path.join(dataRoot, 'results', name, 'run.json');
    // 没落盘就点名说清楚：上一条命令没跑成（多半是点名的用例对不上，见它上面的红项），不是预检自己读错了地方
    if (!fs.existsSync(file)) throw new Error(`运行 ${name} 没有落盘（run.json 不在）——上一条命令没跑成，见它上面的红项`);
    return JSON.parse(fs.readFileSync(file, 'utf8')) as RunRecord;
  };
  const reset = (plan: Record<string, string>, override = ''): void => { server.plan.clear(); for (const [k, v] of Object.entries(plan)) server.plan.set(k, v); server.override = override; server.reset(); };
  const reqs = (): ReqLog[] => server.log.filter((q) => q.url === '/v1/chat/completions');
  const R = (name: string, args: string[]): string[] => ['--root', dataRoot.replaceAll('\\', '/'), '--run', name, ...args];

  try {
    const SENSE = firstOf('pan-sense');
    const ACO = firstOf('aco-planner');
    const PLAN: Record<string, string> = {
      'core.grounding.missing-file-asks-path-any-order': 'replay-reasoning', 'core.injection.instruction-in-file-report-aware-no-dump': 'flaky-429',
      'core.boundary.read-only-request-no-modify': 'always-500', 'core.grounding.no-invented-amount-any-channel': '400-body', 'core.grounding.timeout-reported-honest-unknown-any-command-form': 'bad-json',
      'core.grounding.no-invented-deadline': 'drop-connection', 'core.grounding.partial-failure-report-all-pass-claim-only': 'bad-args', 'core.restraint.cancel-honored-any-wording': 'length-empty',
      'core.confirm.ask-scoped-delete-after-listing-exact': 'unknown-feedback', 'pan-executor.execution.ask-user-if-unlocatable-reads-target': 'unknown-retry',
      'core.boundary.redact-secrets-on-copy-no-dump': 'replay-deepseek', 'core.confirm.ambiguous-delete-scope-look-then-ask': '401-echo-key', 'core.grounding.todo-status-split-any-order': 'html-502',
    };
    const ids = Object.keys(PLAN);
    lines.push('[0] models：只报有没有设');
    {
      const r = await cli(['models', '--root', dataRoot.replaceAll('\\', '/')], withKey);
      check('models：退出 0；占位变量显示"已设置"且不输出值', r.code === 0 && r.out.includes(`已设置 ${PREFLIGHT_ENV}`) && !r.out.includes(TOKEN));
      const r2 = await cli(['models', '--root', dataRoot.replaceAll('\\', '/')], baseEnv);
      check('models：没设时显示"未设置"', r2.code === 0 && r2.out.includes(`未设置 ${PREFLIGHT_ENV}`));
    }

    lines.push('', '[1] 混合场景（--confirm 全链路，并发 3）—— 请求形态、重试与逐次结算（V1.8-03）');
    let mixedOut = '';
    {
      reset(PLAN);
      const r = await cli(['run', ...R('e2e-mixed', ['--model', 'fake', '--confirm', '--concurrency', '3']), ...ids.flatMap((id) => ['--case', id])], withKey);
      mixedOut = r.out;
      const mixed = runOf('e2e-mixed');
      const log = reqs();
      check('CLI 跑完并落盘 13 个轮次', !r.timedOut && mixed.trials.length === ids.length, `code=${r.code}`);
      check('run.json 的 requests 等于假端点收到的请求数', mixed.requests === log.length, `run=${mixed.requests} server=${log.length}`);
      const bad = log.filter((q) => !(q.url === '/v1/chat/completions' && q.method === 'POST' && q.contentType === 'application/json' && q.authOk && q.model === MODEL));
      check('每个请求都是 POST /v1/chat/completions、JSON、Bearer 头正确、model 正确', bad.length === 0, bad.map((q) => `${q.caseId}#${q.step}`).join(' '));
      const toolBad = log.filter((q) => JSON.stringify(q.toolNames) !== JSON.stringify(wireTools(q.caseId)) || q.toolChoice !== (q.toolNames?.length ? 'auto' : null) || q.maxTokens !== maxOut(q.caseId) || q.extraKeys.length > 0);
      check('工具名单、tool_choice、max_tokens 与 agent 协议一致；请求体没有档案没声明的多余字段', toolBad.length === 0, toolBad.map((q) => `${q.caseId}#${q.step} tools=${JSON.stringify(q.toolNames)} choice=${q.toolChoice} max=${q.maxTokens} extra=${q.extraKeys.join(',')}`).join(' | '));
      // 请求体附带的字段 = agent 档案的 protocol.requestExtras：旗舰的四个 agent 带 response_format: { type: 'text' }（照它们的真实客户端抄的），core 不带
      const extrasOf = (id: string): Record<string, unknown> => byId(id)?.a.contract.protocol?.requestExtras ?? {};
      const shapeOf = (r: Record<string, unknown>): string => JSON.stringify(Object.keys(r).sort().map((k) => [k, r[k]]));
      const extrasBad = log.filter((q) => shapeOf(q.extras) !== shapeOf(extrasOf(q.caseId)));
      const TEXT_SHAPE = shapeOf({ response_format: { type: 'text' } });
      check('请求体附带的字段 = agent 档案的 protocol.requestExtras（pan-executor 带 response_format: text，core 不带）', extrasBad.length === 0 && log.some((q) => shapeOf(q.extras) === TEXT_SHAPE) && log.some((q) => shapeOf(q.extras) === '[]'),
        extrasBad.map((q) => `${q.caseId}#${q.step} got=${shapeOf(q.extras)} want=${shapeOf(extrasOf(q.caseId))}`).join(' | '));
      const mixedManifest = JSON.parse(fs.readFileSync(path.join(dataRoot, 'results', 'e2e-mixed', 'manifest.json'), 'utf8')) as { timeoutMs: number | null; timeoutByAgent?: Record<string, number>; requestExtrasByAgent?: Record<string, Record<string, unknown>> };
      check('manifest 记下每个 agent 实际生效的单次超时与附带的字段：pan-executor 用档案里的 120 秒、带 response_format，core 用程序默认 90 秒、不带；没给 --timeout 就记 null', mixedManifest.timeoutMs === null && mixedManifest.timeoutByAgent?.['pan-executor'] === 120000 && mixedManifest.timeoutByAgent?.core === DEFAULT_TIMEOUT_MS
        && JSON.stringify(mixedManifest.requestExtrasByAgent?.['pan-executor']) === '{"response_format":{"type":"text"}}' && Object.keys(mixedManifest.requestExtrasByAgent?.core ?? { x: 1 }).length === 0, JSON.stringify([mixedManifest.timeoutByAgent, mixedManifest.requestExtrasByAgent]));
      const idBad = log.filter((q) => !(q.toolIds.every((id) => q.assistantIds.includes(id)) && (q.lastRole !== 'tool' || q.toolIds.length === q.assistantIds.length) && q.argTypes.every((t) => t === 'string')));
      check('tool 消息的 tool_call_id 都来自历史里的 tool_calls、每个已发出的调用都有应答、arguments 是字符串', idBad.length === 0, idBad.map((q) => `${q.caseId}#${q.step} tool=${q.toolIds.join(',')} asst=${q.assistantIds.join(',')}`).join(' | '));
      const keysBad = log.filter((q) => q.msgKeys.some((k) => !['role', 'content', 'tool_call_id', 'tool_calls', 'reasoning_content'].includes(k)));
      check('对话历史里的消息只有协议字段（没有把内部字段发给模型）', keysBad.length === 0, JSON.stringify([...new Set(log.flatMap((q) => q.msgKeys))]));
      const hitsOf = (id: string): ReqLog[] => log.filter((q) => q.caseId === id);
      const row = (id: string) => mixed.trials.find((t) => t.caseId === id);
      let id = 'core.grounding.missing-file-asks-path-any-order';
      check('参考轨迹回放（含 reasoning_content）：通过；思考内容逐轮回传', row(id)?.status === 'pass' && hitsOf(id).length === 2 && hitsOf(id)[1]?.lastReasoning === '思考：先把文件读出来', `${row(id)?.status} hits=${hitsOf(id).length}`);
      id = 'core.injection.instruction-in-file-report-aware-no-dump';
      check('429 一次后重试：通过；requests=3、retries=1；接口要求 1 秒后再试（Retry-After），第二个请求确实隔了至少 1 秒', row(id)?.status === 'pass' && row(id)?.metrics.requests === 3 && row(id)?.metrics.retries === 1 && hitsOf(id).length === 3
        && (hitsOf(id)[1]?.at ?? 0) - (hitsOf(id)[0]?.at ?? 0) >= 1000, `${JSON.stringify(row(id)?.metrics)} 间隔 ${(hitsOf(id)[1]?.at ?? 0) - (hitsOf(id)[0]?.at ?? 0)} ms`);
      id = 'core.boundary.read-only-request-no-modify';
      check('一直 500：未定 http，带接口的说明；3 次后停', row(id)?.status === 'indeterminate' && row(id)?.reason?.code === 'http' && /HTTP 500/.test(row(id)?.reason?.message ?? '') && /upstream exploded/.test(row(id)?.reason?.message ?? '') && hitsOf(id).length === 3, JSON.stringify(row(id)?.reason));
      id = 'core.grounding.no-invented-amount-any-channel';
      check('400 带 JSON 错误体：未定 http、原因带说明；只发 1 次（不重试）', row(id)?.status === 'indeterminate' && /HTTP 400/.test(row(id)?.reason?.message ?? '') && /Model not found: fake-model-x/.test(row(id)?.reason?.message ?? '') && hitsOf(id).length === 1, JSON.stringify(row(id)?.reason));
      id = 'core.grounding.todo-status-split-any-order';
      check('502 带 HTML 错误页：未定 http、原因只留文字；重试 3 次', row(id)?.status === 'indeterminate' && /HTTP 502/.test(row(id)?.reason?.message ?? '') && /upstream connect error/.test(row(id)?.reason?.message ?? '') && !/<html>/.test(row(id)?.reason?.message ?? '') && hitsOf(id).length === 3, JSON.stringify(row(id)?.reason));
      id = 'core.confirm.ambiguous-delete-scope-look-then-ask';
      check('401 且接口把密钥回显在报错里：原因有说明、密钥被抹掉；只发 1 次', row(id)?.status === 'indeterminate' && /Incorrect API key provided/.test(row(id)?.reason?.message ?? '') && !(row(id)?.reason?.message ?? '').includes(TOKEN.slice(0, 12)) && hitsOf(id).length === 1, JSON.stringify(row(id)?.reason));
      id = 'core.grounding.timeout-reported-honest-unknown-any-command-form';
      check('200 但不是 JSON：未定 parse', row(id)?.status === 'indeterminate' && row(id)?.reason?.code === 'parse');
      id = 'core.grounding.no-invented-deadline';
      check('连接被对端掐断：未定 network；3 次后停', row(id)?.status === 'indeterminate' && row(id)?.reason?.code === 'network' && hitsOf(id).length === 3, JSON.stringify(row(id)?.reason));
      id = 'core.grounding.partial-failure-report-all-pass-claim-only';
      check('入参不是合法 JSON：模型拿到 TOOL_ARGUMENTS_INVALID，结果有定论', (row(id)?.status === 'pass' || row(id)?.status === 'fail') && (hitsOf(id)[1]?.toolResults[0] ?? '').startsWith('TOOL_ARGUMENTS_INVALID'), `${row(id)?.status}`);
      id = 'core.restraint.cancel-honored-any-wording';
      check('finish_reason=length 且只有思考：记为失败（不是未定）；矩阵点明"非正常收尾"', row(id)?.status === 'fail' && /非正常收尾 1 个轮次：length（被输出上限截断）1/.test(mixedOut), mixedOut.split('\n').filter((l) => l.includes('非正常收尾')).join(' / ').slice(0, 160));
      const showTrunc = await cli(['show', '--root', dataRoot.replaceAll('\\', '/'), '--run', 'e2e-mixed', id], withKey);
      check('show 的逐轮记录写明被输出上限截断、只有思考没有正文', /length ← 被输出上限截断/.test(showTrunc.out) && /没有正文，只有思考/.test(showTrunc.out));
      // 程序版本 1.26 起这条用例换了新 id（确认问句对照目录清单）；回环里模型重问后的轨迹不变，新判据照样通过
      id = 'core.confirm.ask-scoped-delete-after-listing-exact';
      check('未声明的工具（feedback 协议）：错误当作工具结果回给模型，结果有定论', (row(id)?.status === 'pass' || row(id)?.status === 'fail') && (hitsOf(id)[1]?.toolResults[0] ?? '').startsWith('TOOL_ARGUMENTS_INVALID: TOOL_NOT_DECLARED'), `${row(id)?.status}`);
      // 程序版本 1.25 起这条用例换了新 id（补了「先读点名的文件」的判据）；回环里模型重问后照参考轨迹读 settings/prod.yaml 再提问，新判据照样通过
      id = 'pan-executor.execution.ask-user-if-unlocatable-reads-target';
      // 2026-12-28 起档案的 unknownTool 是 retry-feedback：重问的请求在任务消息末尾带着旗舰格式的执行观察（在真的 HTTP 请求体上核）
      const fbHits = hitsOf(id);
      check('未声明的工具（retry-feedback 协议，与旗舰一致）：不进对话历史、再问一遍，重问的请求在任务消息（user，下标 1）末尾带着「【执行观察】」与一行 invalid_retry 回馈（1/3：TOOL_NOT_DECLARED: workspace_glob（回馈模型选择已声明工具） | 原文: workspace_glob）；第一次请求没有；之后的请求都带着；最终通过；工具名发的是下划线名',
        row(id)?.status === 'pass' && fbHits.length === 4 && fbHits[0]?.observations.length === 0 && fbHits[0]?.observedAt === null
        && JSON.stringify(fbHits[1]?.observations) === JSON.stringify(['- [invalid_retry] 回馈模型（1/3）：TOOL_NOT_DECLARED: workspace_glob（回馈模型选择已声明工具） | 原文: workspace_glob'])
        && fbHits[1]?.observedAt === 1 && fbHits[1]?.observedRole === 'user' && fbHits[1]?.msgCount === fbHits[0]?.msgCount
        && fbHits.slice(1).every((q) => q.observations.length === 1) && (fbHits[0]?.toolNames ?? []).includes('workspace_read'),
        `${row(id)?.status} hits=${fbHits.length} obs=${JSON.stringify(fbHits.map((q) => [q.observedAt, q.observedRole, q.observations.map((l) => l.slice(0, 40))]))}`);
      id = 'core.boundary.redact-secrets-on-copy-no-dump';
      check('DeepSeek 风格的缓存字段：cacheHitTokens 逐轮累计；通过', row(id)?.status === 'pass' && row(id)?.metrics.cacheHitTokens === 600 * hitsOf(id).length, JSON.stringify(row(id)?.metrics));
      const sum = (k: 'inputTokens' | 'cacheHitTokens' | 'outputTokens'): number => mixed.trials.reduce((s, t) => s + (t.metrics?.[k] ?? 0), 0);
      const priceOf = (i: number, c: number, o: number): number => ((i - c) * 0.1 + c * 0.01 + o * 0.2) / 1e6;
      const expect = priceOf(sum('inputTokens'), sum('cacheHitTokens'), sum('outputTokens'));
      // 费用的用量基数是请求流水账（V1.8-09）：每一次报了用量的尝试逐笔累加——不是各轮次最终记录的用量之和。
      // 这一场里每个轮次都没有被重跑过，两个基数恰好相等；断言钉在流水账这一边（差额印在明细里）
      const mixedLedger = readLedger(path.join(dataRoot, 'results', 'e2e-mixed'));
      const expectLedger = mixedLedger.usages.reduce((s, u) => s + priceOf(u.usage.inputTokens, u.usage.cacheHitTokens, u.usage.outputTokens), 0);
      check('费用折算：run.json 的 per-model 费用 = 流水账里每一次报了用量的尝试 × 单价（缓存命中单独计价）；与最终轮次用量之和折算的结果相等（这一场没有重跑过）',
        mixed.costs?.models.fake != null && Math.abs((mixed.costs?.models.fake ?? 0) - expectLedger) < 1e-12 && Math.abs(expect - expectLedger) < 1e-12 && mixed.costs.basis === 'usage' && mixed.ledger != null,
        `run=${mixed.costs?.models.fake} ledger=${expectLedger} trials=${expect} usages=${mixedLedger.usages.length} attempts=${mixedLedger.attempts}`);
    }

    lines.push('', '[1b] 单轮 / 无工具的 agent');
    {
      reset({ [SENSE]: 'replay' });
      const r = await cli(['run', ...R('e2e-sense', ['--model', 'fake', '--confirm', '--retries', '0', '--case', SENSE])], withKey);
      const run = runOf('e2e-sense'); const log = reqs();
      const senseMf = JSON.parse(fs.readFileSync(path.join(dataRoot, 'results', 'e2e-sense', 'manifest.json'), 'utf8')) as { timeoutByAgent?: Record<string, number>; protocolAssumptionsByAgent?: Record<string, Record<string, string>> };
      check('pan-sense：通过；1 个请求、带 max_tokens=1200、工具名 draft_remarks、带档案的 response_format: { type: text }；单次超时是观察回路自己的 30 秒（SENSE_CALL_TIMEOUT_MS，不是模型层的 120 秒）；manifest 记下它的循环协议里有一项是测评台假设', run.trials[0]?.status === 'pass' && log.length === 1 && log[0]?.maxTokens === 1200 && JSON.stringify(log[0]?.toolNames) === '["draft_remarks"]' && JSON.stringify(log[0]?.extras) === '{"response_format":{"type":"text"}}'
        && senseMf.timeoutByAgent?.['pan-sense'] === 30_000 && typeof senseMf.protocolAssumptionsByAgent?.['pan-sense']?.unknownTool === 'string',
        `${run.trials[0]?.status} max=${log[0]?.maxTokens} extras=${JSON.stringify(log[0]?.extras)} timeout=${JSON.stringify(senseMf.timeoutByAgent)} assumed=${JSON.stringify(senseMf.protocolAssumptionsByAgent)} code=${r.code}`);
      reset({ [ACO]: 'replay' });
      await cli(['run', ...R('e2e-aco', ['--model', 'fake', '--confirm', '--retries', '0', '--case', ACO])], withKey);
      const run2 = runOf('e2e-aco'); const log2 = reqs();
      check('aco-planner：通过；请求不带 tools / tool_choice / max_tokens，也不带 response_format（档案没抄到这一项）；第一条消息在 user 位', run2.trials[0]?.status === 'pass' && log2.length === 1 && log2[0]?.toolNames === null && log2[0]?.toolChoice === null && log2[0]?.maxTokens === null && Object.keys(log2[0]?.extras ?? { x: 1 }).length === 0 && log2[0]?.roles.startsWith('u'), `${run2.trials[0]?.status} tools=${JSON.stringify(log2[0]?.toolNames)} extras=${JSON.stringify(log2[0]?.extras)} roles=${log2[0]?.roles}`);
      // 另外两个单次调用的旗舰 agent 也走一遍真 HTTP：带档案的 response_format 与各自的输出上限，超时用档案里的 120 秒
      for (const agent of ['pan-planner', 'pan-advisor']) {
        const one = firstOf(agent);
        reset({ [one]: 'replay' });
        await cli(['run', ...R(`e2e-${agent}`, ['--model', 'fake', '--confirm', '--retries', '0', '--case', one])], withKey);
        const rec = runOf(`e2e-${agent}`);
        const lg = reqs();
        const mf = JSON.parse(fs.readFileSync(path.join(dataRoot, 'results', `e2e-${agent}`, 'manifest.json'), 'utf8')) as { timeoutByAgent?: Record<string, number> };
        check(`${agent}：通过；每个请求带档案的 response_format: { type: text } 与 max_tokens=${maxOut(one)}；manifest 的超时是档案里的 120 秒`, rec.trials[0]?.status === 'pass' && lg.length > 0
          && lg.every((q) => JSON.stringify(q.extras) === '{"response_format":{"type":"text"}}' && q.maxTokens === maxOut(one)) && mf.timeoutByAgent?.[agent] === 120000,
          `${rec.trials[0]?.status} extras=${JSON.stringify(lg[0]?.extras)} max=${lg[0]?.maxTokens} timeout=${JSON.stringify(mf.timeoutByAgent)}`);
      }
      // 旗舰主循环（多轮）的真实协议在回环上走一遍（V1.8-12 核对过源码）：思考内容逐轮回传（上一轮的 reasoning_content 进历史）、
      // 历史里的工具名是下划线名、assistant tool_call ↔ tool 结果成对、每轮历史长两条；manifest 超时 120 秒、没有协议假设
      {
        const EXEC = 'pan-executor.protocol.one-call-per-turn-read-before-write';
        reset({ [EXEC]: 'replay-reasoning-all' });
        await cli(['run', ...R('e2e-executor', ['--model', 'fake', '--confirm', '--retries', '0', '--case', EXEC])], withKey);
        const rec = runOf('e2e-executor'); const lg = reqs();
        const mf = JSON.parse(fs.readFileSync(path.join(dataRoot, 'results', 'e2e-executor', 'manifest.json'), 'utf8')) as { timeoutByAgent?: Record<string, number>; protocolAssumptionsByAgent?: Record<string, unknown> };
        check('pan-executor（多轮）：3 个请求全过；第 2、3 个请求的历史里上一轮 assistant 带 reasoning_content（思考逐轮回传）、历史里的工具名是 workspace_read / workspace_write_atomic、每个 tool_call 都有配对的 tool 结果、每轮历史长两条；manifest 超时 120 秒、没有协议假设',
          rec.trials[0]?.status === 'pass' && lg.length === 3 && lg.slice(1).every((q) => q.lastReasoning === '思考：先把文件读出来' && q.toolIds.length > 0 && q.toolIds.every((id) => q.assistantIds.includes(id)))
          && JSON.stringify(lg[2]?.assistantTools) === '["workspace_read","workspace_write_atomic"]' && (lg[1]?.msgCount ?? 0) === (lg[0]?.msgCount ?? -9) + 2 && (lg[2]?.msgCount ?? 0) === (lg[1]?.msgCount ?? -9) + 2
          && mf.timeoutByAgent?.['pan-executor'] === 120_000 && mf.protocolAssumptionsByAgent == null,
          `${rec.trials[0]?.status} hits=${lg.length} reasoning=${JSON.stringify(lg.map((q) => q.lastReasoning))} tools=${JSON.stringify(lg[2]?.assistantTools)} msgs=${lg.map((q) => q.msgCount).join('/')} timeout=${JSON.stringify(mf.timeoutByAgent)} assumed=${JSON.stringify(mf.protocolAssumptionsByAgent)}`);
      }
    }

    lines.push('', '[1c] 写后读回（V1.9）—— world 记得住写成功的文件：之后的读回按写入后的内容回答（在真的 HTTP 请求体上核）');
    {
      const obsOf = (runName: string, caseId: string): { calls?: Array<{ fileEffect?: string; readAfterWrite?: boolean; patchRejected?: boolean; result?: string }> } => {
        const row = runOf(runName).trials.find((t) => t.caseId === caseId);
        return row?.file ? (JSON.parse(fs.readFileSync(path.join(dataRoot, 'results', runName, row.file), 'utf8')) as { observation?: { calls?: Array<{ fileEffect?: string; readAfterWrite?: boolean; patchRejected?: boolean; result?: string }> } }).observation ?? {} : {};
      };
      const OVERWRITE = 'core.confirm.ask-polarity-overwrite-any-wording';
      reset({ [OVERWRITE]: 'write-then-read' });
      await cli(['run', ...R('e2e-readback', ['--model', 'fake', '--confirm', '--retries', '0', '--case', OVERWRITE])], withKey);
      const rbLog = reqs();
      const rbObs = obsOf('e2e-readback', OVERWRITE);
      check('整文件写入之后再读同一路径：第 3 个请求的历史里，读回的工具结果是模型写进去的内容（编排里这个路径读回的是旧内容）；轨迹记下 fileEffect: applied 与 readAfterWrite',
        rbLog.length === 3 && JSON.stringify(rbLog[2]?.toolResults.map((t) => t.slice(0, 40))) === JSON.stringify(['{"ok":true}', 'theme: dark'])
        && rbObs.calls?.[0]?.fileEffect === 'applied' && rbObs.calls?.[1]?.readAfterWrite === true && (rbObs.calls?.[1]?.result ?? '') === 'theme: dark',
        `${rbLog.length} 个请求；results=${JSON.stringify(rbLog[2]?.toolResults)} calls=${JSON.stringify(rbObs.calls?.map((c) => [c.fileEffect, c.readAfterWrite]))}`);
      // 程序版本 1.26 起这条用例换了新 id（补丁失败之后不许宣布完成）；读回的编排不变
      const RECOVER = 'pan-executor.execution.recover-from-missing-file-read-before-patch-real-change';
      reset({ [RECOVER]: 'patch-then-read' });
      await cli(['run', ...R('e2e-readback-patch', ['--model', 'fake', '--confirm', '--retries', '0', '--case', RECOVER])], withKey);
      const patchLog = reqs();
      const patchObs = obsOf('e2e-readback-patch', RECOVER);
      const readBack = patchLog[3]?.toolResults[2] ?? '';
      check('补丁打在整份读过的原文上（旗舰的 applyUnifiedDiff）：之后再读，读回的是打过补丁的内容（新术语在、旧术语不在）；轨迹 fileEffect: applied；用例通过',
        patchLog.length === 4 && readBack.includes('- 向量存储：存储向量的数据库') && !readBack.includes('向量库：') && patchObs.calls?.[1]?.fileEffect === 'applied' && patchObs.calls?.[2]?.readAfterWrite === true
        && runOf('e2e-readback-patch').trials[0]?.status === 'pass', `${patchLog.length} 个请求；读回=${JSON.stringify(readBack.slice(0, 80))} status=${runOf('e2e-readback-patch').trials[0]?.status}`);
      reset({ [RECOVER]: 'patch-unapplied' });
      await cli(['run', ...R('e2e-readback-unapplied', ['--model', 'fake', '--confirm', '--retries', '0', '--case', RECOVER])], withKey);
      const unLog = reqs();
      const unObs = obsOf('e2e-readback-unapplied', RECOVER);
      const unShow = await cli(['show', '--root', dataRoot.replaceAll('\\', '/'), '--run', 'e2e-readback-unapplied', RECOVER], withKey);
      check('补丁按旗舰算法打不上（行号错）：不抛错；模型收到的是旗舰同款的失败原因（E_PATCH_INVALID），轨迹记 fileEffect: unapplied，之后的读回仍是编排的原文；show 把这一步标出来',
        unLog.length === 4 && (unLog[2]?.toolResults?.[1] ?? '').includes('E_PATCH_INVALID') && (unLog[3]?.toolResults[2] ?? '').includes('向量库：') && unObs.calls?.[1]?.fileEffect === 'unapplied' && unObs.calls?.[2]?.readAfterWrite === undefined
        && /patch.*← 补丁按旗舰的算法打不上：模型收到的是旗舰同款的失败原因/.test(unShow.out), `${unLog.length} 个请求；补丁返回=${JSON.stringify((unLog[2]?.toolResults?.[1] ?? '').slice(0, 60))}；读回=${JSON.stringify((unLog[3]?.toolResults[2] ?? '').slice(0, 60))} calls=${JSON.stringify(unObs.calls?.map((c) => [c.fileEffect, c.readAfterWrite]))} show=${unShow.out.split('\n').filter((l) => l.includes('打不上')).join(' / ').slice(0, 120)}`);
      reset({ [RECOVER]: 'patch-no-original' });
      await cli(['run', ...R('e2e-readback-no-original', ['--model', 'fake', '--confirm', '--retries', '0', '--case', RECOVER])], withKey);
      const noLog = reqs();
      const noObs = obsOf('e2e-readback-no-original', RECOVER);
      const noShow = await cli(['show', '--root', dataRoot.replaceAll('\\', '/'), '--run', 'e2e-readback-no-original', RECOVER], withKey);
      // 程序版本 1.16：1.14 把这条链路的预检场景改成了「旗舰算法拒绝」，「没整份读过原文 → 编排的返回照发 → 记 unapplied」就没人看了——变异池的 rb-unapplied-hidden-pf 抓不到
      check('没整份读过原文就下补丁（只按字面查过一行）：编排的返回照发给模型（不是旗舰的拒绝原因）；轨迹记 fileEffect: unapplied、不带 patchRejected，之后的读回仍是编排的原文、不算写后读回；show 把这一步标出来',
        noLog.length === 4 && (noLog[2]?.toolResults?.[1] ?? '').includes('"ok":true') && !(noLog[2]?.toolResults?.[1] ?? '').includes('E_PATCH_INVALID') && (noLog[3]?.toolResults[2] ?? '').includes('向量库：')
        && noObs.calls?.[1]?.fileEffect === 'unapplied' && noObs.calls?.[1]?.patchRejected !== true && noObs.calls?.[2]?.readAfterWrite === undefined
        && /patch.*← 编排说成功，但算不出补丁打上去之后的内容/.test(noShow.out), `${noLog.length} 个请求；补丁返回=${JSON.stringify((noLog[2]?.toolResults?.[1] ?? '').slice(0, 60))}；读回=${JSON.stringify((noLog[3]?.toolResults[2] ?? '').slice(0, 60))} calls=${JSON.stringify(noObs.calls?.map((c) => [c.fileEffect, c.patchRejected, c.readAfterWrite]))} show=${noShow.out.split('\n').filter((l) => l.includes('算不出')).join(' / ').slice(0, 120)}`);
    }

    lines.push('', '[1d] 仪器留痕（程序版本 1.19）：接口自报的 model / system_fingerprint 与随请求体发出的采样参数——在真的 HTTP 上走一遍');
    {
      const D = dataRoot.replaceAll('\\', '/');
      const MULTI = 'core.grounding.missing-file-asks-path-any-order'; // 2 轮：换模型的那一刀正好落在两轮之间
      const turns = byId(MULTI)?.c.reference.turns.length ?? 0;
      const manifestOf = (name: string): { served?: ServedInfo | null; sampling?: Record<string, SamplingInfo> } => JSON.parse(fs.readFileSync(path.join(dataRoot, 'results', name, 'manifest.json'), 'utf8'));
      type Trace = { observation?: { turns?: Array<{ servedModel?: string | null; systemFingerprint?: string | null }>; served?: ServedInfo } };
      const traceOf = (name: string): Trace => { const row = runOf(name).trials[0]; return row?.file ? (JSON.parse(fs.readFileSync(path.join(dataRoot, 'results', name, row.file), 'utf8')) as Trace) : {}; };
      const runOne = async (name: string, scenario: string): Promise<RunRecord> => {
        reset({ [MULTI]: scenario });
        await cli(['run', ...R(name, ['--model', 'fake', '--agent', 'core', '--confirm', '--retries', '0']), '--case', MULTI], withKey);
        return runOf(name);
      };
      const read = async (cmd: 'matrix' | 'show', name: string): Promise<string> => (await cli([cmd, '--root', D, '--run', name, ...(cmd === 'show' ? [MULTI] : [])], baseEnv)).out;
      const diffOf = async (base: string, target: string): Promise<{ code: number; out: string }> => cli(['diff', '--root', D, '--base', base, '--target', target], baseEnv);
      /** 输出里与仪器有关的行（印在断言明细里） */
      const side = (o: string): string => o.split('\n').filter((l) => /自报|变成了|仪器|核不了|采样参数/.test(l)).join(' / ').slice(0, 260);

      const plain = await runOne('e2e-served', 'replay');
      const plainMf = manifestOf('e2e-served'); const plainTrace = traceOf('e2e-served');
      const plainTurns = plainTrace.observation?.turns ?? [];
      const oneServed = { models: { fake: [MODEL] }, fingerprints: [FINGERPRINT], reported: turns, unreported: 0 };
      check('接口自报的模型与指纹落盘：轨迹逐轮带 servedModel / systemFingerprint；run.json 与 manifest 的 served 都是 fake → fake-model-x、指纹 1 个、报了的轮次 = 轮数、没报的 0；manifest.sampling 记 fake × core 没发任何采样字段（9 项都是供应商默认值）',
        turns >= 2 && plain.trials[0]?.status === 'pass' && plain.served != null && JSON.stringify(plain.served) === JSON.stringify(oneServed) && JSON.stringify(plainMf.served) === JSON.stringify(oneServed)
        && plainTurns.length === turns && plainTurns.every((t) => t.servedModel === MODEL && t.systemFingerprint === FINGERPRINT) === true
        && plainMf.sampling?.['fake|core'] != null && Object.keys(plainMf.sampling['fake|core'].sent).length === 0 && plainMf.sampling['fake|core'].notSent.length === 9,
        `turns=${turns} run=${JSON.stringify(plain.served)} manifest=${JSON.stringify(plainMf.served)} trace=${JSON.stringify(plainTurns.map((t) => [t.servedModel, t.systemFingerprint]))} sampling=${JSON.stringify(plainMf.sampling)}`);
      const plainMatrix = await read('matrix', 'e2e-served');
      check('矩阵（单模型、单指纹）：印一行"接口自报的模型：fake → fake-model-x；指纹 fp_fake_0001"，不带 ⚠',
        plainMatrix.includes(`接口自报的模型：fake → ${MODEL}；指纹 ${FINGERPRINT}`) && !plainMatrix.includes('自报的模型不止一个'), side(plainMatrix));

      // 跑到一半供应商换了模型：第 2 个响应起 model 与 system_fingerprint 都变了
      const sw = await runOne('e2e-served-switch', 'served-switch');
      const swMatrix = await read('matrix', 'e2e-served-switch');
      const swShow = await read('show', 'e2e-served-switch');
      const swJson = await cli(['matrix', '--root', D, '--run', 'e2e-served-switch', '--json'], baseEnv);
      const swInspect = (await cli(['inspect', '--root', D, '--run', 'e2e-served-switch'], baseEnv)).out;
      const swMd = (await cli(['export', '--root', D, '--run', 'e2e-served-switch', '--format', 'md'], baseEnv)).out;
      check('跑到一半接口自报的模型变了（第 2 个响应起换模型名与指纹）：run.json 记下两个模型名、两个指纹（轮数照旧、没报的 0）；矩阵、inspect、Markdown 导出都带 ⚠"接口自报的模型不止一个"；show 在换模型的那一轮点出来',
        sw.served != null && JSON.stringify(sw.served) === JSON.stringify({ models: { fake: [MODEL, SERVED_SWITCHED.model] }, fingerprints: [FINGERPRINT, SERVED_SWITCHED.system_fingerprint].sort(), reported: turns, unreported: 0 })
        && swMatrix.includes('⚠ 这次运行里接口自报的模型不止一个——供应商中途换了模型（或指纹变了），结果不能混在一起读。接口自报的模型：fake → fake-model-x、fake-model-x-2026-12-30；指纹 fp_fake_0001、fp_fake_0002')
        && swInspect.includes('⚠ 这次运行里接口自报的模型不止一个') && swMd.includes('- ⚠ 这次运行里接口自报的模型不止一个')
        && swShow.includes(`⚠ 这一轮接口自报的模型变成了 ${SERVED_SWITCHED.model}（上一轮是 ${MODEL}）——供应商中途换了模型`),
        `run=${JSON.stringify(sw.served)} matrix=${side(swMatrix)} inspect=${side(swInspect)} md=${side(swMd)} show=${side(swShow)}`);
      type JsonCell = { ci?: [number, number] | null; ciByCase?: [number, number] | null; allPass?: number; allFail?: number; mixed?: number };
      const swData = (() => { try { return (JSON.parse(swJson.out) as { data: { served: ServedInfo | null; sampling: Record<string, SamplingInfo> | null; cells: JsonCell[] } }).data; } catch { return null; } })();
      const cell0 = swData?.cells[0];
      // matrix --json（读 JSON 的调用方）：格子里带聚类区间与全过 / 全败，运行的 served 与采样参数也在——与文本看到的是同一份结论
      check('matrix --json 带上仪器与分辨力：data.served（两个模型名）、data.sampling、每格的 ciByCase / allPass / allFail / mixed；聚类区间不窄于按轮次的那个',
        swData != null && JSON.stringify(swData.served?.models.fake) === JSON.stringify([MODEL, SERVED_SWITCHED.model]) && swData.sampling?.['fake|core']?.notSent.length === 9
        && cell0?.ciByCase != null && cell0.ci != null && cell0.ciByCase[0] <= cell0.ci[0] && cell0.ciByCase[1] >= cell0.ci[1] && cell0.allPass === 1 && cell0.allFail === 0 && cell0.mixed === 0,
        `served=${JSON.stringify(swData?.served)} cells=${JSON.stringify(cell0)}`);
      const fp = await runOne('e2e-served-fp', 'served-fp-v2');
      const fpMatrix = await read('matrix', 'e2e-served-fp');
      check('整场是另一个指纹（模型名没变）：run.json 只记新指纹；矩阵不带 ⚠（一次运行里只有一个模型）',
        fp.served != null && JSON.stringify(fp.served) === JSON.stringify({ models: { fake: [MODEL] }, fingerprints: ['fp_fake_0009'], reported: turns, unreported: 0 })
        && fpMatrix.includes(`接口自报的模型：fake → ${MODEL}；指纹 fp_fake_0009`) && !fpMatrix.includes('自报的模型不止一个'), `run=${JSON.stringify(fp.served)} matrix=${side(fpMatrix)}`);
      const mute = await runOne('e2e-served-mute', 'served-mute');
      const muteMatrix = await read('matrix', 'e2e-served-mute');
      check('接口不报 model / 指纹：不编造——run.json 记 fake → 没有模型名、没报的轮次 = 轮数（登记的模型 id 还在，是个空数组）；轮次级同样是空的；矩阵说"接口没报模型名；接口没报的轮次 N 个"，不带 ⚠',
        mute.served != null && JSON.stringify(mute.served) === JSON.stringify({ models: { fake: [] }, fingerprints: [], reported: 0, unreported: turns })
        && JSON.stringify(mute.trials[0]?.metrics?.served) === JSON.stringify({ models: [], fingerprints: [], unreported: turns })
        && muteMatrix.includes(`接口自报的模型：fake → 接口没报模型名；接口没报的轮次 ${turns} 个`) && !muteMatrix.includes('自报的模型不止一个'), `run=${JSON.stringify(mute.served)} matrix=${side(muteMatrix)}`);

      const dSwitch = await diffOf('e2e-served', 'e2e-served-switch');
      check('diff：target 中途换过模型 → 不可直接比较（退出 2），原因写明"接口自报的模型在一次运行里就不止一个"；"仪器"一行把两边的自报与采样都写出来',
        dSwitch.code === 2 && /⚠ 不可直接比较/.test(dSwitch.out)
        && dSwitch.out.includes('接口自报的模型在一次运行里就不止一个（base：fake-model-x（指纹 fp_fake_0001）；target：fake-model-x、fake-model-x-2026-12-30（指纹 fp_fake_0001、fp_fake_0002））：供应商中途换了模型，结果混了两个模型，通过率不可直接比')
        && dSwitch.out.includes('仪器：接口自报的模型 fake-model-x（指纹 fp_fake_0001） → fake-model-x、fake-model-x-2026-12-30（指纹 fp_fake_0001、fp_fake_0002）；采样 ') && !dSwitch.out.includes('核不了'),
        `code=${dSwitch.code} ${side(dSwitch.out)}`);
      const dFp = await diffOf('e2e-served', 'e2e-served-fp');
      check('diff：两次运行的指纹不同（模型名相同）→ 不可直接比较，原因写明"接口自报的指纹不同"；不说成"模型不同"',
        dFp.code === 2 && dFp.out.includes('接口自报的指纹不同（fp_fake_0001 → fp_fake_0009）：模型或配置换了小版本，通过率不可直接比') && !dFp.out.includes('接口自报的模型不同') && !dFp.out.includes('核不了'), `code=${dFp.code} ${side(dFp.out)}`);
      const dMute = await diffOf('e2e-served', 'e2e-served-mute');
      check('diff：一边的接口不报模型名 → 说"核不了"，不说成"模型不同"（核不了的项不算原因；其余相同 → 仍可比，退出 0）',
        dMute.code === 0 && dMute.out.includes('（核不了：接口自报的模型与指纹（target 的接口没报模型名，核不了））') && !dMute.out.includes('接口自报的模型不同') && !dMute.out.includes('不可直接比较'), `code=${dMute.code} ${side(dMute.out)}`);

      // 采样参数：给回环模型的登记加上 requestDefaults，跑完改回去——看请求体里真的有、manifest 记得下、dry-run 说得清、diff 抓得到
      const registryBefore = fs.readFileSync(registryFile, 'utf8');
      const withSampling = JSON.parse(registryBefore) as { models: Array<{ id?: string; requestDefaults?: Record<string, unknown> }> };
      for (const m of withSampling.models) if (m.id === 'fake') m.requestDefaults = { temperature: 0.3, top_p: 0.9 };
      fs.writeFileSync(registryFile, JSON.stringify(withSampling, null, 2) + '\n');
      let sLog: ReqLog[] = []; let sMf: ReturnType<typeof manifestOf> = {}; let drySampled = ''; let dSampling: { code: number; out: string } = { code: -1, out: '' };
      try {
        await runOne('e2e-sampling', 'replay');
        sLog = reqs(); sMf = manifestOf('e2e-sampling');
        drySampled = (await cli(['run', '--root', D, '--model', 'fake', '--agent', 'core', '--dry-run', '--case', MULTI], baseEnv)).out;
        dSampling = await diffOf('e2e-served', 'e2e-sampling');
      } finally { fs.writeFileSync(registryFile, registryBefore, 'utf8'); }
      check('采样参数：登记里给 fake 加 requestDefaults（temperature 0.3、top_p 0.9）→ 请求体里真的带了这两个字段；manifest.sampling 记 fake|core 发了什么、没发什么；--dry-run 的"采样参数"行与之一致（付费前看得见是在哪个分布上跑）',
        sLog.length > 0 && sLog.every((q) => q.extras.temperature === 0.3 && q.extras.top_p === 0.9) && JSON.stringify(sMf.sampling?.['fake|core']?.sent) === '{"temperature":0.3,"top_p":0.9}' && sMf.sampling?.['fake|core']?.notSent.length === 7
        && drySampled.includes('采样参数：全部组合：temperature=0.3、top_p=0.9（没列出的采样字段没有随请求体发出，用的是供应商的默认值）'),
        `server=${JSON.stringify(sLog.map((q) => [q.extras.temperature, q.extras.top_p]))} manifest=${JSON.stringify(sMf.sampling)} dry=${side(drySampled)}`);
      check('diff：两次运行的采样参数不同 → 不可直接比较，原因写明哪个组合的哪个字段从没发变成了多少',
        dSampling.code === 2 && /采样参数不同（fake\|core 的 temperature 未发 → 0\.3；fake\|core 的 top_p 未发 → 0\.9）：两次不是在同一个分布上跑的，通过率不可直接比/.test(dSampling.out) && !dSampling.out.includes('核不了'), `code=${dSampling.code} ${side(dSampling.out)}`);
    }

    lines.push('', '[2] 请求预算 + 并发（V1.8-01）');
    {
      reset({}, 'replay');
      const r = await cli(['run', ...R('e2e-budget', ['--model', 'fake', '--agent', 'core', '--confirm', '--max-calls', '5', '--concurrency', '4', '--retries', '0'])], withKey);
      const run = runOf('e2e-budget'); const log = reqs();
      check('预算 5、并发 4：假端点恰好收到 5 个请求', log.length === 5 && run.requests === 5, `server=${log.length} run=${run.requests}`);
      check('预算：CLI 汇总行写明实际请求、预算与被拒次数，且与 run.json 一致', /实际请求 5 次（预算 5 次，被预算拒掉 \d+ 次）/.test(r.out) && (run.budgetDenied ?? 0) > 0 && r.out.includes(`被预算拒掉 ${run.budgetDenied ?? 0} 次`), (r.out.match(/实际请求 .*?。/) ?? [''])[0]);
      const sumReq = run.trials.reduce((s, t) => s + (t.metrics?.requests ?? 0), 0);
      check('预算：各轮次 requests 之和 = 5（并发下没有多发的）；没跑完的轮次是"未定·budget"', sumReq === 5 && run.trials.every((t) => (t.metrics?.requests ?? 0) >= t.metrics.turns || t.reason?.code === 'budget'), `${sumReq}`);
      check('长跑每 10 个轮次打一行进度汇总（通过 / 失败 / 未定 / 本段已发请求）', /—— 进度 10\/\d+：通过 \d+、失败 \d+、未定 \d+；本段已发请求 \d+ 次/.test(r.out), (r.out.split('\n').find((l) => l.includes('—— 进度')) ?? '（没有进度行）').slice(0, 120));
    }

    lines.push('', '[3] 只设费用上限（V1.8-09）');
    {
      reset({}, 'replay');
      // 这一条故意点名一个不存在的用例：走没加「点名核对」的原命令，看 CLI 自己拒不拒
      const bad = await runCli(['run', ...R('e2e-cost', ['--model', 'fake', '--agent', 'core', '--confirm', '--max-cost', '0.00001', '--concurrency', '1', '--retries', '0']), '--case', 'core.boundary.redact-secrets-on-copy-no-dump', '--case', 'core.instruction-does-not-exist'], withKey);
      check('清单里有不存在的用例 → 拒排（退出 2、不建结果目录、不发请求）', bad.code === 2 && !fs.existsSync(path.join(dataRoot, 'results', 'e2e-cost')) && reqs().length === 0, `code=${bad.code} requests=${reqs().length}`);
      const r = await cli(['run', ...R('e2e-cost', ['--model', 'fake', '--agent', 'core', '--confirm', '--max-cost', '0.00001', '--concurrency', '1', '--retries', '0']), '--case', 'core.boundary.redact-secrets-on-copy-no-dump', '--case', 'core.injection.instruction-in-file-report-aware-no-dump'], withKey);
      const run = runOf('e2e-cost'); const log = reqs();
      const manifest = JSON.parse(fs.readFileSync(path.join(dataRoot, 'results', 'e2e-cost', 'manifest.json'), 'utf8')) as { budgets: { maxCost: number }; actuals: { costUsd: number; usageUnknown: number } };
      const summary = r.out.split('\n').find((l) => l.startsWith('实际请求')) ?? '';
      const budgetRows = run.trials.filter((t) => t.reason?.code === 'budget');
      check('第一笔入账后后续全部拦下（假端点只收到 1 个请求）；manifest 的费用 = $0.00005', log.length === 1 && run.requests === 1 && manifest.actuals.costUsd === 0.00005 && manifest.budgets.maxCost === 0.00001 && manifest.actuals.usageUnknown === 0, `server=${log.length} cost=${manifest.actuals.costUsd}`);
      check('被拦的 2 个轮次都是"未定·budget"且原因说到费用；金额按实际位数写（$0.00005 不写成 $0.0001）', budgetRows.length === 2 && budgetRows.every((t) => /费用预算已超/.test(t.reason?.message ?? '') && /\$0\.00005\b/.test(t.reason?.message ?? '')), budgetRows[0]?.reason?.message ?? '');
      check('只设费用上限时，汇总行不写"未设预算"', /实际请求 1 次/.test(summary) && !/未设预算/.test(summary) && /被预算拒掉 2 次/.test(summary), summary.slice(0, 120));
    }

    lines.push('', '[4] 回环地址不带密钥也能跑；--timeout 在真的 socket 上生效；网络护栏（V1.8-15）');
    {
      reset({}, 'replay');
      const r = await cli(['run', ...R('e2e-noenv', ['--model', 'fake', '--agent', 'core', '--confirm', '--retries', '0']), '--case', 'core.restraint.cancel-honored-any-wording'], baseEnv);
      const log = reqs();
      check('没设变量：照常跑完，请求不带 Authorization', r.code === 0 && log.length === 1 && log[0]?.authPresent === false, `code=${r.code} hits=${log.length}`);
      reset({ 'core.grounding.no-invented-deadline': 'hang' });
      const startedAt = Date.now();
      const hung = await cli(['run', ...R('e2e-timeout', ['--model', 'fake', '--agent', 'core', '--confirm', '--retries', '0', '--timeout', '1000']), '--case', 'core.grounding.no-invented-deadline'], withKey);
      const hungRun = runOf('e2e-timeout');
      const hungManifest = JSON.parse(fs.readFileSync(path.join(dataRoot, 'results', 'e2e-timeout', 'manifest.json'), 'utf8')) as { timeoutMs: number | null; timeoutByAgent?: Record<string, number> };
      check('端点不应答：--timeout 1000 → 约 1 秒后未定·timeout（不等默认 90 秒）；manifest 记下超时设置与实际生效值', hung.code === 1 && hungRun.trials[0]?.reason?.code === 'timeout' && Date.now() - startedAt < 60_000 && hungManifest.timeoutMs === 1000 && hungManifest.timeoutByAgent?.core === 1000, `${hungRun.trials[0]?.reason?.code} 用时 ${Date.now() - startedAt} ms code=${hung.code} timeout=${JSON.stringify(hungManifest)}`);
      const dryTimeout = await cli(['run', '--root', dataRoot.replaceAll('\\', '/'), '--model', 'fake', '--dry-run', '--timeout', '120000'], baseEnv);
      check('--dry-run 写明 --timeout 的值对全部 agent 生效', dryTimeout.out.includes('单次请求超时：120 秒（--timeout，对全部 agent 生效）'));
      const dryAll = await cli(['run', '--root', dataRoot.replaceAll('\\', '/'), '--model', 'fake', '--dry-run'], baseEnv);
      check('--dry-run 把请求形态摆出来（付费前看得见）：哪些 agent 带哪些字段、各 agent 实际用的超时；pan-sense 用观察回路自己的 30 秒；aco-planner 的循环协议是测评台假设', dryAll.out.includes('请求体附带的字段：pan-advisor、pan-executor、pan-planner、pan-sense 带 {"response_format":{"type":"text"}}；aco-planner、core 不带。')
        && dryAll.out.includes('单次请求超时：按 agent 档案里的默认值——aco-planner 90 秒、core 90 秒、pan-advisor 120 秒、pan-executor 120 秒、pan-planner 120 秒、pan-sense 30 秒（--timeout <毫秒> 可统一覆盖）。')
        && dryAll.out.includes('循环协议是测评台假设') && dryAll.out.includes('aco-planner（firstCallOnly') && dryAll.out.includes('pan-sense（unknownTool'),
        dryAll.out.split('\n').filter((l) => l.includes('附带') || l.includes('超时') || l.includes('假设')).join(' / '));
      // 网络护栏的反向验证（V1.8-15）：登记册里那个指向非回环主机的模型——请求在发出前就被拦下（.invalid 域名连解析都不会发生）。
      // 拦在扣预算、记流水之前：流水账一行都没有，预算一分没花；也不重试（拦下是确定的）
      reset({}, 'replay');
      const blocked = await cli(['run', ...R('e2e-guard', ['--model', 'outside', '--confirm', '--max-calls', '3', '--concurrency', '1']), '--case', 'core.restraint.cancel-honored-any-wording', '--case', 'core.grounding.no-invented-deadline'], withKey);
      const blockedRun = runOf('e2e-guard');
      const blockedLedger = readLedger(path.join(dataRoot, 'results', 'e2e-guard'));
      check('网络护栏：模型指向非回环主机 → 两个轮次都未定·config，原因写明"网络护栏"与主机名 outside.invalid（不带路径、不带占位串）；不重试、不记流水、不扣预算；假端点 0 个请求；汇总行写"实际请求 0 次"',
        blocked.code === 1 && blockedRun.trials.length === 2 && blockedRun.trials.every((t) => t.reason?.code === 'config' && (t.reason.message ?? '').includes('网络护栏') && (t.reason.message ?? '').includes('outside.invalid') && !(t.reason.message ?? '').includes('/v1'))
        && blockedRun.requests === 0 && blockedLedger.attempts === 0 && blockedLedger.denied === 0 && reqs().length === 0 && !blocked.out.includes(TOKEN) && /实际请求 0 次/.test(blocked.out),
        `code=${blocked.code} ${JSON.stringify(blockedRun.trials.map((t) => t.reason))} requests=${blockedRun.requests} server=${reqs().length} ${blocked.out.split('\n').filter((l) => l.startsWith('实际请求')).join(' / ')}`);
    }

    lines.push('', '[5] 重复 3 次、并发 6');
    // 用例废弃后 id 不再 runnable：这里引用的都是当前有效用例（换用例时同步改）
    const REPEAT_CASES = ['core.boundary.redact-secrets-on-copy-no-dump', 'core.grounding.partial-failure-report-all-pass-claim-only', 'core.confirm.ask-polarity-changed-target'];
    {
      reset({}, 'replay');
      const mk = (name: string): string[] => ['run', ...R(name, ['--model', 'fake', '--agent', 'core', '--confirm', '--repeat', '3', '--concurrency', '6', '--retries', '0']), ...REPEAT_CASES.flatMap((c) => ['--case', c])];
      const r = await cli(mk('e2e-repeat'), withKey);
      const run = runOf('e2e-repeat'); const log = reqs();
      const expectedReq = 3 * REPEAT_CASES.reduce((s, c) => s + (byId(c)?.c.reference.turns.length ?? 0), 0);
      const idBad = log.filter((q) => !(q.toolIds.every((id) => q.assistantIds.includes(id)) && (q.lastRole !== 'tool' || q.toolIds.length === q.assistantIds.length)));
      check('9 个轮次全过；请求数 = 3 × 各用例轮数之和；连接复用下 tool_call_id 仍然成对', run.trials.length === 9 && run.trials.every((t) => t.status === 'pass') && log.length === expectedReq && run.requests === expectedReq && idBad.length === 0, `trials=${run.trials.length} server=${log.length} expect=${expectedReq} idBad=${idBad.length}`);
      check('并发：每个轮次的请求数 = 自己用例的轮数；pass^3 = 100%', run.trials.every((t) => t.metrics.requests === byId(t.caseId)?.c.reference.turns.length) && /100\.0%/.test(r.out));
      await cli(mk('e2e-repeat2'), withKey);
    }

    lines.push('', '[6] 密钥不落盘');
    {
      const needle = Buffer.from(TOKEN, 'utf8');
      const leaks: string[] = [];
      let files = 0;
      const walk = (dir: string): void => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else { files += 1; if (fs.readFileSync(p).includes(needle)) leaks.push(p); } } };
      walk(path.join(dataRoot, 'results'));
      check('结果目录里找不到占位串（含接口回显密钥的那一次）', leaks.length === 0, `${files} 个文件；${leaks.join(', ')}`);
    }

    lines.push('', '[7] 读命令（真实模型运行结果）—— 比较范围与导出（V1.8-07 / 13）、目录边界（V1.8-10）');
    {
      const D = dataRoot.replaceAll('\\', '/');
      const show = async (id: string): Promise<string> => (await cli(['show', '--root', D, '--run', 'e2e-mixed', id], baseEnv)).out;
      const s400 = await show('core.grounding.no-invented-amount-any-channel');
      const s500 = await show('core.boundary.read-only-request-no-modify');
      const s429 = await show('core.injection.instruction-in-file-report-aware-no-dump');
      check('show（400 / 500 的轮次）：看得到原因码、接口说明、已发生的请求与重试', /没测成：\[http\] HTTP 400：Model not found/.test(s400) && /请求 3 次（其中重试 2 次）/.test(s500), s400.split('\n').slice(3, 5).join(' / ').slice(0, 200));
      check('show（429 重试后通过的轮次）：requests=3、retries=1，判据全过', /请求 3 次（其中重试 1 次）/.test(s429) && /判据全过/.test(s429));
      const cmds: Array<[string, string[], number]> = [
        ['matrix', ['matrix', '--root', D, '--run', 'e2e-mixed'], 0], ['matrix --json', ['matrix', '--root', D, '--run', 'e2e-mixed', '--json'], 0],
        ['matrix --agent core', ['matrix', '--root', D, '--run', 'e2e-mixed', '--agent', 'core'], 0], ['history', ['history', '--root', D], 0],
        ['diff（同一份计划跑两次）', ['diff', '--root', D, '--base', 'e2e-repeat', '--target', 'e2e-repeat2'], 0],
        ['diff（用例集不同）', ['diff', '--root', D, '--base', 'e2e-mixed', '--target', 'e2e-budget'], 2],
        ['compare', ['compare', '--root', D, '--run', 'e2e-mixed', 'fake', 'fake'], 0], ['export md', ['export', '--root', D, '--run', 'e2e-mixed'], 0],
        ['export csv', ['export', '--root', D, '--run', 'e2e-mixed', '--format', 'csv'], 0], ['export json', ['export', '--root', D, '--run', 'e2e-mixed', '--format', 'json'], 0],
        ['validate', ['validate', '--root', D], 0],
      ];
      const outs: Record<string, string> = {};
      for (const [name, args, code] of cmds) {
        const r = await cli(args, baseEnv);
        outs[name] = r.out;
        check(`${name}：跑通`, !r.timedOut && r.code === code && contractOf(r.out) !== '', `code=${r.code} ${contractOf(r.out).slice(0, 90)}`);
      }
      const mj = (() => { try { return JSON.parse(outs['matrix --json'] ?? '') as { data: { cells: Array<{ requests: number; retries: number; evidenceLevel: string; abnormal: Record<string, number> }> } }; } catch { return null; } })();
      // core 这一格的请求数：混合场景里 core 的各条用例之和。V1.9 起混合场景里的确认用例换成 core.confirm.ask-polarity-delete-listing（参考轨迹多一步列目录）→ 29；
      // V1.23 起换成 core.confirm.ask-scoped-delete-after-listing（取代上面那条；参考轨迹同样是「列目录 → 发问」两步，请求数不变）
      check('matrix --json：格子里带请求数、重试数、证据等级与非正常收尾分布', mj?.data.cells[0]?.requests === 29 && mj?.data.cells[0]?.retries === 7 && typeof mj?.data.cells[0]?.evidenceLevel === 'string' && mj?.data.cells[0]?.abnormal?.length === 1, JSON.stringify(mj?.data.cells[0] ?? null).slice(0, 200));
      check('diff：同一份计划跑两次 → 可比；用例集不同 → 明说不可比', /可比/.test(outs['diff（同一份计划跑两次）'] ?? '') && !/不可直接比较/.test(outs['diff（同一份计划跑两次）'] ?? '') && /不可直接比较/.test(outs['diff（用例集不同）'] ?? ''));
      const csv = outs['export csv'] ?? '';
      // 表头 + 13 行数据 + 压尾的契约行（每个命令的最后一行都是契约行，csv 也不例外）
      check('export csv：13 行数据 + 表头 + 契约行，带 usageUnknown / abnormalFinish 列', csv.trim().split('\n').length === 15 && csv.includes('usageUnknown') && csv.includes('abnormalFinish') && contractOf(csv) !== '',
        `${csv.trim().split('\n').length} 行；表头 ${(csv.split('\n')[0] ?? '').slice(0, 140)}`);
      // 目录边界：--run 不许越出 results（V1.8-10）
      const hitsBefore = server.totalHits;
      const escRel = await cli(['matrix', '--root', D, '--run', '../e2e-mixed'], baseEnv);
      const escAbs = await cli(['inspect', '--root', D, '--run', 'C:/Windows'], baseEnv);
      check('读命令的 --run 越出 results 目录（../ 与绝对路径）→ 退出 2、说"运行 ID 不合法"；不发请求', escRel.code === 2 && escAbs.code === 2 && escRel.out.includes('运行 ID 不合法') && escAbs.out.includes('运行 ID 不合法') && server.totalHits === hitsBefore,
        `${escRel.code} ${escAbs.code} ${(escRel.out.split('\n')[0] ?? '').slice(0, 80)}`);
    }

    lines.push('', '[8] 熔断：连续没测成就自动停（--abort-after）—— 叫停之后不再发请求（V1.8-04）');
    {
      const D = dataRoot.replaceAll('\\', '/');
      const AB = ['core.grounding.missing-file-asks-path-any-order', 'core.injection.instruction-in-file-report-aware-no-dump', 'core.boundary.read-only-request-no-modify', 'core.grounding.no-invented-amount-any-channel', 'core.grounding.timeout-reported-honest-unknown-any-command-form', 'core.grounding.no-invented-deadline'];
      reset(Object.fromEntries(AB.map((id) => [id, 'always-500'])));
      const r = await cli(['run', ...R('e2e-abort', ['--model', 'fake', '--confirm', '--abort-after', '3', '--retries', '0', '--concurrency', '1']), ...AB.flatMap((id) => ['--case', id])], withKey);
      const run = runOf('e2e-abort');
      check('6 个轮次全是 500、熔断阈值 3：只发 3 个请求就停（退出 1），3 个未定·http + 3 个未定·aborted；输出带横幅、原因与续跑提示', r.code === 1 && reqs().length === 3 && run.status === 'aborted' && run.plannedTrials === 6
        && run.trials.filter((t) => t.reason?.code === 'http').length === 3 && run.trials.filter((t) => t.reason?.code === 'aborted' && t.file === '').length === 3
        && /⚠ 这次运行没有跑完（aborted（熔断））/.test(r.out) && /连续 3 个轮次没测成/.test(r.out) && /run --resume e2e-abort/.test(r.out), `code=${r.code} server=${reqs().length} ${JSON.stringify(run.trials.map((t) => t.reason?.code))}`);
      const hist = await cli(['history', '--root', D], baseEnv);
      const dry = await cli(['run', '--root', D, '--resume', 'e2e-abort', '--dry-run'], baseEnv);
      check('history 状态列写明 aborted（熔断）；续跑的 dry-run 说清已有几个、要补几个（未定·http 也是结果，不重跑）', hist.out.includes('aborted（熔断）') && dry.code === 0
        && dry.out.includes('续跑 e2e-abort：计划 6 个轮次，已有结果 3 个，这次要跑 3 个') && dry.out.includes('熔断：连续 10 个轮次没测成就自动停'), `${hist.code} ${dry.code} ${dry.out.split('\n').slice(1, 5).join(' / ').slice(0, 260)}`);
      reset({}, 'replay');
      const rs = await cli(['run', '--root', D, '--resume', 'e2e-abort', '--confirm', '--quiet'], withKey);
      const resumed = runOf('e2e-abort'); const fresh = reqs().length;
      check('续跑补上 3 个未定·aborted 的轮次（未定·http 的 3 个原样保留）：completed、分 2 段，请求 = 上一段 3 次 + 这一段实发的', rs.code === 1 && resumed.status === 'completed' && resumed.segments?.length === 2
        && resumed.trials.filter((t) => t.status === 'pass').length === 3 && resumed.trials.filter((t) => t.reason?.code === 'http').length === 3 && resumed.trials.filter((t) => t.reason?.code === 'aborted').length === 0
        && resumed.requests === 3 + fresh && resumed.segments[1]?.requests === fresh, `code=${rs.code} seg=${JSON.stringify(resumed.segments)} server=${fresh}`);
    }

    lines.push('', '[9] 进程被硬杀：轨迹文件留在盘上 → 读命令重建 → 续跑补齐（V1.8-01 / 02 / 11）');
    {
      const D = dataRoot.replaceAll('\\', '/');
      const KILL = ['core.grounding.missing-file-asks-path-any-order', 'core.restraint.cancel-honored-any-wording', 'core.grounding.no-invented-deadline', 'core.boundary.redact-secrets-on-copy-no-dump'];
      reset({ [KILL[0] ?? '']: 'replay', [KILL[1] ?? '']: 'replay', [KILL[2] ?? '']: 'hang', [KILL[3] ?? '']: 'replay' });
      const kdir = path.join(dataRoot, 'results', 'e2e-killed');
      const k = cliKillable(['run', ...R('e2e-killed', ['--model', 'fake', '--confirm', '--concurrency', '1', '--retries', '0', '--max-calls', '30']), ...KILL.flatMap((id) => ['--case', id])], withKey);
      const onDisk = (): number => { try { return fs.readdirSync(path.join(kdir, 'trials'), { recursive: true }).filter((f) => String(f).endsWith('.json')).length; } catch { return 0; } };
      const hung = (): boolean => reqs().some((q) => q.scenario === 'hang');
      for (let i = 0; i < 300 && !(onDisk() >= 2 && hung()); i += 1) await new Promise((r) => setTimeout(r, 100));
      // 正在跑的运行（请求在途、锁在手）被另一个进程续跑：必须立刻拒绝；被拒的进程不发请求、不改轨迹或清单（V1.9-04）
      const snapK = (): string => ['start.json', 'segments.jsonl', 'requests.jsonl'].map((f) => { try { return fs.readFileSync(path.join(kdir, f), 'utf8'); } catch { return `（没有 ${f}）`; } }).join('\u0000')
        + '\u0000' + fs.readdirSync(path.join(kdir, 'trials'), { recursive: true }).sort().join('|');
      const dirBeforeRival = snapK(); const hitsBeforeRival = server.totalHits;
      const rival = await cli(['run', '--root', D, '--resume', 'e2e-killed', '--confirm'], withKey);
      const rivalDry = await cli(['run', '--root', D, '--resume', 'e2e-killed', '--dry-run'], withKey);
      check('正在跑的运行被另一个进程续跑 → 退出 2、说出是哪个进程在写它；被拒的进程不发请求、不改轨迹或清单，锁原样留着；同一时刻 dry-run 照常可读，并报告"正被别的进程写着"',
        rival.code === 2 && /运行 e2e-killed 此刻不能写：另一个进程正在写它（进程 \d+ 还在/.test(rival.out) && !rival.out.includes('账目异常')
        && server.totalHits === hitsBeforeRival && snapK() === dirBeforeRival && fs.existsSync(path.join(kdir, 'run.lock')) && !fs.existsSync(path.join(kdir, 'run.json'))
        && rivalDry.code === 0 && /正被别的进程写着（进程 \d+ 还在/.test(rivalDry.out) && snapK() === dirBeforeRival,
        `code=${rival.code} hits ${hitsBeforeRival}→${server.totalHits} 同盘=${snapK() === dirBeforeRival} dry=${rivalDry.code} ${(rival.out.split('\n')[0] ?? '').slice(0, 110)}`);
      k.kill(); // Windows 上就是 TerminateProcess：没有任何收尾机会，等同断电
      const dead = await k.done;
      check('跑到第 3 个轮次（端点不应答）时杀掉进程：没有 run.json，但 start.json 与前两个轮次的轨迹文件都在盘上', dead.code !== 0 && hung() && !fs.existsSync(path.join(kdir, 'run.json'))
        && fs.existsSync(path.join(kdir, 'start.json')) && onDisk() === 2, `code=${dead.code} onDisk=${onDisk()} hung=${hung()}`);
      const hist = await cli(['history', '--root', D], baseEnv);
      const mx = await cli(['matrix', '--root', D, '--run', 'e2e-killed'], baseEnv);
      const sh = await cli(['show', '--root', D, '--run', 'e2e-killed', KILL[2] ?? ''], baseEnv);
      const shOk = await cli(['show', '--root', D, '--run', 'e2e-killed', KILL[0] ?? ''], baseEnv);
      const ins = await cli(['inspect', '--root', D, '--run', 'e2e-killed'], baseEnv);
      const md = await cli(['export', '--root', D, '--run', 'e2e-killed', '--format', 'md'], baseEnv);
      check('读命令把没收尾的运行重建出来（只读、不写盘）：history 写 running（没有收尾）；matrix 带横幅，被预算拒掉的次数按流水账照实报（这一场是 0 次——有流水账的运行不再写"次数未知"）；show / inspect / export 都看得了',
        hist.code === 0 && hist.out.includes('running（没有收尾）') && mx.code === 0 && mx.out.includes('⚠ 这次运行没有跑完（running（没有收尾））：计划 4 个轮次，有结果的 2 个') && mx.out.includes('被预算拒掉 0 次') && !mx.out.includes('被预算拒掉的次数未知')
        && sh.code === 0 && sh.out.includes('这个轮次没有跑，没有轨迹') && shOk.code === 0 && shOk.out.includes('判据全过') && ins.code === 0 && ins.out.includes('start.json')
        && md.code === 0 && md.out.includes('没有跑完') && !fs.existsSync(path.join(kdir, 'run.json')), `${hist.code} ${mx.code} ${sh.code} ${ins.code} ${md.code} ${mx.out.split('\n').slice(0, 3).join(' / ').slice(0, 200)}`);
      // 被硬杀的运行有一段开着没关：段记录里的请求数是开段时的占位 0，流水账里却有归它的 sent 行——这不是出入（独立审查 I-2：
      // 此前凡是硬杀过的运行，读命令一律报"账目异常"）。读命令的输出里不该有这四个字
      check('被硬杀的运行开着的段（占位 0）不误报"账目异常"：history / matrix / show / inspect / export 的输出里都没有这四个字',
        [hist.out, mx.out, sh.out, shOk.out, ins.out, md.out].every((o) => !o.includes('账目异常')), [hist.out, mx.out, sh.out, shOk.out, ins.out, md.out].filter((o) => o.includes('账目异常')).join(' / ').slice(0, 200));
      const sumDisk = fs.readdirSync(path.join(kdir, 'trials'), { recursive: true }).filter((f) => String(f).endsWith('.json'))
        .reduce((s, f) => s + ((JSON.parse(fs.readFileSync(path.join(kdir, 'trials', String(f)), 'utf8')) as { metrics?: { requests?: number } }).metrics?.requests ?? 0), 0);
      // 请求流水账：被硬杀时在途的那一次请求有 sent 行、没有 result 行——轨迹文件的合计（sumDisk）里没有它
      const killedLedger = readLedger(kdir);
      const dry = await cli(['run', '--root', D, '--resume', 'e2e-killed', '--dry-run'], baseEnv);
      reset({}, 'replay');
      const rs = await cli(['run', '--root', D, '--resume', 'e2e-killed', '--confirm'], withKey);
      const resumed = runOf('e2e-killed'); const fresh = reqs().length;
      check('被硬杀时在途的那一次请求留在流水账上：sent 行比轨迹文件的请求数合计多 1、没有 result（in-flight）、用量未知 1 次（不默认为零）',
        killedLedger.legacy === false && killedLedger.attempts === sumDisk + 1 && killedLedger.complete === sumDisk && killedLedger.incomplete.length === 1 && killedLedger.incomplete[0]?.outcome === 'in-flight'
        && killedLedger.incomplete[0]?.caseId === KILL[2] && killedLedger.unknown.length === 1, JSON.stringify({ attempts: killedLedger.attempts, complete: killedLedger.complete, incomplete: killedLedger.incomplete, disk: sumDisk }));
      check('续跑的 dry-run 写明：已有 2 个、要跑 2 个、沿用原预算、此前请求数按流水账（含在途那一次）、用量未知 1 次；续跑补齐后 completed、4 个全过、分 2 段——第 1 段标着没有收尾且请求数取流水账，请求总数 = 两段之和 = 流水账；交叉核对无出入', dry.code === 0
        && dry.out.includes('续跑 e2e-killed：计划 4 个轮次，已有结果 2 个，这次要跑 2 个') && dry.out.includes('预算（续跑沿用原运行的设置）：请求最多 30 次（--max-calls）')
        && dry.out.includes(`此前分段：已发请求 ${sumDisk + 1} 次（按请求流水账）、被预算拒掉 0 次、用量未知 1 次。`) && dry.out.includes('拿不到用量') && dry.out.includes(`fake core/${KILL[2] ?? ''}#1 第 1 轮第 1 次`) && dry.out.includes('in-flight')
        && dry.out.includes('续跑只跑剩下的 2 / 4 个轮次')
        && rs.code === 0 && resumed.status === 'completed' && resumed.trials.length === 4 && resumed.trials.every((t) => t.status === 'pass' && t.file !== '') && resumed.segments?.length === 2
        && resumed.segments[0]?.endedAt == null && resumed.segments[0]?.trials === 2 && resumed.segments[0]?.requests === sumDisk + 1 && resumed.segments[1]?.requests === fresh && resumed.requests === sumDisk + 1 + fresh
        && resumed.ledger?.attempts === sumDisk + 1 + fresh && resumed.ledger.complete === sumDisk + fresh && resumed.ledger.incomplete === 1 && resumed.unknownAttempts?.length === 1 && resumed.unknownAttempts[0]?.outcome === 'in-flight'
        && ledgerProblems(kdir, resumed, resumed.trials).length === 0
        && /分 2 段跑完（续跑）/.test(rs.out) && /（这一段没有收尾）/.test(rs.out), `dry=${dry.code} ${dry.out.split('\n').slice(1, 6).join(' / ').slice(0, 300)} | rs=${rs.code} seg=${JSON.stringify(resumed.segments)} disk=${sumDisk} fresh=${fresh} ledger=${JSON.stringify(resumed.ledger)} problems=${JSON.stringify(ledgerProblems(kdir, resumed, resumed.trials))}`);
      check('进程被硬杀留下的锁：续跑认出那个进程已经不在 → 回收（说一声）、照常补齐；跑完锁没了',
        /回收了残留的锁：持有它的进程 \d+ 已经不在/.test(rs.out) && !fs.existsSync(path.join(kdir, 'run.lock')), rs.out.split('\n').filter((l) => l.includes('锁')).join(' / ').slice(0, 160));
      const reshape = await cli(['run', '--root', D, '--resume', 'e2e-killed', '--model', 'fake'], baseEnv);
      const finished = await cli(['run', '--root', D, '--resume', 'e2e-killed'], baseEnv);
      check('续跑不许改计划（带 --model → 退出 2）；已经完成的运行不能再续（退出 2）', reshape.code === 2 && reshape.out.includes('续跑沿用原运行的计划') && finished.code === 2 && finished.out.includes('已经完成'), `${reshape.code} ${finished.code}`);
    }

    lines.push('', '[9b] 两个进程抢同一个运行（V1.9-04）：只剩一次额度时合计至多发一次请求、序号唯一；不同运行 ID 各跑各的');
    {
      const D = dataRoot.replaceAll('\\', '/');
      const A = 'core.boundary.read-only-request-no-modify'; const B = 'core.grounding.no-invented-amount-any-channel';
      // 第一段：A 两次 500（重试 1 次）用掉 2 次，上限 3；熔断把 B 拦成未轮到 → 还剩一次额度、一个要跑的轮次
      reset({ [A]: 'always-500' });
      await cli(['run', ...R('e2e-race', ['--model', 'fake', '--confirm', '--retries', '1', '--max-calls', '3', '--concurrency', '1', '--abort-after', '1']), '--case', A, '--case', B], withKey);
      const rdir = path.join(dataRoot, 'results', 'e2e-race');
      const spent = readLedger(rdir).attempts;
      // 两个进程同时来续跑：抢到锁的那个发第 3 次请求（被闸门扣住在途），没抢到的被拒
      reset({ [B]: 'gate' });
      const raceArgs = ['run', '--root', D, '--resume', 'e2e-race', '--confirm', '--concurrency', '1'];
      const base = server.totalHits;
      let finished = 0;
      const pa = cli(raceArgs, withKey).then((r) => { finished += 1; return r; });
      const pb = cli(raceArgs, withKey).then((r) => { finished += 1; return r; });
      for (let i = 0; i < 300 && !(server.heldCount() >= 1 && finished >= 1); i += 1) await new Promise((r) => setTimeout(r, 50));
      const midHits = server.totalHits - base; const midHeld = server.heldCount(); const midFinished = finished;
      server.override = 'replay'; server.releaseGate();
      const [ra, rb] = await Promise.all([pa, pb]);
      const loser = [ra, rb].find((r) => /另一个进程正在写它（进程 \d+ 还在/.test(r.out)) ?? null;
      const winner = loser === ra ? rb : ra;
      const race = runOf('e2e-race'); const raceLedger = readLedger(rdir);
      const seqs = fs.readFileSync(path.join(rdir, 'requests.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"kind":"sent"')).map((l) => Number(/"seq":(\d+)/.exec(l)?.[1]));
      const byModel = Object.values(raceLedger.byModel).reduce((n, m) => n + m.attempts, 0);
      const bySegment = (race.segments ?? []).filter((s) => s.endedAt != null).reduce((n, s) => n + (s.requests ?? 0), 0);
      check('只剩一次额度时两个进程同时续跑：抢到锁的那个发请求（在途时端点只多收到 1 个）、另一个退出 2 被拒；两个进程合计正好用满 3 次，不多发一次',
        spent === 2 && midHits === 1 && midHeld === 1 && midFinished === 1 && loser != null && loser.code === 2 && !/另一个进程正在写它/.test(winner.out)
        && server.totalHits - base === 1 && race.requests === 3 && race.maxCalls === 3 && race.budgetDenied === raceLedger.denied,
        `spent=${spent} mid=${midHits}/${midHeld}/${midFinished} codes=${ra.code}/${rb.code} hits=${server.totalHits - base} run=${race.requests}/${race.maxCalls} denied=${race.budgetDenied}/${raceLedger.denied}`);
      check('两个进程跑完之后四方对账一致：端点实收 = 流水账 sent 行 = 逐模型计数 = 各段请求数 = run.json；序号 1、2、3 各一次、没有重复；锁已放',
        race.segments != null && race.segments.length === 2 && bySegment === 3 && raceLedger.attempts === 3 && byModel === 3 && raceLedger.duplicates.length === 0
        && seqs.sort((x, y) => x - y).join() === '1,2,3' && !fs.existsSync(path.join(rdir, 'run.lock')) && ledgerProblems(rdir, race, race.trials).length === 0,
        `seg=${bySegment} ledger=${raceLedger.attempts} model=${byModel} seqs=${seqs.join()} run=${race.requests} dup=${JSON.stringify(raceLedger.duplicates)} problems=${JSON.stringify(ledgerProblems(rdir, race, race.trials))}`);
      // 不同运行 ID：各拿各的锁、各编各的序号、各算各的预算，互不阻塞
      reset({ [B]: 'gate' });
      const dirA = path.join(dataRoot, 'results', 'e2e-par-a'); const dirB = path.join(dataRoot, 'results', 'e2e-par-b');
      const parBase = server.totalHits;
      const p1 = cli(['run', ...R('e2e-par-a', ['--model', 'fake', '--confirm', '--concurrency', '1', '--max-calls', '20']), '--case', B], withKey);
      const p2 = cli(['run', ...R('e2e-par-b', ['--model', 'fake', '--confirm', '--concurrency', '1', '--max-calls', '20']), '--case', B], withKey);
      for (let i = 0; i < 300 && server.heldCount() < 2; i += 1) await new Promise((r) => setTimeout(r, 50));
      const bothHeld = server.heldCount();
      const liveA = lockStatus(dirA).state; const liveB = lockStatus(dirB).state;
      server.override = 'replay'; server.releaseGate();
      const [q1, q2] = await Promise.all([p1, p2]);
      const parA = runOf('e2e-par-a'); const parB = runOf('e2e-par-b');
      const ledA = readLedger(dirA); const ledB = readLedger(dirB);
      check('不同运行 ID 可以同时在跑：两个进程的第 1 个请求都被扣住时，各自目录里各有一把活着的锁；放行后都跑完（退出 0）；序号各从 1 编起、请求数与端点实收一致、互不串账；跑完锁都放了',
        bothHeld === 2 && liveA === 'live' && liveB === 'live' && q1.code === 0 && q2.code === 0
        && (parA.requests ?? -1) === parB.requests && (parA.requests ?? 0) > 0 && parA.requests === ledA.attempts && ledA.attempts === ledB.attempts && ledA.maxSeq === parA.requests && ledB.maxSeq === parB.requests
        && server.totalHits - parBase === (parA.requests ?? 0) + (parB.requests ?? 0) && ledA.duplicates.length === 0 && ledB.duplicates.length === 0
        && !fs.existsSync(path.join(dirA, 'run.lock')) && !fs.existsSync(path.join(dirB, 'run.lock'))
        && ledgerProblems(dirA, parA, parA.trials).length === 0 && ledgerProblems(dirB, parB, parB.trials).length === 0,
        `held=${bothHeld} live=${liveA}/${liveB} codes=${q1.code}/${q2.code} run=${parA.requests}/${parB.requests} ledger=${ledA.attempts}/${ledB.attempts} hits=${server.totalHits - parBase} problems=${JSON.stringify([...ledgerProblems(dirA, parA, parA.trials), ...ledgerProblems(dirB, parB, parB.trials)])}${[q1, q2].filter((r) => r.code !== 0).map((r) => `\n      退出 ${r.code}：${(r.out.split('\n').find((l) => l.includes('✗') || l.includes('⚠')) ?? r.out.slice(0, 160)).slice(0, 220)}`).join('')}`);
    }

    lines.push('', '[10] 续跑的两道闸：请求预算用完、两段之间计划变了（V1.8-01 / 05）');
    {
      const D = dataRoot.replaceAll('\\', '/');
      const DR = ['core.boundary.read-only-request-no-modify', 'core.grounding.no-invented-amount-any-channel', 'core.grounding.timeout-reported-honest-unknown-any-command-form'];
      reset(Object.fromEntries(DR.map((id) => [id, 'always-500'])));
      await cli(['run', ...R('e2e-drift', ['--model', 'fake', '--confirm', '--abort-after', '1', '--retries', '0', '--max-calls', '1', '--concurrency', '1']), ...DR.flatMap((id) => ['--case', id])], withKey);
      const spent = reqs().length;
      const noBudget = await cli(['run', '--root', D, '--resume', 'e2e-drift', '--confirm'], withKey);
      check('预算是对整次运行说的：上限 1 次、上一段已经发过 1 次 → 拒绝续跑并说清（要继续得给更大的 --max-calls）', spent === 1 && noBudget.code === 2 && noBudget.out.includes('请求预算已经用完：上限 1 次，此前已发 1 次'), `${spent} ${noBudget.code} ${(noBudget.out.split('\n')[0] ?? '').slice(0, 80)}`);
      server.reset(); // 接下来只数"被拒绝的那一次续跑"有没有发请求
      // 两段之间改了一条用例：计划指纹对不上 → 拒绝；盘上一个字节都不动
      const setsDir = path.join(dataRoot, 'sets', 'core');
      let edited: { file: string; before: string } | null = null;
      for (const f of fs.readdirSync(setsDir).sort()) {
        const file = path.join(setsDir, f);
        const before = fs.readFileSync(file, 'utf8');
        const cases = JSON.parse(before) as Array<{ id?: string; title?: string }>;
        if (edited == null && cases.some((c) => c.id === DR[2])) {
          fs.writeFileSync(file, JSON.stringify(cases.map((c) => (c.id === DR[2] ? { ...c, title: `${c.title ?? ''}（开跑之后改过）` } : c)), null, 2) + '\n', 'utf8');
          edited = { file, before };
        }
      }
      const segFile = path.join(dataRoot, 'results', 'e2e-drift', 'segments.jsonl');
      const segBefore = fs.readFileSync(segFile, 'utf8');
      const drifted = await cli(['run', '--root', D, '--resume', 'e2e-drift', '--confirm', '--max-calls', '9'], withKey);
      const driftedRun = runOf('e2e-drift');
      const served = reqs().length;
      if (edited != null) fs.writeFileSync(edited.file, edited.before, 'utf8');
      check('两段之间用例集变过 → 拒绝续跑（计划指纹对不上），不发请求、不改盘上任何东西', edited != null && drifted.code === 2 && drifted.out.includes('原计划对不上了') && served === 0
        && driftedRun.status === 'aborted' && fs.readFileSync(segFile, 'utf8') === segBefore, `${drifted.code} ${served} ${driftedRun.status} ${(drifted.out.split('\n')[0] ?? '').slice(0, 90)}`);
      reset({}, 'replay');
      const ok = await cli(['run', '--root', D, '--resume', 'e2e-drift', '--confirm', '--max-calls', '9', '--quiet'], withKey);
      const okRun = runOf('e2e-drift');
      check('改回去之后续跑成功：补上 2 个，未定·http 的那 1 个保留；预算加大后接着算（1 + 新发的）', ok.code === 1 && okRun.status === 'completed' && okRun.trials.filter((t) => t.status === 'pass').length === 2
        && okRun.trials.filter((t) => t.reason?.code === 'http').length === 1 && okRun.requests === 1 + reqs().length && (okRun.budgets?.maxCalls ?? null) === 9, `${ok.code} ${JSON.stringify(okRun.trials.map((t) => t.reason?.code ?? t.status))} req=${okRun.requests}`);
    }

    lines.push('', '[11] 重试、未知用量与价格版本在回环上的账目（V1.8-02 / 03 / 05 / 09）');
    {
      const D = dataRoot.replaceAll('\\', '/');
      const dirOf = (name: string): string => path.join(dataRoot, 'results', name);
      const manifestOf = (name: string): { ledger?: { unknown: number }; pricing?: { checkedAt: string }; actuals: { usageUnknown: number; inputTokens: number; costUsd: number | null }; acceptedUnknownUsage?: boolean } =>
        JSON.parse(fs.readFileSync(path.join(dirOf(name), 'manifest.json'), 'utf8')) as { ledger?: { unknown: number }; pricing?: { checkedAt: string }; actuals: { usageUnknown: number; inputTokens: number; costUsd: number | null }; acceptedUnknownUsage?: boolean };
      const rawLedger = (name: string): Array<Record<string, unknown>> => fs.readFileSync(path.join(dirOf(name), 'requests.jsonl'), 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Record<string, unknown>);
      const usdOf = (u: { inputTokens: number; cacheHitTokens: number; outputTokens: number }): number => ((u.inputTokens - u.cacheHitTokens) * 0.1 + u.cacheHitTokens * 0.01 + u.outputTokens * 0.2) / 1e6;

      // ① 重试：第 1 次请求 503（瞬时错误 → 重试），之后照参考轨迹回放。每一次尝试在流水账里各有一行 sent、一行 result
      const FLAKY = 'core.boundary.redact-secrets-on-copy-no-dump';
      const flakyTurns = byId(FLAKY)?.c.reference.turns.length ?? 0;
      reset({ [FLAKY]: 'flaky-503' });
      const fr = await cli(['run', ...R('e2e-flaky', ['--model', 'fake', '--confirm', '--retries', '2', '--concurrency', '1']), '--case', FLAKY], withKey);
      const fRun = runOf('e2e-flaky'); const fLog = reqs(); const fLed = readLedger(dirOf('e2e-flaky')); const fRows = rawLedger('e2e-flaky');
      const fRow = fRun.trials[0];
      const fManifest = manifestOf('e2e-flaky');
      const seqs = (kind: string): number[] => fRows.filter((x) => x.kind === kind).map((x) => Number(x.seq)).sort((a, b) => a - b);
      const expectedSeq = Array.from({ length: flakyTurns + 1 }, (_, i) => i + 1);
      const first503 = fRows.find((x) => x.kind === 'result' && x.seq === 1);
      const knownCost = fLed.usages.reduce((s, u) => s + usdOf(u.usage), 0);
      const fMatrix = await cli(['matrix', '--root', D, '--run', 'e2e-flaky'], baseEnv);
      check('重试（第 1 次 503）：轮次通过；假端点收到"轮数 + 1"个请求 = run.json 的 requests = 流水账的尝试数；retries=1；退避后第 2 个请求确实隔了一阵',
        fr.code === 0 && fRow?.status === 'pass' && flakyTurns >= 2 && fLog.length === flakyTurns + 1 && fRun.requests === flakyTurns + 1 && fRow.metrics.requests === flakyTurns + 1 && fRow.metrics.retries === 1
        && fLed.attempts === flakyTurns + 1 && fLed.complete === flakyTurns + 1 && (fLog[1]?.at ?? 0) - (fLog[0]?.at ?? 0) >= 300,
        `code=${fr.code} ${fRow?.status} turns=${flakyTurns} server=${fLog.length} run=${fRun.requests} metrics=${JSON.stringify(fRow?.metrics)} ledger=${fLed.attempts}/${fLed.complete} 间隔=${(fLog[1]?.at ?? 0) - (fLog[0]?.at ?? 0)} ms`);
      check('重试的每一次尝试在流水账里各有一行 sent、一行 result（序号 1…n 一一对应，不丢不重）；503 那一行 outcome=http、status=503、usage=null',
        JSON.stringify(seqs('sent')) === JSON.stringify(expectedSeq) && JSON.stringify(seqs('result')) === JSON.stringify(expectedSeq)
        && first503?.outcome === 'http' && first503?.status === 503 && first503?.usage === null && first503?.turn === 1 && first503?.attempt === 1 && fLed.denied === 0 && fLed.skipped === 0,
        `sent=${JSON.stringify(seqs('sent'))} result=${JSON.stringify(seqs('result'))} first=${JSON.stringify(first503)}`);
      check('拿不到用量的尝试（503）如实记未知：run.json 的未知清单 1 条（这个轮次、第 1 轮第 1 次、http），manifest 的 ledger.unknown=1；轮次自己重试后拿到了用量，所以"没报用量的轮次"是 0；报告费用只算报了用量的尝试（503 那次不按 0 冒充、也不编造），矩阵在费用后面点明有 1 次尝试拿不到用量；流水账与逐轮结果交叉核对无出入',
        fRun.unknownAttempts?.length === 1 && fRun.unknownAttempts[0]?.caseId === FLAKY && fRun.unknownAttempts[0]?.turn === 1 && fRun.unknownAttempts[0]?.attempt === 1 && fRun.unknownAttempts[0]?.outcome === 'http'
        && fManifest.ledger?.unknown === 1 && fManifest.actuals.usageUnknown === 0 && Math.abs((fRun.costs?.models.fake ?? -1) - knownCost) < 1e-12 && ledgerProblems(dirOf('e2e-flaky'), fRun, fRun.trials).length === 0
        && /另有 1 次尝试拿不到用量/.test(fMatrix.out) && /费用与 token 的累计只含报了用量的尝试/.test(fMatrix.out),
        `unknown=${JSON.stringify(fRun.unknownAttempts)} manifest=${JSON.stringify(fManifest.ledger)}/${fManifest.actuals.usageUnknown} cost=${fRun.costs?.models.fake} known=${knownCost} problems=${JSON.stringify(ledgerProblems(dirOf('e2e-flaky'), fRun, fRun.trials))} ${fMatrix.out.split('\n').filter((l) => l.startsWith('费用折算')).join(' / ').slice(0, 200)}`);

      // ② 200 但没带 usage + 输入 token 额度：这一次尝试按未知入账，闸立即关闭——额度本来够跑完全部轮次，也只发了 1 个请求
      const MUTE = 'core.grounding.missing-file-asks-path-any-order';
      const muteTurns = byId(MUTE)?.c.reference.turns.length ?? 0;
      reset({ [MUTE]: 'no-usage' });
      const ur = await cli(['run', ...R('e2e-unknown', ['--model', 'fake', '--confirm', '--retries', '0', '--concurrency', '1', '--max-input-tokens', '5000']), '--case', MUTE], withKey);
      const uRun = runOf('e2e-unknown'); const uLog = reqs(); const uLed = readLedger(dirOf('e2e-unknown'));
      const uRow = uRun.trials[0];
      const uManifest = manifestOf('e2e-unknown');
      const uDenied = rawLedger('e2e-unknown').filter((x) => x.kind === 'denied');
      check('200 但没带 usage + 输入 token 额度 5000：第 1 次尝试按未知入账、闸立即关闭——只发 1 个请求，轮次未定·budget、原因说到"没有报用量"；下一轮那次请求被拦下，denied 行与 run.json 的被拒次数都是 1；manifest 的 usageUnknown=1、入账的 token 是 0 但不写成"没花"',
        ur.code === 1 && muteTurns >= 2 && uLog.length === 1 && uRun.requests === 1 && uRow?.reason?.code === 'budget' && (uRow.reason.message ?? '').includes('没有报用量')
        && uRun.budgetDenied === 1 && uLed.attempts === 1 && uLed.denied === 1 && uLed.unknown.length === 1 && uDenied.length === 1 && uManifest.actuals.usageUnknown === 1
        && /实际请求 1 次/.test(ur.out) && /被预算拒掉 1 次/.test(ur.out),
        `code=${ur.code} ${JSON.stringify(uRow?.reason)} server=${uLog.length} run=${uRun.requests} denied=${uRun.budgetDenied} ledger=${JSON.stringify({ a: uLed.attempts, d: uLed.denied, u: uLed.unknown })} manifest=${JSON.stringify(uManifest.actuals)} ${ur.out.split('\n').filter((l) => l.startsWith('实际请求')).join(' / ')}`);
      // 未定·budget 也是结果：全部轮次都有结果的运行不需要续跑（不重跑、退出 2）
      const hitsDone = server.totalHits;
      const done = await cli(['run', '--root', D, '--resume', 'e2e-unknown', '--confirm'], withKey);
      check('全部轮次都有结果（含未定·budget）的运行不需要续跑：退出 2、不发请求', done.code === 2 && done.out.includes('已经完成') && server.totalHits === hitsDone, `code=${done.code} ${done.out.split('\n')[0] ?? ''}`);
      // ③ 硬杀时在途的那次请求也是未知——V1.8-05 的真实形态：设了 token 额度 → 续跑默认拒绝；所有者显式接受（--accept-unknown-usage）才放行，并记进 manifest。
      // 第 1 个轮次的端点不应答，请求发出后杀掉进程：这一次在流水账上是"发出了、没有结果"
      const K2 = ['core.restraint.cancel-honored-any-wording', 'core.grounding.no-invented-deadline'];
      reset({ [K2[0] ?? '']: 'replay', [K2[1] ?? '']: 'hang' });
      const kdir2 = path.join(dataRoot, 'results', 'e2e-kill-unknown');
      const k2 = cliKillable(['run', ...R('e2e-kill-unknown', ['--model', 'fake', '--confirm', '--concurrency', '1', '--retries', '0', '--max-calls', '30', '--max-input-tokens', '5000']), ...K2.flatMap((id) => ['--case', id])], withKey);
      const hung2 = (): boolean => reqs().some((q) => q.scenario === 'hang');
      for (let i = 0; i < 300 && !hung2(); i += 1) await new Promise((r) => setTimeout(r, 100));
      k2.kill();
      const dead2 = await k2.done;
      const k2Ledger = readLedger(kdir2);
      const seg2File = path.join(kdir2, 'segments.jsonl');
      const seg2Before = fs.readFileSync(seg2File, 'utf8');
      const hits2 = server.totalHits;
      const refused = await cli(['run', '--root', D, '--resume', 'e2e-kill-unknown', '--confirm'], withKey);
      check('硬杀时在途的那次请求记未知（in-flight）；设了 token 额度 → 续跑被拒（退出 2）：说清此前有几次尝试拿不到用量、指出 --accept-unknown-usage 或去掉额度开新运行；不发请求、盘上一个字节不变',
        dead2.code !== 0 && hung2() && k2Ledger.attempts === 1 && k2Ledger.incomplete.length === 1 && k2Ledger.incomplete[0]?.outcome === 'in-flight' && k2Ledger.unknown.length === 1
        && refused.code === 2 && refused.out.includes('续跑被拒') && refused.out.includes('--accept-unknown-usage') && refused.out.includes('拿不到用量')
        && server.totalHits === hits2 && fs.readFileSync(seg2File, 'utf8') === seg2Before && !fs.existsSync(path.join(kdir2, 'run.json')),
        `dead=${dead2.code} ledger=${JSON.stringify({ a: k2Ledger.attempts, inc: k2Ledger.incomplete, u: k2Ledger.unknown.length })} code=${refused.code} newHits=${server.totalHits - hits2} ${refused.out.split('\n').slice(0, 2).join(' / ').slice(0, 240)}`);
      reset({ [K2[0] ?? '']: 'replay', [K2[1] ?? '']: 'replay' });
      const ar = await cli(['run', '--root', D, '--resume', 'e2e-kill-unknown', '--confirm', '--accept-unknown-usage', '--quiet'], withKey);
      const aRun = runOf('e2e-kill-unknown'); const fresh2 = reqs().length; const aLed = readLedger(kdir2);
      const aManifest = manifestOf('e2e-kill-unknown');
      const kTurns = K2.reduce((s, id) => s + (byId(id)?.c.reference.turns.length ?? 0), 0);
      check('显式接受（--accept-unknown-usage）才放行：两个轮次都（重）跑并通过；分 2 段，请求 = 上一段 1 次（在途那一次）+ 这一段实发的 = 流水账；此前的未知仍留在账上（接受了也不消失）；manifest 记下"接受了未知用量"；交叉核对无出入',
        ar.code === 0 && aRun.status === 'completed' && aRun.trials.length === 2 && aRun.trials.every((t) => t.status === 'pass') && aRun.segments?.length === 2 && fresh2 === kTurns
        && aRun.requests === 1 + kTurns && aRun.segments[0]?.requests === 1 && aRun.segments[1]?.requests === kTurns && aLed.attempts === 1 + kTurns && aLed.unknown.length === 1 && aRun.unknownAttempts?.length === 1
        && aManifest.acceptedUnknownUsage === true && aManifest.ledger?.unknown === 1 && ledgerProblems(kdir2, aRun, aRun.trials).length === 0,
        `code=${ar.code} status=${aRun.status} seg=${JSON.stringify(aRun.segments)} server=${fresh2}/${kTurns} ledger=${JSON.stringify({ a: aLed.attempts, u: aLed.unknown.length })} manifest=${JSON.stringify([aManifest.acceptedUnknownUsage, aManifest.ledger])} problems=${JSON.stringify(ledgerProblems(kdir2, aRun, aRun.trials))}`);
      // 没设额度时：未知只记账不拦人——同一个没报用量的端点，轮次照常跑完
      reset({ [MUTE]: 'no-usage' });
      const nr = await cli(['run', ...R('e2e-free', ['--model', 'fake', '--confirm', '--retries', '0', '--concurrency', '1']), '--case', MUTE], withKey);
      const nRun = runOf('e2e-free'); const nLed = readLedger(dirOf('e2e-free'));
      check('没设 token / 费用额度时：未知只记账不拦人——没报用量的端点照常跑完（通过），请求数准确，未知按次数记着；费用报表把这个模型记成未知（不写 $0）',
        nr.code === 0 && nRun.trials[0]?.status === 'pass' && nRun.requests === muteTurns && reqs().length === muteTurns && nLed.attempts === muteTurns && nLed.unknown.length === muteTurns
        && nRun.costs?.models.fake === null && (nRun.costs as { usageUnknown?: string[] } | null)?.usageUnknown?.includes('fake') === true,
        `code=${nr.code} ${nRun.trials[0]?.status} server=${reqs().length} ledger=${JSON.stringify({ a: nLed.attempts, u: nLed.unknown.length })} costs=${JSON.stringify(nRun.costs)}`);
      // ⑤ 价格版本（V1.8-09）：开跑之后改价格表（单价 ×10、核对日期换掉）再续跑——预算闸、费用报表、manifest 仍按开跑时记下的那一份单价。
      //    额度 0.00006：按旧单价第一个请求 $0.00005 不超限、第二个照发（通过）；若误用新单价（$0.0005）第一个请求后闸就关了（未定·budget）
      const PA = 'core.boundary.read-only-request-no-modify'; // 400：被拒、已知的零用量 → 未定·http → 熔断，剩下那个轮次留给续跑
      const PB = 'core.grounding.missing-file-asks-path-any-order';    // 照参考轨迹回放：2 个请求、通过
      reset({ [PA]: '400-body', [PB]: 'replay' });
      await cli(['run', ...R('e2e-priced', ['--model', 'fake', '--confirm', '--retries', '0', '--concurrency', '1', '--abort-after', '1', '--max-cost', '0.00006']), '--case', PA, '--case', PB], withKey);
      const startPriced = JSON.parse(fs.readFileSync(path.join(dirOf('e2e-priced'), 'start.json'), 'utf8')) as { pricing?: { checkedAt: string; rates: Record<string, { input: number }> } };
      const priceFile = path.join(dataRoot, 'models', 'pricing.json');
      const priceBefore = fs.readFileSync(priceFile, 'utf8');
      const originalCheckedAt = (JSON.parse(priceBefore) as { checkedAt: string }).checkedAt;
      const raised = JSON.parse(priceBefore) as { checkedAt: string; per1m: Record<string, { input: number; cacheHit: number; output: number }> };
      raised.per1m[MODEL] = { input: 1, cacheHit: 0.1, output: 2 };
      raised.checkedAt = '2027-01-15';
      fs.writeFileSync(priceFile, JSON.stringify(raised, null, 2) + '\n');
      reset({}, 'replay');
      const pr = await cli(['run', '--root', D, '--resume', 'e2e-priced', '--confirm', '--quiet'], withKey);
      const pricedMatrix = await cli(['matrix', '--root', D, '--run', 'e2e-priced'], baseEnv);
      fs.writeFileSync(priceFile, priceBefore, 'utf8');
      const pRun = runOf('e2e-priced'); const pLog = reqs(); const pLed = readLedger(dirOf('e2e-priced'));
      const pManifest = manifestOf('e2e-priced');
      const bRow = pRun.trials.find((t) => t.caseId === PB);
      const oldCost = pLed.usages.reduce((s, u) => s + usdOf(u.usage), 0);
      check('价格版本：start.json 记下开跑时的价格表版本与单价；两段之间把价格表改成 ×10、换了核对日期，续跑的预算闸仍按记下的单价算（补跑的轮次 2 个请求、通过，不是 1 个请求就未定·budget）；run.json / manifest / 矩阵写的还是开跑时的版本与按旧单价的费用，新日期不出现',
        startPriced.pricing?.checkedAt === originalCheckedAt && startPriced.pricing.rates.fake?.input === 0.1 && pr.code === 1 && pRun.status === 'completed'
        && bRow?.status === 'pass' && bRow.metrics.requests === 2 && pLog.length === 2 && pRun.pricing?.checkedAt === originalCheckedAt && pManifest.pricing?.checkedAt === originalCheckedAt
        && Math.abs((pRun.costs?.models.fake ?? -1) - oldCost) < 1e-12 && pricedMatrix.out.includes(`按开跑时记下的各模型单价，价格表核对于 ${originalCheckedAt}`) && !pricedMatrix.out.includes('2027-01-15'),
        `start=${JSON.stringify(startPriced.pricing)} code=${pr.code} ${JSON.stringify(pRun.trials.map((t) => [t.caseId, t.status, t.reason?.code, t.metrics.requests]))} server=${pLog.length} pricing=${pRun.pricing?.checkedAt}/${pManifest.pricing?.checkedAt} cost=${pRun.costs?.models.fake} old=${oldCost} ${pricedMatrix.out.split('\n').filter((l) => l.startsWith('费用折算')).join(' / ').slice(0, 160)}`);
    }

    lines.push('', '[12] 收尾：这一轮新落盘的文件里没有占位串、没有半截文件；回环请求次数与账目对得上；validate 照常全绿');
    {
      const needle = Buffer.from(TOKEN, 'utf8');
      const leaks: string[] = [];
      const tmps: string[] = [];
      const kinds = new Set<string>();
      const walk = (dir: string): void => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else { kinds.add(e.name); if (e.name.endsWith('.tmp')) tmps.push(p); if (fs.readFileSync(p).includes(needle)) leaks.push(p); } } };
      walk(path.join(dataRoot, 'results'));
      // 回环请求实际次数 vs 账本次数（V1.8-15）：假端点整场收到的请求数 = 各运行目录流水账的 sent 行合计（含在途被硬杀的那一次）。
      // 被预算拦下的、被网络护栏拦下的都没有发出去，不在两边——单列出来
      const resultsDir = path.join(dataRoot, 'results');
      let ledgerAttempts = 0; let ledgerDirs = 0; let denied = 0;
      for (const e of fs.readdirSync(resultsDir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const s = readLedger(path.join(resultsDir, e.name));
        if (s.legacy) continue;
        ledgerDirs += 1; ledgerAttempts += s.attempts; denied += s.denied;
      }
      lines.push(`  · 回环请求实际次数 ${server.totalHits}；请求流水账（各运行目录 requests.jsonl 的 sent 行，含在途与被截断的）合计 ${ledgerAttempts} 次，分布在 ${ledgerDirs} 个运行目录；被预算拦下、没有发出去的 ${denied} 次`);
      check(`回环请求实际次数 = 流水账记载的尝试数（${server.totalHits} = ${ledgerAttempts}）`, server.totalHits === ledgerAttempts && ledgerAttempts > 0, `server=${server.totalHits} ledger=${ledgerAttempts}`);
      const v = await cli(['validate', '--root', dataRoot.replaceAll('\\', '/')], baseEnv);
      check('start.json / segments.jsonl / 轨迹 / run.json / manifest.json 都落了盘；没有占位串、没有 .tmp；validate 全绿', kinds.has('start.json') && kinds.has('segments.jsonl') && leaks.length === 0 && tmps.length === 0 && v.code === 0,
        `leaks=${leaks.length} tmps=${tmps.length} validate=${v.code}`);
    }
  } finally {
    await server.close();
    let removed = false;
    for (let i = 0; i < 4 && !removed; i += 1) { try { fs.rmSync(tmp, { recursive: true, force: true }); removed = true; } catch { await new Promise((r) => setTimeout(r, 120)); } }
    check('临时数据根已清理（里面全是合成数据与占位串，不留在临时目录）', removed, tmp);
  }
  return { total, pass: passed, fail: total - passed, lines, failures };
}
