// 把仓库根目录的油猴脚本同步到站内静态托管目录 app/public/userscripts/。
// 根目录那份是唯一的编辑源；npm run build 前自动执行（prebuild），避免两处副本漂移。
// 托管地址：https://9699vocab.cn/userscripts/<文件名>
//   —— 走 Cloudflare Workers Assets（dist 静态文件），不经过 /app-api 的登录校验，公开可下载。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const outDir = join(here, '..', 'public', 'userscripts');

// 目前只托管对外普适的 Term Grades 填分脚本；本地 Task 同步脚本（managebac-grade-filler.user.js）暂不对外。
export const HOSTED_USERSCRIPTS = ['managebac-term-grade-filler.user.js'];

mkdirSync(outDir, { recursive: true });
for (const name of HOSTED_USERSCRIPTS) {
  const src = join(repoRoot, name);
  // 脚本源文件按项目约定留在本地（.gitignore 排除了 *.user.js）：
  // 其他环境没有源文件时跳过，不让 prebuild 卡住整个站点构建。
  if (!existsSync(src)) {
    console.warn(`[userscripts] skip ${name}: 仓库根目录没有该脚本（仅在本机存在）`);
    continue;
  }
  const text = readFileSync(src, 'utf8');
  if (!text.includes('@updateURL') || !text.includes('@downloadURL')) {
    throw new Error(`[userscripts] ${name} 缺少 @updateURL / @downloadURL，在线安装后无法自动更新`);
  }
  writeFileSync(join(outDir, name), text, 'utf8');
  console.log(`[userscripts] ${name} -> public/userscripts/ (${text.length} chars)`);
}
