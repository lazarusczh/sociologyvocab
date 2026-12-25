// 延伸材料的纯规则自测（无需网络 / 浏览器 / Tiptap 运行时）。
// 跑法：cd app && node --experimental-strip-types scripts/extension-selftest.mts
import {
  BVID_RE, EXTENSION_ASSET_ID_RE, EXTENSION_MEDIA_LIMITS, bilibiliEmbedUrl, bilibiliWatchUrl,
  cleanExtensionDoc, collectExtensionAssetIds, extensionStats, extensionSummary,
  isAssetId, isSafeHttpUrl, mediaAssetPath, parseBilibiliInput,
} from '../src/lib/extension.ts';

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) { pass += 1; console.log(`  ok  ${name}`); }
  else { fail += 1; console.error(`FAIL  ${name}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`); }
}
function eq(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(name, a === e, { actual, expected });
}
const doc = (...content: unknown[]) => ({ type: 'doc', content });
const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const t = (text: string, marks?: unknown[]) => marks ? { type: 'text', text, marks } : { type: 'text', text };

console.log('空文档与基本清洗');
for (const bad of [null, undefined, '', 42, [], { type: 'paragraph' }, { type: 'doc' }, doc(), doc(p()), doc(p(t('   '))), doc({ type: 'script' })]) {
  eq(`无效/空输入归一化为 null：${JSON.stringify(bad)?.slice(0, 60)}`, cleanExtensionDoc(bad), null);
}
check('assetId 规则', isAssetId('asset1234') && !isAssetId('short') && !isAssetId('has/slash') && EXTENSION_ASSET_ID_RE.test('ABCDEFGH'));
check('BVID 规则', /^BV[0-9A-Za-z]{10}$/.test('BV1xx411c7mD') && !BVID_RE.test('BV123'));
check('http 链接规则', isSafeHttpUrl('https://example.com/a') && !isSafeHttpUrl('javascript:alert(1)') && !isSafeHttpUrl('//example.com'));
check('仅 https 链接规则', isSafeHttpUrl('HTTPS://example.com/a', true) && !isSafeHttpUrl('http://example.com/a', true) && !isSafeHttpUrl('data:image/png;base64,xx', true));
check('媒体默认上限', EXTENSION_MEDIA_LIMITS.imageBytes === 5 * 1024 * 1024 && EXTENSION_MEDIA_LIMITS.videoBytes === 100 * 1024 * 1024);
eq('assetId 路径只拼一处并编码', mediaAssetPath('asset1234'), '/skill-api/vocab-media/asset1234');

const compact = cleanExtensionDoc(doc(
  { type: 'text', text: '直接放在 doc 里的 text 不允许' },
  p(
    t('加粗文字', [{ type: 'bold' }, { type: 'bogus' }, { type: 'link', attrs: { href: ' https://example.com/a ', target: '_blank' } }]),
    { type: 'hardBreak' },
  ),
  { type: 'image', attrs: { assetId: 'asset1234' } },
  { type: 'image', attrs: { src: 'https://cdn.example.com/a.png', alt: '外链图' } },
  p({ type: 'image', attrs: { src: 'javascript:alert(1)', alt: '坏图' } }),
  p(t('链接被拒但文字保留', [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }, { type: 'italic' }])),
  { type: 'video', attrs: { assetId: 'asset5678' } },
));
eq('白名单保留段落、硬换行、合法图片；去掉未知标记与容器内非法子节点', compact, {
  type: 'doc',
  content: [
    { type: 'paragraph', content: [
      { type: 'text', text: '加粗文字', marks: [{ type: 'bold' }, { type: 'link', attrs: { href: 'https://example.com/a' } }] },
      { type: 'hardBreak' },
    ] },
    { type: 'image', attrs: { assetId: 'asset1234' } },
    { type: 'image', attrs: { src: 'https://cdn.example.com/a.png', alt: '外链图' } },
    { type: 'paragraph', content: [] },
    { type: 'paragraph', content: [
      { type: 'text', text: '链接被拒但文字保留', marks: [{ type: 'italic' }] },
    ] },
    { type: 'video', attrs: { assetId: 'asset5678' } },
  ],
});
check('纯 script/非法图片段落不被当作有效内容', cleanExtensionDoc(doc(
  p({ type: 'image', attrs: { src: 'javascript:alert(1)' } }), p(t(' ')),
)) === null);

