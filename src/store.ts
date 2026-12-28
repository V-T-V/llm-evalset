// src/store.ts — 数据读写与路径。测评集是数据：档案 / 用例 / 模型登记册都在磁盘上，读进来是 unknown；
// 这里只负责读出来和定位，不做判定（形态在 schema.ts，好不好在 validate.ts）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** llm-evalset/ 自身 */
export const ROOT: string = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** 工作区根（档案的源头锚点相对它）。默认是本目录的上一级；项目被整份拷到别处跑检查时（变异验证、临时副本），
 *  用环境变量 LLMEVAL_WORKSPACE 指回真实的工作区根——否则 drift / 自测找不到兄弟项目的源码，锚点全红 */
export const WORKSPACE_ENV = 'LLMEVAL_WORKSPACE';
export const WORKSPACE: string = process.env[WORKSPACE_ENV] != null && process.env[WORKSPACE_ENV] !== '' ? path.resolve(process.env[WORKSPACE_ENV] ?? '') : path.resolve(ROOT, '..');

/** 数据本身的毛病：读不出来、不是 JSON、字段残缺。与"用例没通过"分开报。 */
export class DataError extends Error {
  override name = 'DataError';
}

export function readJsonFile(file: string): unknown {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { throw new DataError(`${file}：读不出来（${e instanceof Error ? e.message : String(e)}）`); }
  try { return JSON.parse(text) as unknown; }
  catch (e) { throw new DataError(`${file}：不是合法 JSON（${e instanceof Error ? e.message : String(e)}）`); }
}

const listJson = (dir: string): string[] => {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.json'))
    .map((e) => path.join(dir, e.name))
    .sort();
};

const relOf = (file: string): string => path.relative(ROOT, file).split(path.sep).join('/');

export interface LoadedAgent { file: string; rel: string; agent: unknown }
export interface LoadedSet { file: string; rel: string; agentId: string; cases: unknown }

export function loadAgents(root: string = ROOT): LoadedAgent[] {
  return listJson(path.join(root, 'agents')).map((file) => ({ file, rel: relOf(file), agent: readJsonFile(file) }));
}

export function loadSets(root: string = ROOT): LoadedSet[] {
  const setsDir = path.join(root, 'sets');
  const out: LoadedSet[] = [];
  if (!fs.existsSync(setsDir)) return out;
  for (const e of fs.readdirSync(setsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.isDirectory()) continue;
    for (const file of listJson(path.join(setsDir, e.name))) {
      out.push({ file, rel: relOf(file), agentId: e.name, cases: readJsonFile(file) });
    }
  }
  return out;
}

export function loadRegistry(root: string = ROOT): unknown {
  return readJsonFile(path.join(root, 'models', 'registry.json'));
}

// ---------- 契约行（防假绿：必须是最后一行输出；缺失即假绿） ----------
export function contractLine(cmd: string, unit: string, total: number, pass: number, fail: number): string {
  return `========== llm-evalset: ${cmd} | ${unit} ${total} 项 / ${pass} 通过 / ${fail} 失败 ==========`;
}
