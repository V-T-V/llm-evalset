// src/revision.ts — 源码版本留痕（V1.8-14）：manifest / run.json 记下"这次结果是哪一份程序跑出来的"。
// 两样东西：Git 里的位置（commit / 分支 / 工作区脏不脏）与源码摘要（与 Git 无关，没有仓库也算得出来）。
// 只读：这里不提交、不暂存、不改任何 Git 状态——建立提交是所有者的事（步骤见 README「版本与追溯」）。
// 没有 Git、或不是仓库（HEAD 还没出生）→ commit / branch / dirty 为 null：标未知，不编造。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SourceRevision } from './types.ts';

/** 进源码摘要的文件：决定测评行为的程序与数据——src/、agents/（提示词与工具快照）、sets/（用例）、models/（登记册与价格表）、入口、package.json、tsconfig。
 *  不进摘要的（不影响"测的是什么"）：results/（运行产物）、node_modules/、.git/、*.tmp、
 *  README / AGENTS / TASKS / docs/（说明文字）。 */
export const DIGEST_PATHS = ['src', 'agents', 'sets', 'models', 'llm-evalset.ts', 'llm-evalset.mjs', 'package.json', 'tsconfig.json'];
const SKIPPED_DIRS = new Set(['node_modules', '.git']);
/** 凭证文件按名字排除：.env、.env.local、.env.production……不管放进哪个目录都不进摘要（摘要函数不读它的内容——内容不进哈希、也不进任何输出） */
const isEnvFile = (rel: string): boolean => /^\.env(\.|$)/.test(path.basename(rel));

/** 源码摘要：按路径排序逐文件哈希。同一段程序算出来永远一样；任何一处源码 / 用例 / 档案 / 价格表改了都会变 */
export function sourceDigest(root: string): string {
  const files: string[] = [];
  const walk = (rel: string): void => {
    let stat: fs.Stats;
    try { stat = fs.statSync(path.join(root, rel)); } catch { return; }
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(path.join(root, rel)).sort()) if (!SKIPPED_DIRS.has(name)) walk(`${rel}/${name}`);
      return;
    }
    if (stat.isFile() && !rel.endsWith('.tmp') && !isEnvFile(rel)) files.push(rel);
  };
  for (const rel of DIGEST_PATHS) walk(rel);
  const h = createHash('sha256');
  for (const rel of files) { h.update(rel); h.update('\0'); h.update(fs.readFileSync(path.join(root, rel))); h.update('\0'); }
  return `${files.length}:${h.digest('hex').slice(0, 16)}`;
};

/** 会把 git 指到别的仓库 / 别的索引上去的环境变量：跑 git 之前摘掉，只认 -C 指的这个目录 */
const GIT_REDIRECTS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR'];
const gitEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of GIT_REDIRECTS) delete env[k];
  return env;
};

const git = (root: string, args: string[]): string | null => {
  try {
    // --no-optional-locks：git status 顺手刷新索引要拿的可选锁不要拿——"只读"就是只读，连 .git/index 都不碰
    return execFileSync('git', ['--no-optional-locks', '-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 10_000, env: gitEnv() }).trim();
  } catch { return null; }
};

/** Git 里的位置。只读命令；HEAD 还没出生（一次提交都没有）、没装 git、目录不是仓库 → 各项 null */
export function sourceRevision(root: string): SourceRevision {
  const commit = git(root, ['rev-parse', '--verify', 'HEAD']) || null;
  const branch = commit == null ? null : git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  // 脏不脏只看进摘要的那些路径：别处的改动（results/、说明文字）不算程序变了
  const status = commit == null ? null : git(root, ['status', '--porcelain', '--untracked-files=all', '--', ...DIGEST_PATHS]);
  return { commit, branch: branch === 'HEAD' ? null : branch, dirty: status == null ? null : status !== '', digest: sourceDigest(root) };
}