console.log('属性白名单');
const attrs = cleanExtensionDoc(doc(
  { type: 'heading', attrs: { level: 1, onclick: 'x' }, content: [t('标题二')] },
  { type: 'heading', attrs: { level: 3 }, content: [t('标题三')] },
  { type: 'heading', attrs: { level: 5 }, content: [t('标题五')] },
  { type: 'paragraph', attrs: { bogus: 'x' }, content: [t('段落')] },
  { type: 'orderedList', attrs: { start: 3, type: 'a', bogus: 1 }, content: [
    { type: 'listItem', content: [p(t('项'))] },
  ] },
  { type: 'image', attrs: { assetId: 'asset1234', src: 'javascript:x', alt: 'a', width: 300, height: -1, bogus: 1 } },
  { type: 'image', attrs: { src: 'http://example.com/a.png' } },
  { type: 'image', attrs: { assetId: 'bad', src: 'https://example.com/a.png' } },
  { type: 'video', attrs: { assetId: 'asset5678', posterAssetId: 'asset9012', title: '演示', width: 640, height: 360, bogus: 1 } },
  { type: 'video', attrs: { assetId: 'asset5678', posterAssetId: 'bad' } },
  { type: 'bilibiliVideo', attrs: { bvid: 'BV1xx411c7mD', page: 3, title: 'B 站', bogus: 1 } },
  { type: 'bilibiliVideo', attrs: { bvid: 'BV1xx411c7mD', page: 'abc' } },
  { type: 'bilibiliVideo', attrs: { bvid: 'not-a-bvid', page: 1 } },
  { type: 'codeBlock', attrs: { language: 'ts' }, content: [t('let x = 1')] },
  { type: 'horizontalRule' },
));
check('heading 等级重置为 2/3 且不透传未知属性', JSON.stringify(attrs?.content?.slice(0, 3)) === JSON.stringify([
  { type: 'heading', attrs: { level: 2 }, content: [t('标题二')] },
  { type: 'heading', attrs: { level: 3 }, content: [t('标题三')] },
  { type: 'heading', attrs: { level: 2 }, content: [t('标题五')] },
]));
eq('段落不给未知 attrs', attrs?.content?.[3], p(t('段落')));
eq('有序列表默认 start=1 并保留允许的类型', attrs?.content?.[4], { type: 'orderedList', attrs: { start: 3, type: 'a' }, content: [{ type: 'listItem', content: [p(t('项'))] }] });
eq('assetId 优先，丢弃非法 src/非正尺寸', attrs?.content?.[5], { type: 'image', attrs: { assetId: 'asset1234', alt: 'a', width: 300 } });
check('http 外链图片被丢弃（文档少一个节点）', attrs?.content?.length === 13, attrs?.content?.length);
eq('非法 assetId 时，合法 https src 可保留', attrs?.content?.[6], { type: 'image', attrs: { src: 'https://example.com/a.png' } });
eq('视频保留 posterAssetId/标题/尺寸', attrs?.content?.[7], { type: 'video', attrs: { assetId: 'asset5678', posterAssetId: 'asset9012', title: '演示', width: 640, height: 360 } });
eq('非法 posterAssetId 丢弃，视频仍保留', attrs?.content?.[8], { type: 'video', attrs: { assetId: 'asset5678' } });
eq('B 站合法属性', attrs?.content?.[9], { type: 'bilibiliVideo', attrs: { bvid: 'BV1xx411c7mD', page: 3, title: 'B 站' } });
eq('B 站 page 非数字归一为 1', attrs?.content?.[10], { type: 'bilibiliVideo', attrs: { bvid: 'BV1xx411c7mD', page: 1 } });
eq('非法 BVID 节点被丢弃', attrs?.content?.[11], { type: 'codeBlock', attrs: { language: 'ts' }, content: [t('let x = 1')] });
eq('代码块/hardRule', attrs?.content?.slice(12), [{ type: 'horizontalRule' }]);

