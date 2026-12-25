// 教师端延伸材料编辑器（懒加载：只有后台选中词条后才加载 Tiptap）。
// 文档只保存白名单内的 JSON；本地媒体只保存 assetId，读取 URL 在渲染时才拼装。
import { useEffect, useReducer, useRef, useState } from 'react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Image from '@tiptap/extension-image';
import { TableKit } from '@tiptap/extension-table';
import { Node, mergeAttributes } from '@tiptap/core';
import {
  cleanExtensionDoc, isAssetId, isBvid, isSafeHttpUrl, parseBilibiliInput,
  type ExtensionDoc,
} from '../lib/extension';
import {
  MediaUploadError, formatBytes, mediaUrl, uploadVocabMedia,
  type MediaViolation,
} from '../lib/vocabMedia';

// ——— 自定义节点（只在编辑器里用；学生端由 ExtensionMaterial 直接读 JSON 渲染） ———

const AssetImage = Image.extend({
  name: 'image',
  addAttributes() {
    return {
      ...this.parent?.(),
      src: {
        default: null,
        parseHTML: (el: HTMLElement) => el.getAttribute('src'),
        renderHTML: () => ({}),
      },
      assetId: {
        default: null,
        parseHTML: (el: HTMLElement) => el.getAttribute('data-asset-id'),
      },
      width: { default: null, parseHTML: (el: HTMLElement) => el.getAttribute('width') },
      height: { default: null, parseHTML: (el: HTMLElement) => el.getAttribute('height') },
    };
  },
  renderHTML({ node }) {
    const a = node.attrs as Record<string, unknown>;
    const src = isAssetId(a.assetId) ? mediaUrl(a.assetId) : (typeof a.src === 'string' ? a.src : '');
    const attrs: Record<string, unknown> = { src, draggable: 'false' };
    if (a.alt) attrs.alt = a.alt;
    if (a.title) attrs.title = a.title;
    if (a.width) attrs.width = a.width;
    if (a.height) attrs.height = a.height;
    if (isAssetId(a.assetId)) attrs['data-asset-id'] = a.assetId;
    return ['img', mergeAttributes(this.options.HTMLAttributes, attrs)];
  },
});

const VideoNode = Node.create({
  name: 'video',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,
  addAttributes() {
    return {
      assetId: { default: null },
      posterAssetId: { default: null },
      title: { default: null },
      width: { default: null },
      height: { default: null },
    };
  },
  parseHTML() {
    return [{ tag: 'div[data-video-placeholder]' }];
  },
  renderHTML({ node }) {
    const a = node.attrs as Record<string, unknown>;
    return [
      'div',
      { 'data-video-placeholder': 'true', class: 'ext-editor-card', 'data-asset-id': String(a.assetId ?? '') },
      ['span', { class: 'ext-editor-card-icon', contenteditable: 'false' }, '▶'],
      ['span', { class: 'ext-editor-card-text' }, '本地视频', ['span', { class: 'ext-editor-card-sub' }, String(a.title || a.assetId || '')]],
    ];
  },
});

const BilibiliNode = Node.create({
  name: 'bilibiliVideo',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,
  addAttributes() {
    return {
      bvid: { default: null },
      page: { default: 1 },
      title: { default: null },
    };
  },
  parseHTML() {
    return [{ tag: 'div[data-bilibili-placeholder]' }];
  },
  renderHTML({ node }) {
    const a = node.attrs as Record<string, unknown>;
    return [
      'div',
      { 'data-bilibili-placeholder': 'true', class: 'ext-editor-card ext-editor-card-bili', 'data-bvid': String(a.bvid ?? '') },
      ['span', { class: 'ext-editor-card-icon', contenteditable: 'false' }, '▣'],
      ['span', { class: 'ext-editor-card-text' }, 'B 站视频', ['span', { class: 'ext-editor-card-sub' }, `${String(a.bvid ?? '')}${Number(a.page) > 1 ? ` · P${String(a.page)}` : ''}${a.title ? ` · ${String(a.title)}` : ''}`]],
    ];
  },
});

