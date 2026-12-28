#!/usr/bin/env node
// llm-evalset.mjs — 启动壳（纯 JavaScript，任何 Node 都能解析）。
// 主入口 llm-evalset.ts 需要 Node ≥ 22.18 的"原生剥类型直接跑"能力；旧版 Node 从这里进来时，
// 给出明确的版本提示（而不是抛一堆 SyntaxError），不擅自修改用户的全局环境。
// 版本够时把命令、输出与退出码原样转交给主入口。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MIN_MAJOR = 22;
const MIN_MINOR = 18;

const parts = process.versions.node.split('.').map((s) => Number.parseInt(s, 10));
const major = parts[0] ?? 0;
const minor = parts[1] ?? 0;

const target = path.join(path.dirname(fileURLToPath(import.meta.url)), 'llm-evalset.ts');

if (major < MIN_MAJOR || (major === MIN_MAJOR && minor < MIN_MINOR)) {
  console.error(`✗ 当前 Node.js 是 v${process.versions.node}，本项目要 ≥ ${MIN_MAJOR}.${MIN_MINOR}（主入口是 TypeScript，靠 Node 原生剥类型直接运行）。`);
  console.error('  请先升级 Node（例如 fnm install 22 && fnm use 22，或 nvm install 22），再用新版本直接运行 llm-evalset.ts。');
  console.error('  本启动壳不会替你改全局环境。');
  process.exitCode = 2;
} else {
  const child = spawn(process.execPath, [target, ...process.argv.slice(2)], { stdio: 'inherit', windowsHide: true });
  child.on('error', (e) => {
    console.error(`✗ 启动失败：${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 2;
  });
  child.on('close', (code) => {
    process.exitCode = code ?? 1;
  });
}
