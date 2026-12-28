// src/secrets.ts — 密钥形态扫描：本项目的文本文件（数据、源码、文档、结果）里不得出现形似密钥的串。
// 两条规矩落到一处：真密钥进了文件是事故；夹具或 id 连写撞上密钥形态，会让工作区 audit-secret-hygiene 报红。
// 判例（2026-12-26）：一条用例 id 把 ask 与 user 用连字符连写、后面再接 when-unlocatable，恰好凑成 openai-sk 形态，
// 被工作区审计判成密钥——不是密钥，是单词词尾的连写，audit-all 因此多了指向本项目的红项。
// 两处处置：这条用例改名并留废弃占位；工作区审计的正则改成"单词词尾才放过"（判例复发一次即工具化——12-16 已有过一次）。
// 这里是项目内的前置检查：validate 先红，别等工作区审计。命中时只报文件、行号、形态名与位数，命中的串本身不进报告。
// 同一份形态清单的另一个用途：把接口错误说明里回显的密钥抹掉（redactSecretShapes，见 providers.ts）——外部文字进结果文件之前先脱敏。
import fs from 'node:fs';
import path from 'node:path';

// 单一来源在工作区 tools/lib.mjs 的 SECRET_PATTERNS（那边改了要同步到这里；这里另加 .jsonl）
export const SECRET_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  // openai-sk：sk- 是一个英文单词（纯小写或首字母大写）的词尾时不算——ask / task / risk 的后半截接上连字符 slug
  // 恰好凑成这个形态（2026-12-26 判例：一条用例 id 因此被工作区审计报红）；前面带大写字母的字母串、数字、标点、行首的照报
  ['openai-sk', /(?<!(?:^|[^A-Za-z])[A-Z]?[a-z]+)sk-[A-Za-z0-9_-]{20,}/g],
  ['aws-akia', /AKIA[0-9A-Z]{16}/g],
  ['github-gh', /gh[pousr]_[A-Za-z0-9]{30,}/g],
  ['slack-xox', /xox[baprs]-[A-Za-z0-9-]{10,}/g],
  ['google-aiza', /AIza[0-9A-Za-z_-]{30,}/g],
  ['private-key', /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----/g],
  ['zhipu-key', /\b[0-9a-f]{32}\.[0-9a-f]{16}\b/g],
  ['jwt', /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/g],
];

const SKIP_DIRS = new Set(['node_modules', '.git']);
const TEXT_EXTS = new Set(['.md', '.txt', '.mjs', '.cjs', '.js', '.ts', '.tsx', '.jsx', '.json', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.py', '.sh', '.bat', '.ps1', '.html', '.css', '.xml', '.csv', '.sql', '.graphql', '.mdc', '.env', '.mts', '.cts', '.mdx', '.ipynb', '.vue', '.jsonl']);
/** 超过这个大小的文本文件不扫（与工作区审计同一个上限） */
export const MAX_TEXT_BYTES = 2 * 1024 * 1024;

/** 这个文件名扫不扫：扩展名在清单里，或者名字以 .env 开头（.env / .env.local / .env.production——path.extname 对它们取不到东西，
 *  2026-12-26 深度检查发现因此漏扫）。与工作区审计的 isTextFile 同一口径。 */
export const isTextName = (name: string): boolean => name.startsWith('.env') || TEXT_EXTS.has(path.extname(name).toLowerCase());

export interface SecretHit { file: string; line: number; kind: string; masked: string }
export interface SecretScan { hits: SecretHit[]; scanned: number; unreadable: string[] }

/** 各形态里固定不变的开头——只有这些才留在报告里。其余形态的前几位是真密钥的一部分
 *  （智谱 key 的前 3 位就是真实的十六进制），一律抹掉：报告只说"哪一类、多少位"。 */
const FIXED_PREFIX: Record<string, string> = { 'openai-sk': 'sk-', 'aws-akia': 'AKIA', 'github-gh': 'gh?_', 'slack-xox': 'xox?-', 'google-aiza': 'AIza', 'private-key': '-----BEGIN', 'zhipu-key': '', 'jwt': 'eyJ' };

/** 命中只报形态名与位数（外加固定前缀）：万一是真密钥，也不能因为报告它而把它再抄一遍 */
const mask = (kind: string, s: string): string => `${FIXED_PREFIX[kind] ?? ''}***（${s.length} 位）`;

/** 一段文本里的密钥形态（行号从 1 起）。自测用合成的串验证每一类形态都抓得到。 */
export function secretShapesIn(text: string): SecretHit[] {
  const hits: SecretHit[] = [];
  for (const [kind, re] of SECRET_PATTERNS) {
    for (const m of text.matchAll(re)) {
      hits.push({ file: '', line: text.slice(0, m.index ?? 0).split('\n').length, kind, masked: mask(kind, m[0]) });
    }
  }
  return hits;
}

/** 把一段文字里形似密钥的串抹成 ***——给外部返回的文字做脱敏用（接口的错误说明可能把密钥回显出来）。与扫描同一份形态清单。 */
export function redactSecretShapes(text: string): string {
  let out = text;
  for (const [, re] of SECRET_PATTERNS) out = out.replace(re, '***');
  return out;
}

/** 扫一个目录下所有文本文件（跳过 node_modules 与 .git；二进制与超限的文件不扫）。读不出来的文件如实报出，不悄悄跳过。 */
export function scanSecretShapes(root: string): SecretScan {
  const hits: SecretHit[] = [];
  const unreadable: string[] = [];
  let scanned = 0;
  const rel = (full: string): string => path.relative(root, full).split(path.sep).join('/');
  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { if (!SKIP_DIRS.has(ent.name)) walk(full); continue; }
      if (!ent.isFile() || !isTextName(ent.name)) continue;
      let text: string;
      try { text = fs.readFileSync(full, 'utf8'); } catch { unreadable.push(rel(full)); continue; }
      if (text.length > MAX_TEXT_BYTES || text.includes('\0')) continue;
      scanned += 1;
      for (const h of secretShapesIn(text)) hits.push({ ...h, file: rel(full) });
    }
  };
  walk(root);
  return { hits, scanned, unreadable };
}