// ——— 上传状态 ———

interface UploadState {
  kind: 'image' | 'video';
  file: File;
  progress: number;
  status: 'uploading' | 'error';
  error?: string;
  violations?: MediaViolation[];
  controller: AbortController;
}

function violationText(v: MediaViolation): string {
  const actual = typeof v.actual === 'number' && v.field === 'size' ? formatBytes(v.actual) : String(v.actual);
  const limit = v.field === 'size' && /^\d+$/.test(v.limit) ? formatBytes(Number(v.limit)) : v.limit;
  if (v.field === 'size' && v.code.includes('TOO_LARGE')) return v.message;
  return `${v.message}${v.actual !== undefined ? `（实际：${actual}；要求：${limit}）` : ''}`;
}

export interface ExtensionEditorProps {
  initialDoc: ExtensionDoc | null;
  onChange: (doc: ExtensionDoc | null) => void;
  readOnly?: boolean;
}

export default function ExtensionEditor({ initialDoc, onChange, readOnly = false }: ExtensionEditorProps) {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const [upload, setUpload] = useState<UploadState | null>(null);
  const [mediaDialog, setMediaDialog] = useState(false);
  const [biliInput, setBiliInput] = useState('');
  const [biliTitle, setBiliTitle] = useState('');
  const [biliError, setBiliError] = useState('');
  const [linkError, setLinkError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pendingKindRef = useRef<'image' | 'video'>('image');
  const aliveRef = useRef(true);
  const uploadRef = useRef<UploadState | null>(null);
  const editorRef = useRef<Editor | null>(null);
  uploadRef.current = upload;

  const insertAtCursor = (ed: Editor, node: Record<string, unknown>) => {
    ed.chain().focus().insertContentAt(ed.state.selection.from, node).run();
  };

  const beginUpload = async (file: File, kind: 'image' | 'video') => {
    uploadRef.current?.controller.abort();
    const controller = new AbortController();
    const initial: UploadState = { kind, file, progress: 0, status: 'uploading', controller };
    uploadRef.current = initial;
    setUpload(initial);
    try {
      const asset = await uploadVocabMedia(file, kind, {
        signal: controller.signal,
        onProgress: (p) => {
          if (!aliveRef.current || uploadRef.current !== initial) return;
          setUpload((u) => (u && u.controller === controller ? { ...u, progress: p } : u));
        },
      });
      if (!aliveRef.current || controller.signal.aborted || !uploadRef.current || uploadRef.current.controller !== controller) return;
      uploadRef.current = null;
      setUpload(null);
      const ed = editorRef.current;
      if (!ed) return;
      if (kind === 'image') {
        insertAtCursor(ed, {
          type: 'image',
          attrs: { assetId: asset.assetId, src: null, alt: file.name.slice(0, 200) },
        });
      } else {
        const title = file.name.replace(/\.[^.]+$/, '').slice(0, 200);
        insertAtCursor(ed, {
          type: 'video',
          attrs: {
            assetId: asset.assetId, title,
            width: asset.width ?? null, height: asset.height ?? null,
          },
        });
      }
    } catch (e) {
      if (!aliveRef.current || uploadRef.current !== initial) return;
      if (e instanceof DOMException && e.name === 'AbortError') {
        uploadRef.current = null;
        setUpload(null);
        return;
      }
      if (e instanceof MediaUploadError) {
        setUpload({ ...initial, status: 'error', error: e.message, violations: e.violations });
      } else {
        setUpload({ ...initial, status: 'error', error: e instanceof Error ? e.message : '上传失败，请重试。' });
      }
    }
  };

  const cancelUpload = () => {
    uploadRef.current?.controller.abort();
    uploadRef.current = null;
    setUpload(null);
  };

  const pickFile = (kind: 'image' | 'video') => {
    pendingKindRef.current = kind;
    if (fileInputRef.current) {
      fileInputRef.current.accept = kind === 'image'
        ? 'image/jpeg,image/png,image/webp,image/gif'
        : '.mp4,video/mp4';
      fileInputRef.current.value = '';
      fileInputRef.current.click();
    }
  };

  const editor = useEditor({
    editable: !readOnly,
    content: (initialDoc ?? { type: 'doc', content: [{ type: 'paragraph' }] }) as never,
    extensions: [
      StarterKit.configure({
        heading: { levels: [2, 3] },
        link: {
          openOnClick: false,
          autolink: true,
          linkOnPaste: true,
          HTMLAttributes: { target: '_blank', rel: 'noopener noreferrer' },
          isAllowedUri: (url: string) => isSafeHttpUrl(url),
        },
      }),
      AssetImage.configure({ inline: false, allowBase64: false }),
      TableKit.configure({ table: { resizable: false } }),
      VideoNode,
      BilibiliNode,
    ],
    onUpdate: ({ editor: ed }) => {
      onChange(cleanExtensionDoc(ed.getJSON()));
    },
    onSelectionUpdate: () => bump(),
    onTransaction: () => bump(),
  });

  editorRef.current = editor;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      uploadRef.current?.controller.abort();
    };
  }, []);

  if (!editor) {
    return <div className="ext-editor-loading">编辑器加载中…</div>;
  }

  const run = (fn: () => boolean) => { fn(); };
  const cmd = (name: string, active?: boolean, disabled = readOnly || !editor.isEditable, onClick?: () => void) => (
    <button
      key={name}
      type="button"
      className={`ext-tool${active ? ' is-active' : ''}`}
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      title={name}
      aria-label={name}
      aria-pressed={active === undefined ? undefined : active}
    >{name}</button>
  );

  const openLink = () => {
    if (readOnly) return;
    const prev = (editor.getAttributes('link').href as string | undefined) ?? '';
    const input = window.prompt('链接地址（http:// 或 https://）', prev);
    if (input === null) return;
    const url = input.trim();
    setLinkError('');
    if (!url) {
      editor.chain().focus().extendMarkRange('link').unsetLink().run();
      return;
    }
    if (!isSafeHttpUrl(url)) {
      setLinkError('链接只支持 http:// 或 https:// 开头的网址。');
      return;
    }
    const chain = editor.chain().focus().extendMarkRange('link').setLink({ href: url });
    chain.run();
  };

  const insertExternalImage = () => {
    const input = window.prompt('图片外链地址（仅支持 https://）', '');
    if (input === null) return;
    const url = input.trim();
    if (!isSafeHttpUrl(url, true)) {
      window.alert('图片外链只支持 https:// 开头的地址。');
      return;
    }
    let alt = '';
    const altInput = window.prompt('图片说明（可留空，用于无障碍阅读）', '');
    if (altInput === null) return;
    alt = altInput.trim();
    insertAtCursor(editor, { type: 'image', attrs: { src: url, alt, assetId: null } });
  };

  const insertBilibili = () => {
    const parsed = parseBilibiliInput(biliInput);
    if (!parsed) {
      setBiliError(/b23\.tv/i.test(biliInput)
        ? '不支持 b23.tv 短链。请在浏览器打开视频后，粘贴地址栏里包含 /video/BV… 的完整链接，或直接输入 BV 号。'
        : '请输入 B 站视频的 BV 号，或包含 /video/BV… 的完整视频链接。');
      return;
    }
    insertAtCursor(editor, {
      type: 'bilibiliVideo', attrs: { bvid: parsed.bvid, page: parsed.page, title: biliTitle.trim() || null },
    });
    setBiliInput('');
    setBiliTitle('');
    setBiliError('');
    setMediaDialog(false);
  };

  const tb = (label: string, _title: string, active: boolean | undefined, action: () => void, disabled = false) =>
    cmd(label, active, readOnly || disabled, action);

  return (
    <div className={`ext-editor${readOnly ? ' is-readonly' : ''}`}>
      {!readOnly && (
        <div className="ext-editor-toolbar" role="toolbar" aria-label="延伸材料编辑工具栏">
          <div className="ext-tool-group">
            {tb('撤销', '撤销', undefined, () => run(() => editor.chain().focus().undo().run()), !editor.can().undo())}
            {tb('重做', '重做', undefined, () => run(() => editor.chain().focus().redo().run()), !editor.can().redo())}
          </div>
          <div className="ext-tool-group">
            {tb('正文', '正文段落', editor.isActive('paragraph'), () => run(() => editor.chain().focus().setParagraph().run()))}
            {tb('H2', '二级标题', editor.isActive('heading', { level: 2 }), () => run(() => editor.chain().focus().toggleHeading({ level: 2 }).run()))}
            {tb('H3', '三级标题', editor.isActive('heading', { level: 3 }), () => run(() => editor.chain().focus().toggleHeading({ level: 3 }).run()))}
          </div>
          <div className="ext-tool-group">
            {tb('B', '加粗', editor.isActive('bold'), () => run(() => editor.chain().focus().toggleBold().run()))}
            {tb('I', '斜体', editor.isActive('italic'), () => run(() => editor.chain().focus().toggleItalic().run()))}
            {tb('U', '下划线', editor.isActive('underline'), () => run(() => editor.chain().focus().toggleUnderline().run()))}
            {tb('S', '删除线', editor.isActive('strike'), () => run(() => editor.chain().focus().toggleStrike().run()))}
            {tb('`code`', '行内代码', editor.isActive('code'), () => run(() => editor.chain().focus().toggleCode().run()))}
          </div>
          <div className="ext-tool-group">
            {tb('• 列表', '无序列表', editor.isActive('bulletList'), () => run(() => editor.chain().focus().toggleBulletList().run()))}
            {tb('1. 列表', '有序列表', editor.isActive('orderedList'), () => run(() => editor.chain().focus().toggleOrderedList().run()))}
            {tb('引用', '引用', editor.isActive('blockquote'), () => run(() => editor.chain().focus().toggleBlockquote().run()))}
            {tb('代码块', '代码块', editor.isActive('codeBlock'), () => run(() => editor.chain().focus().toggleCodeBlock().run()))}
            {tb('—', '分隔线', undefined, () => run(() => editor.chain().focus().setHorizontalRule().run()))}
            {tb('链接', '链接', editor.isActive('link'), openLink)}
          </div>
          <div className="ext-tool-group">
            {tb('表格', '插入 3×3 表格（首行表头）', editor.isActive('table'), () => run(() => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()))}
            {tb('+行', '在下方加一行', undefined, () => run(() => editor.chain().focus().addRowAfter().run()), !editor.isActive('table'))}
            {tb('+列', '在右侧加一列', undefined, () => run(() => editor.chain().focus().addColumnAfter().run()), !editor.isActive('table'))}
            {tb('删行', '删除当前行', undefined, () => run(() => editor.chain().focus().deleteRow().run()), !editor.isActive('table'))}
            {tb('删列', '删除当前列', undefined, () => run(() => editor.chain().focus().deleteColumn().run()), !editor.isActive('table'))}
            {tb('删表', '删除当前表格', undefined, () => run(() => editor.chain().focus().deleteTable().run()), !editor.isActive('table'))}
          </div>
          <div className="ext-tool-group">
            {tb('图片', '上传本地图片', undefined, () => pickFile('image'))}
            {tb('图片外链', '插入 https 图片外链', undefined, insertExternalImage)}
            {tb('视频', '插入本地视频或 B 站视频', undefined, () => { setMediaDialog(true); setBiliError(''); })}
          </div>
        </div>
      )}
      {linkError && !readOnly ? <div className="ext-editor-error" role="alert">{linkError}</div> : null}

      {upload && (
        <div className={`ext-upload-panel${upload.status === 'error' ? ' is-error' : ''}`} role={upload.status === 'error' ? 'alert' : 'status'}>
          {upload.status === 'uploading' ? (
            <>
              <div className="ext-upload-row">
                <span>正在上传{upload.kind === 'video' ? '视频' : '图片'}：<strong>{upload.file.name}</strong></span>
                <span>{Math.round(upload.progress * 100)}%</span>
                <button type="button" className="secondary small" onClick={cancelUpload}>取消上传</button>
              </div>
              <div className="ext-progress" aria-hidden="true"><div style={{ width: `${Math.max(3, Math.round(upload.progress * 100))}%` }} /></div>
            </>
          ) : (
            <>
              <div className="ext-upload-row">
                <strong>上传失败：{upload.file.name}</strong>
                <button type="button" className="secondary small" onClick={() => setUpload(null)}>关闭</button>
              </div>
              {upload.error ? <p className="ext-upload-error-msg">{upload.error}</p> : null}
              {upload.violations && upload.violations.length > 0 ? (
                <ul className="ext-violations">
                  {upload.violations.map((v, i) => <li key={`${v.code}-${i}`}>{violationText(v)}</li>)}
                </ul>
              ) : null}
              {upload.violations && upload.violations.length > 0 ? (
                <p className="ext-upload-hint">请按上面的要求处理文件后重试：把 MP4 导出为 H.264 视频 + AAC 音频（无声也可以）；大小上限：图片 5 MB，视频 100 MB。</p>
              ) : null}
              <div className="ext-upload-actions">
                <button type="button" className="secondary small" onClick={() => beginUpload(upload.file, upload.kind)}>重试</button>
                <button type="button" className="secondary small" onClick={() => pickFile(upload.kind)}>更换文件</button>
              </div>
            </>
          )}
        </div>
      )}

      <EditorContent editor={editor} className="ext-editor-content" />
      {readOnly ? <div className="ext-editor-readonly-note">只读：请在 9699 的对应词条上编辑延伸材料。</div> : null}

      <input
        ref={fileInputRef}
        type="file"
        className="ext-file-input"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void beginUpload(file, pendingKindRef.current);
        }}
      />

      {mediaDialog && !readOnly && (
        <div className="ext-modal-mask" role="dialog" aria-modal="true" aria-label="插入视频" onMouseDown={(e) => { if (e.target === e.currentTarget) setMediaDialog(false); }}>
          <div className="ext-modal card">
            <div className="ext-modal-head">
              <h3>插入视频</h3>
              <button type="button" className="ghost small" onClick={() => setMediaDialog(false)} aria-label="关闭">✕</button>
            </div>
            <p className="ext-modal-hint">本地视频仅支持 MP4（H.264 视频 + AAC 音频，可无音轨），单个不超过 100 MB；封面、转码暂时不做。</p>
            <div className="ext-modal-section">
              <button type="button" className="secondary" onClick={() => { setMediaDialog(false); pickFile('video'); }}>上传本地视频…</button>
            </div>
            <div className="ext-modal-divider">或者插入 B 站视频</div>
            <div className="ext-modal-section ext-bili-form">
              <label>视频链接或 BV 号
                <input
                  type="text"
                  value={biliInput}
                  placeholder="https://www.bilibili.com/video/BV… 或 BV…"
                  onChange={(e) => { setBiliInput(e.target.value); setBiliError(''); }}
                />
              </label>
              <label>标题（选填）
                <input type="text" value={biliTitle} placeholder="显示在播放器下方" onChange={(e) => setBiliTitle(e.target.value)} />
              </label>
              {biliError ? <div className="ext-editor-error" role="alert">{biliError}</div> : null}
              <button type="button" onClick={insertBilibili} disabled={!biliInput.trim() || !isBvid(parseBilibiliInput(biliInput)?.bvid ?? '')}>插入 B 站视频</button>
              <p className="ext-modal-hint">请填写公开可播放、允许嵌入的 B 站视频；只接受完整视频链接（或 BV 号），不支持短链、番剧/直播/合集地址。播放器不会自动播放。</p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
