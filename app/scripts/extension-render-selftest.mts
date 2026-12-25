// 延伸材料只读渲染冒烟：用 esbuild 打包组件，在 Node 中真实执行 React 渲染。
// 不访问网络、不连接 Supabase；只验证节点映射与安全属性（视频错误态等浏览器事件不在本测试范围）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { createElement } from 'react';
import type { ExtensionDoc } from '../src/lib/extension.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmpDir = fs.mkdtempSync(path.join(here, '.tmp-render-selftest-'));
let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) passed++;
  else { failed++; failures.push(name); console.log(`  FAIL: ${name}${detail !== undefined ? ` — ${detail}` : ''}`); }
}
function includes(name: string, text: string, needle: string) {
  check(name, typeof text === 'string' && text.includes(needle), `expected ${JSON.stringify(needle)} in ${JSON.stringify(text)}`);
}
function excludes(name: string, text: string, needle: string) {
  check(name, !text.includes(needle), `did not expect ${JSON.stringify(needle)} in ${JSON.stringify(text)}`);
}

const materialFile = path.join(here, '..', 'src', 'components', 'ExtensionMaterial.tsx');
const entryFile = path.join(tmpDir, 'entry.tsx');
const outFile = path.join(tmpDir, 'renderer.mjs');
fs.writeFileSync(entryFile, [
  "import { renderToStaticMarkup } from 'react-dom/server';",
  `import ExtensionMaterial from ${JSON.stringify(materialFile.replace(/\\/g, '/'))};`,
  'export { renderToStaticMarkup, ExtensionMaterial };',
].join('\n'), 'utf8');
await build({
  entryPoints: [entryFile],
  bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile: outFile, logLevel: 'silent',
  external: ['react', 'react-dom', 'react-dom/server', 'react/jsx-runtime'],
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.VITE_LOCAL_API': '"0"' },
  plugins: [{
    name: 'stub-supabase',
    setup(b) {
      b.onResolve({ filter: /^\.\/supabase$/ }, () => ({ path: 'stub-supabase', namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        loader: 'js',
        contents: "export const supabase = { auth: { getSession: async () => ({ data: { session: null } }) } };",
      }));
    },
  }],
});
const { renderToStaticMarkup, ExtensionMaterial } = await import(pathToFileURL(outFile).href);
// ExtensionMaterial 是 React.memo 组件（对象而非函数），用 createElement 交给 React 渲染。
const render = (doc: unknown) => renderToStaticMarkup(createElement(ExtensionMaterial, { doc })) as string;
const text = (t: string) => ({ type: 'text', text: t });

console.log('\n## 空内容与标题');
check('null 不渲染', render(null) === '');
check('空文档不渲染', render({ type: 'doc', content: [] }) === '');
check('只有空段落不渲染', render({ type: 'doc', content: [{ type: 'paragraph' }] }) === '');
const simple = render({ type: 'doc', content: [{ type: 'paragraph', content: [text('导读')] }] });
includes('有内容才显示唯一小标题', simple, '<div class="ext-material-title">延伸材料</div>');
includes('section 带 aria-label', simple, 'aria-label="延伸材料"');
check('材料只有一个小标题', simple.split('延伸材料</div>').length === 2);

console.log('\n## 基础块与行内格式');
const baseDoc: ExtensionDoc = { type: 'doc', content: [
  { type: 'heading', attrs: { level: 2 }, content: [text('标题二')] },
  { type: 'heading', attrs: { level: 3 }, content: [text('标题三')] },
  { type: 'paragraph', content: [
    text('粗'), { type: 'text', text: '斜', marks: [{ type: 'italic' }] },
    { type: 'text', text: '下划线', marks: [{ type: 'underline' }] },
    { type: 'text', text: '删除', marks: [{ type: 'strike' }] },
    { type: 'text', text: 'inline()', marks: [{ type: 'code' }] },
    text(' '), { type: 'text', text: '外链', marks: [{ type: 'link', attrs: { href: 'https://example.com/a?b=1', target: '_blank', rel: 'noopener noreferrer' } }] },
    { type: 'hardBreak' }, text('第二行'),
  ] },
  { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [text('项目')] }] }] },
  { type: 'orderedList', attrs: { start: 3 }, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [text('有序')] }] }] },
  { type: 'blockquote', content: [{ type: 'paragraph', content: [text('引用')] }] },
  { type: 'codeBlock', attrs: { language: 'js' }, content: [text('const a = 1 < 2;')] },
  { type: 'horizontalRule' },
] };
const baseHtml = render(baseDoc);
for (const needle of ['<h2 class="ext-h2">标题二</h2>', '<h3 class="ext-h3">标题三</h3>', '<u>下划线</u>', '<s>删除</s>', '<em>斜</em>', '<code>inline()</code>', '<br/>', '<blockquote><p>引用</p></blockquote>', '<hr/>', '<ol start="3">', 'const a = 1 &lt; 2;']) includes(`基础渲染：${needle}`, baseHtml, needle);
includes('安全链接属性', baseHtml, '<a href="https://example.com/a?b=1" target="_blank" rel="noopener noreferrer">外链</a>');
includes('代码块语言类名过滤', baseHtml, '<code class="language-js">');

