// 学生端只读延伸材料渲染器。
// 不引 Tiptap/ProseMirror：JSON 已经过白名单清洗，这里逐节点映射为 React 元素，
// 绝不使用 dangerouslySetInnerHTML；assetId 只在渲染时换成读取地址。
import { memo, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import {
  bilibiliEmbedUrl, bilibiliWatchUrl, cleanExtensionDoc, isAssetId,
  type ExtensionDoc, type ExtensionMark, type ExtensionNode,
} from '../lib/extension';
import { mediaUrl } from '../lib/vocabMedia';

type Attrs = Record<string, unknown>;

function numAttr(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

function VideoBlock({ attrs }: { attrs: Attrs }) {
  const [failed, setFailed] = useState(false);
  const assetId = isAssetId(attrs.assetId) ? attrs.assetId : null;
  const posterId = isAssetId(attrs.posterAssetId) ? attrs.posterAssetId : null;
  const title = typeof attrs.title === 'string' ? attrs.title : '';
  if (!assetId) return null;
  return (
    <figure className="ext-video-block">
      {failed ? (
        <div className="ext-media-failed" role="status">视频暂时无法加载，请稍后再试。</div>
      ) : (
        <video
          className="ext-video"
          src={mediaUrl(assetId)}
          poster={posterId ? mediaUrl(posterId) : undefined}
          controls
          playsInline
          preload="metadata"
          width={numAttr(attrs.width)}
          height={numAttr(attrs.height)}
          aria-label={title || '本地视频'}
          onError={() => setFailed(true)}
        >
          你的浏览器无法播放这个视频。
        </video>
      )}
      {title ? <figcaption className="ext-media-caption">{title}</figcaption> : null}
    </figure>
  );
}

function BilibiliBlock({ attrs }: { attrs: Attrs }) {
  const bvid = typeof attrs.bvid === 'string' ? attrs.bvid : '';
  const page = typeof attrs.page === 'number' ? attrs.page : 1;
  const title = typeof attrs.title === 'string' ? attrs.title : '';
  const embed = bilibiliEmbedUrl(bvid, page);
  const watch = bilibiliWatchUrl(bvid, page);
  if (!embed || !watch) return null;
  return (
    <figure className="ext-bili-block">
      <div className="ext-bili-frame">
        <iframe
          src={embed}
          title={title || `B 站视频 ${bvid}`}
          loading="lazy"
          allowFullScreen
          referrerPolicy="strict-origin-when-cross-origin"
        />
      </div>
      <figcaption className="ext-media-caption ext-bili-caption">
        {title ? <span>{title}</span> : <span className="muted">B 站视频 · {bvid}{page > 1 ? ` · P${page}` : ''}</span>}
        <a href={watch} target="_blank" rel="noopener noreferrer">在 B 站打开 ↗</a>
      </figcaption>
    </figure>
  );
}

function applyMarks(text: ReactNode, marks: ExtensionMark[] | undefined, keyBase: string): ReactNode {
  if (!marks?.length) return text;
  return marks.reduce<ReactNode>((acc, mark, i) => {
    switch (mark.type) {
      case 'bold': return <strong key={`${keyBase}-b${i}`}>{acc}</strong>;
      case 'italic': return <em key={`${keyBase}-i${i}`}>{acc}</em>;
      case 'underline': return <u key={`${keyBase}-u${i}`}>{acc}</u>;
      case 'strike': return <s key={`${keyBase}-s${i}`}>{acc}</s>;
      case 'code': return <code key={`${keyBase}-c${i}`}>{acc}</code>;
      case 'link': {
        const href = typeof mark.attrs?.href === 'string' ? mark.attrs.href : '';
        if (!/^https?:\/\//i.test(href)) return acc;
        return <a key={`${keyBase}-l${i}`} href={href} target="_blank" rel="noopener noreferrer">{acc}</a>;
      }
      default: return acc;
    }
  }, text);
}

function renderChildren(node: ExtensionNode, keyBase: string): ReactNode {
  return (node.content ?? []).map((child, i) => renderNode(child, `${keyBase}-${i}`));
}

function renderNode(node: ExtensionNode, key: string): ReactNode {
  const attrs = (node.attrs ?? {}) as Attrs;
  switch (node.type) {
    case 'text':
      return applyMarks(node.text ?? '', node.marks, key);
    case 'paragraph':
      return <p key={key}>{renderChildren(node, key)}</p>;
    case 'heading': {
      const level = attrs.level === 3 ? 3 : 2;
      return level === 3
        ? <h3 key={key} className="ext-h3">{renderChildren(node, key)}</h3>
        : <h2 key={key} className="ext-h2">{renderChildren(node, key)}</h2>;
    }
    case 'bulletList':
      return <ul key={key}>{renderChildren(node, key)}</ul>;
    case 'orderedList': {
      const start = typeof attrs.start === 'number' && attrs.start > 0 ? attrs.start : 1;
      return <ol key={key} start={start !== 1 ? start : undefined}>{renderChildren(node, key)}</ol>;
    }
    case 'listItem':
      return <li key={key}>{renderChildren(node, key)}</li>;
    case 'blockquote':
      return <blockquote key={key}>{renderChildren(node, key)}</blockquote>;
    case 'codeBlock': {
      const lang = typeof attrs.language === 'string' ? attrs.language.replace(/[^\w+#.-]/g, '') : '';
      const code = (node.content ?? []).map((c) => c.text ?? '').join('');
      return <pre key={key} className="ext-code-block"><code className={lang ? `language-${lang}` : undefined}>{code}</code></pre>;
    }
    case 'horizontalRule':
      return <hr key={key} />;
    case 'hardBreak':
      return <br key={key} />;
    case 'table': {
      const rows = (node.content ?? []).filter((c) => c.type === 'tableRow');
      return (
        <div key={key} className="ext-table-wrap" role="region" aria-label="延伸材料表格" tabIndex={0}>
          <table className="ext-table">
            <tbody>{rows.map((row, ri) => renderNode(row, `${key}-r${ri}`))}</tbody>
          </table>
        </div>
      );
    }
    case 'tableRow':
      return <tr key={key}>{renderChildren(node, key)}</tr>;
    case 'tableHeader':
    case 'tableCell': {
      const Tag = node.type === 'tableHeader' ? 'th' : 'td';
      const colSpan = typeof attrs.colspan === 'number' && attrs.colspan > 1 ? Math.min(100, Math.round(attrs.colspan)) : undefined;
      const rowSpan = typeof attrs.rowspan === 'number' && attrs.rowspan > 1 ? Math.min(100, Math.round(attrs.rowspan)) : undefined;
      const align = attrs.align === 'center' || attrs.align === 'right' ? attrs.align : undefined;
      return <Tag key={key} colSpan={colSpan} rowSpan={rowSpan} style={align ? { textAlign: align } : undefined}>{renderChildren(node, key)}</Tag>;
    }
    case 'image': {
      const assetId = isAssetId(attrs.assetId) ? attrs.assetId : null;
      const src = assetId ? mediaUrl(assetId) : (typeof attrs.src === 'string' && /^https:\/\//i.test(attrs.src) ? attrs.src : '');
      if (!src) return null;
      const width = numAttr(attrs.width);
      const height = numAttr(attrs.height);
      const style = width ? ({ maxWidth: '100%', width: `${Math.min(width, 1600)}px`, height: 'auto' } as CSSProperties) : undefined;
      return (
        <img
          key={key}
          className="ext-image"
          src={src}
          alt={typeof attrs.alt === 'string' ? attrs.alt : ''}
          title={typeof attrs.title === 'string' ? attrs.title : undefined}
          width={width}
          height={height}
          style={style}
          loading="lazy"
          decoding="async"
          draggable={false}
        />
      );
    }
    case 'video':
      return <VideoBlock key={key} attrs={attrs} />;
    case 'bilibiliVideo':
      return <BilibiliBlock key={key} attrs={attrs} />;
    default:
      return null;
  }
}

function ExtensionMaterialImpl({ doc, className }: { doc: ExtensionDoc | null | undefined; className?: string }) {
  const clean = useMemo(() => cleanExtensionDoc(doc), [doc]);
  if (!clean) return null;
  return (
    <section className={`ext-material${className ? ` ${className}` : ''}`} aria-label="延伸材料" data-extension-material="">
      <div className="ext-material-title">延伸材料</div>
      <div className="ext-material-body">
        {(clean.content ?? []).map((n, i) => renderNode(n, `ext-${i}`))}
      </div>
    </section>
  );
}

export default memo(ExtensionMaterialImpl);
