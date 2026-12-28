// 查某条变异的锚点为什么在源码里找不到：node scripts/why-anchor.mjs <清单.json> <变异 id> [项目根]
import fs from 'node:fs';
import path from 'node:path';

const [listFile, id, root = '.'] = process.argv.slice(2);
const m = JSON.parse(fs.readFileSync(listFile, 'utf8')).find((x) => x.id === id);
if (m == null) { console.log('没有这条变异'); process.exitCode = 2; } else {
  const src = fs.readFileSync(path.join(root, m.file), 'utf8');
  console.log(JSON.stringify(m.from));
  console.log(src.includes(m.from) ? '找到了' : '没找到');
  // 把 from 按前 12 个字符在源码里搜一遍，给出最像的那一行
  const head = m.from.trim().slice(0, 12);
  for (const [i, line] of src.split('\n').entries()) if (line.includes(head)) console.log(`${i + 1}: ${JSON.stringify(line)}`);
}