console.log('\n## 表格');
const tableHtml = render({ type: 'doc', content: [{ type: 'table', content: [
  { type: 'tableRow', content: [
    { type: 'tableHeader', content: [{ type: 'paragraph', content: [text('A')] }] },
    { type: 'tableHeader', content: [{ type: 'paragraph', content: [text('B')] }] },
  ] },
  { type: 'tableRow', content: [
    { type: 'tableCell', attrs: { colspan: 2, rowspan: 1, align: 'center' }, content: [{ type: 'paragraph', content: [text('跨列')] }] },
  ] },
] }] });
includes('表格包在横向滚动容器里', tableHtml, 'class="ext-table-wrap"');
includes('表格有区域语义与可聚焦', tableHtml, 'role="region" aria-label="延伸材料表格" tabindex="0"');
includes('表头 th（单元格内是段落）', tableHtml, '<th><p>A</p></th>');
includes('colspan / 对齐', tableHtml.toLowerCase(), '<td colspan="2" style="text-align:center"><p>跨列</p></td>');

console.log('\n## 图片');
const imageHtml = render({ type: 'doc', content: [
  { type: 'image', attrs: { src: 'https://cdn.example.com/pic.jpg', alt: 'A "photo" <b>x</b>', title: '图注', width: 640 } },
  { type: 'image', attrs: { assetId: 'asset-image-1', alt: '站内图', width: 99999, height: 400 } },
  { type: 'image', attrs: { src: 'javascript:alert(1)', alt: 'bad' } },
] });
includes('HTTPS 外链图片', imageHtml, 'src="https://cdn.example.com/pic.jpg"');
includes('alt 按属性转义而非 HTML 注入', imageHtml, 'alt="A &quot;photo&quot; &lt;b&gt;x&lt;/b&gt;"');
includes('图片懒加载与异步解码', imageHtml, 'loading="lazy" decoding="async"');
includes('图片不可拖拽', imageHtml, 'draggable="false"');
includes('assetId 在渲染时兑换成本站读取地址', imageHtml, 'src="/skill-api/vocab-media/asset-image-1"');
includes('图片宽度上限保护', imageHtml, 'max-width:100%;width:1600px;height:auto');
check('非法协议图片不输出', !imageHtml.includes('javascript:'));

console.log('\n## 本地视频占位（SSR，仅初始结构）');
const videoHtml = render({ type: 'doc', content: [{ type: 'video', attrs: {
  assetId: 'asset-video-1', posterAssetId: 'asset-poster-1', title: '演示视频 <1>', width: 1280, height: 720,
} }] });
includes('视频读取走同源媒体路由', videoHtml, 'src="/skill-api/vocab-media/asset-video-1"');
includes('视频可指定同源封面', videoHtml, 'poster="/skill-api/vocab-media/asset-poster-1"');
includes('原生 video 控件', videoHtml, 'controls=""');
// SSR 输出保留 JSX 的大小写（HTML 属性名不区分大小写）；用大小写不敏感查找。
includes('playsinline', videoHtml.toLowerCase(), 'playsinline=""');
includes('preload=metadata', videoHtml, 'preload="metadata"');
excludes('不自动播放', videoHtml, 'autoplay');
excludes('不循环播放', videoHtml, 'loop=""');
excludes('不静音', videoHtml, 'muted');
includes('标题按文本转义', videoHtml, '演示视频 &lt;1&gt;');
includes('标题 aria-label', videoHtml, 'aria-label="演示视频 &lt;1&gt;"');

console.log('\n## B 站嵌入');
const biliHtml = render({ type: 'doc', content: [{ type: 'bilibiliVideo', attrs: { bvid: 'BV1xx411c7mD', page: 2, title: '课程视频' } }] });
includes('iframe 固定 bilibili player 模板', biliHtml, 'src="https://player.bilibili.com/player.html?bvid=BV1xx411c7mD&amp;page=2&amp;autoplay=0&amp;danmaku=0"');
includes('iframe 懒加载', biliHtml, 'loading="lazy"');
includes('iframe 允许全屏', biliHtml.toLowerCase(), 'allowfullscreen=""');
includes('iframe 标题', biliHtml, 'title="课程视频"');
includes('B 站普通打开链接', biliHtml, 'href="https://www.bilibili.com/video/BV1xx411c7mD?p=2"');
includes('普通链接新窗口加 rel', biliHtml, 'target="_blank" rel="noopener noreferrer"');
includes('B 站 iframe 显式关闭自动播放', biliHtml, 'autoplay=0');
excludes('B 站 iframe 不自动播放', biliHtml, 'autoplay=1');
excludes('B 站嵌入不是任意 iframe', biliHtml, '<iframe src="javascript:');

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n== 延伸材料渲染冒烟：${passed} passed, ${failed} failed ==`);
if (failed) { console.log('失败项：\n' + failures.map((f) => ' - ' + f).join('\n')); process.exit(1); }