console.log('父子关系严格符合编辑器 schema');
const validNested = doc(
  { type: 'heading', attrs: { level: 2 }, content: [t('小标题')] },
  { type: 'paragraph', content: [t('段落')] },
  { type: 'bulletList', content: [{ type: 'listItem', content: [
    p(t('一级')), { type: 'orderedList', attrs: { start: 1 }, content: [{ type: 'listItem', content: [p(t('二级'))] }] },
  ] }] },
  { type: 'blockquote', content: [p(t('引用'))] },
  { type: 'codeBlock', content: [t('code')] },
  { type: 'horizontalRule' },
  { type: 'table', content: [{ type: 'tableRow', content: [
    { type: 'tableHeader', content: [p(t('表头'))] },
    { type: 'tableCell', content: [p(t('单元格')), { type: 'bulletList', content: [{ type: 'listItem', content: [p(t('列表'))] }] }] },
  ] }] },
  { type: 'image', attrs: { assetId: 'asset1234' } },
  { type: 'video', attrs: { assetId: 'asset5678' } },
  { type: 'bilibiliVideo', attrs: { bvid: 'BV1xx411c7mD', page: 1 } },
);
const kept = cleanExtensionDoc(validNested);
eq('完整合法文档原样保留', kept, validNested);
check('合法嵌套统计：表格1 图片1 视频2', kept ? JSON.stringify(extensionStats(kept)).includes('"videos":2,"images":1,"tables":1') : false, kept && extensionStats(kept));

const badNested = doc(
  { type: 'text', text: 'doc 直接文字' },
  { type: 'listItem', content: [p(t('doc 直接列表项'))] },
  { type: 'tableRow', content: [{ type: 'tableCell', content: [p(t('doc 直接表格行'))] }] },
  { type: 'table', content: [{ type: 'paragraph', content: [t('表格不能直接装段落')] }] },
  { type: 'bulletList', content: [p(t('列表只能装列表项')), { type: 'tableRow', content: [] }] },
  p({ type: 'bulletList', content: [{ type: 'listItem', content: [p(t('段落只能装 inline'))] }] }),
  { type: 'table', content: [{ type: 'tableRow', content: [
    p(t('表格行只能装单元格')),
    { type: 'tableCell', content: [{ type: 'text', text: '单元格直接放文字' }, p(t('合法单元格内容')), { type: 'tableRow', content: [] }] },
  ] }] },
  p(t('仍然保留的合法段落')),
);
eq('拒绝错位的块/行内/表格/列表子节点', cleanExtensionDoc(badNested), {
  type: 'doc',
  content: [
    { type: 'paragraph', content: [] },
    { type: 'table', content: [{ type: 'tableRow', content: [
      { type: 'tableCell', content: [p(t('合法单元格内容'))] },
    ] }] },
    p(t('仍然保留的合法段落')),
  ],
});
eq('空列表/只有子列表的 listItem 不合法', cleanExtensionDoc(doc(
  { type: 'bulletList', content: [] },
  { type: 'bulletList', content: [{ type: 'listItem', content: [
    { type: 'bulletList', content: [{ type: 'listItem', content: [p(t('首节点不是段落'))] }] },
  ] }] },
)), null);

console.log('递归统计、摘要与引用收集');
const statsDoc = doc(
  p(t('Alpha')),
  { type: 'blockquote', content: [
    { type: 'bulletList', content: [{ type: 'listItem', content: [
      p(t('Beta'), { type: 'hardBreak' }, t('Gamma')),
      { type: 'bulletList', content: [{ type: 'listItem', content: [
        p(t('Deep')),
        { type: 'image', attrs: { assetId: 'asset1234' } },
        { type: 'video', attrs: { assetId: 'asset5678', posterAssetId: 'asset9012' } },
        { type: 'bilibiliVideo', attrs: { bvid: 'BV1xx411c7mD', page: 1 } },
      ] }] },
    ] }] },
    { type: 'table', content: [{ type: 'tableRow', content: [
      { type: 'tableHeader', content: [p(t('Head'))] },
      { type: 'tableCell', content: [p(t('Cell')), { type: 'image', attrs: { assetId: 'asset1234' } }] },
    ] }] },
  ] },
  { type: 'video', attrs: { assetId: 'asset5678' } },
);
const st = extensionStats(statsDoc);
eq('统计数字（任意深度，poster 不算视频）', [st.videos, st.images, st.tables, st.hasVideo], [3, 2, 1, true]);
eq('摘要纯文本按文档顺序且压平空白', st.text, 'Alpha Beta Gamma Deep Head Cell');
eq('摘要截断带省略号', extensionSummary(statsDoc, 11), 'Alpha Beta …');
eq('摘要默认 140 字', extensionSummary(statsDoc), st.text);
eq('仅图片', extensionSummary(doc({ type: 'image', attrs: { assetId: 'asset1234' } })), '图片材料');
eq('仅视频（B站也算）', extensionSummary(doc({ type: 'bilibiliVideo', attrs: { bvid: 'BV1xx411c7mD', page: 1 } })), '含视频的材料');
eq('空统计', extensionStats(null), { videos: 0, images: 0, tables: 0, hasVideo: false, text: '' });
eq('收集 assetId 含 poster 且去重', collectExtensionAssetIds(statsDoc).sort(), ['asset1234', 'asset5678', 'asset9012']);
eq('非法/未引用资源不收集', collectExtensionAssetIds(doc(p(t('只有文字')), { type: 'video', attrs: { assetId: 'bad' } })), []);

console.log('B 站链接');
eq('纯 BV 号', parseBilibiliInput(' BV1xx411c7mD '), { bvid: 'BV1xx411c7mD', page: 1 });
eq('完整视频链接带分 P', parseBilibiliInput('https://www.bilibili.com/video/BV1xx411c7mD/?p=3&spm_id_from=1'), { bvid: 'BV1xx411c7mD', page: 3 });
eq('无末尾斜杠带查询', parseBilibiliInput('https://www.bilibili.com/video/BV1xx411c7mD?p=2'), { bvid: 'BV1xx411c7mD', page: 2 });
eq('非法分 P 回落第 1 P', parseBilibiliInput('https://www.bilibili.com/video/BV1xx411c7mD?p=0'), { bvid: 'BV1xx411c7mD', page: 1 });
eq('短链不支持', parseBilibiliInput('https://b23.tv/abc'), null);
eq('仿冒域名不支持', parseBilibiliInput('https://www.bilibili.com.evil.com/video/BV1xx411c7mD'), null);
eq('其它站点不支持', parseBilibiliInput('https://example.com/video/BV1xx411c7mD'), null);
eq('空间链接不支持', parseBilibiliInput('https://space.bilibili.com/123456'), null);
eq('缺少协议不支持', parseBilibiliInput('www.bilibili.com/video/BV1xx411c7mD'), null);
eq('固定 iframe 模板关闭自动播放', bilibiliEmbedUrl('BV1xx411c7mD', 3), 'https://player.bilibili.com/player.html?bvid=BV1xx411c7mD&page=3&autoplay=0&danmaku=0');
eq('iframe 非法 bvid -> null', bilibiliEmbedUrl('bad&autoplay=1', 1), null);
eq('iframe 非法 page 回落 1', bilibiliEmbedUrl('BV1xx411c7mD', 0), 'https://player.bilibili.com/player.html?bvid=BV1xx411c7mD&page=1&autoplay=0&danmaku=0');
eq('观看链接带分 P', bilibiliWatchUrl('BV1xx411c7mD', 2), 'https://www.bilibili.com/video/BV1xx411c7mD?p=2');
eq('观看链接无分 P', bilibiliWatchUrl('BV1xx411c7mD', 1), 'https://www.bilibili.com/video/BV1xx411c7mD');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
