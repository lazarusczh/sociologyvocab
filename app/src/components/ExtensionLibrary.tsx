// 「资料 → 延伸材料」：只读汇总页。数据来自当前大纲已发布并同步到本机的词条；
// 卡片默认折叠，点开后才挂载正文与播放器；同一时间只展开一张。
import { useEffect, useMemo, useState } from 'react';
import { useStore } from '../lib/store';
import { SYLLABUS_LABELS } from '../lib/syllabus';
import {
  cleanExtensionDoc, extensionStats, extensionSummary, type ExtensionDoc, type ExtensionStats,
} from '../lib/extension';
import type { VocabItem } from '../lib/types';
import ExtensionMaterial from './ExtensionMaterial';

interface MaterialEntry {
  item: VocabItem;
  doc: ExtensionDoc;
  stats: ExtensionStats;
  summary: string;
}

type Filter = 'all' | 'video' | 'novideo';

export default function ExtensionLibrary() {
  const { scopedVocab, activeSyllabus } = useStore();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');

  // 切换大纲：收起、筛选回到全部。页面本身不跨大纲复用。
  useEffect(() => {
    setExpandedId(null);
    setFilter('all');
  }, [activeSyllabus]);

  const entries = useMemo<MaterialEntry[]>(() => {
    const out: MaterialEntry[] = [];
    for (const item of scopedVocab) {
      const doc = cleanExtensionDoc(item.extension);
      if (!doc) continue;
      out.push({ item, doc, stats: extensionStats(doc), summary: extensionSummary(doc, 120) });
    }
    return out;
  }, [scopedVocab]);

  const counts = useMemo(() => {
    let withVideo = 0;
    for (const e of entries) if (e.stats.hasVideo) withVideo++;
    return { all: entries.length, video: withVideo, novideo: entries.length - withVideo };
  }, [entries]);

  const visible = useMemo(() => entries.filter((e) => {
    if (filter === 'video') return e.stats.hasVideo;
    if (filter === 'novideo') return !e.stats.hasVideo;
    return true;
  }), [entries, filter]);

  // 已展开的卡片若因筛选/词库变化不在了，把展开状态也清掉，避免记住已卸载的卡。
  useEffect(() => {
    if (expandedId && !visible.some((e) => e.item.id === expandedId)) setExpandedId(null);
  }, [visible, expandedId]);

  const chooseFilter = (f: Filter) => {
    setExpandedId(null);
    setFilter(f);
  };
  const toggle = (id: string) => setExpandedId((cur) => (cur === id ? null : id));

  return (
    <div className="ext-library">
      <div className="ext-library-head">
        <div>
          <h1 style={{ margin: 0 }}>延伸材料</h1>
          <p className="muted ext-library-intro">
            老师为词条补充的短文、表格与视频，按词条整理。当前范围：{SYLLABUS_LABELS[activeSyllabus] ?? activeSyllabus}（已发布到本机的内容）。
          </p>
        </div>
      </div>

      {entries.length === 0 ? (
        <div className="card ext-empty">
          <p style={{ margin: 0 }}>还没有已发布的延伸材料。</p>
          <p className="muted" style={{ margin: '0.4rem 0 0' }}>老师发布包含延伸材料的新版本并同步到这台设备后，会显示在这里。</p>
        </div>
      ) : (
        <>
          <div className="ext-lib-filters" role="group" aria-label="按是否有视频筛选">
            <button type="button" className={filter === 'all' ? 'active' : ''} aria-pressed={filter === 'all'} onClick={() => chooseFilter('all')}>全部 {counts.all}</button>
            <button type="button" className={filter === 'video' ? 'active' : ''} aria-pressed={filter === 'video'} onClick={() => chooseFilter('video')}>有视频 {counts.video}</button>
            <button type="button" className={filter === 'novideo' ? 'active' : ''} aria-pressed={filter === 'novideo'} onClick={() => chooseFilter('novideo')}>无视频 {counts.novideo}</button>
          </div>

          {visible.length === 0 ? (
            <div className="card ext-empty">
              <p style={{ margin: 0 }}>{filter === 'video' ? '有视频的延伸材料暂时没有。' : '无视频的延伸材料暂时没有。'}</p>
              <button type="button" className="secondary" style={{ marginTop: '0.7rem' }} onClick={() => chooseFilter('all')}>查看全部</button>
            </div>
          ) : (
            <div className="ext-lib-list">
              {visible.map(({ item, doc, stats, summary }, i) => {
                const open = expandedId === item.id;
                const meta = [item.paper, item.category, ...(item.unit ?? [])].filter(Boolean).join(' · ');
                return (
                  <article key={item.id} className={`card ext-lib-card${open ? ' is-open' : ''}`}>
                    <button
                      type="button"
                      className="ext-lib-card-head"
                      onClick={() => toggle(item.id)}
                      aria-expanded={open}
                      aria-controls={`ext-lib-body-${i}`}
                    >
                      <span className="ext-lib-card-main">
                        <span className="ext-lib-terms">
                          <strong>{item.term}</strong>
                          {item.chinese ? <span className="ext-lib-cn">{item.chinese}</span> : null}
                        </span>
                        {meta ? <span className="ext-lib-meta">{meta}</span> : null}
                        {summary ? <span className="ext-lib-summary">{summary}</span> : null}
                        <span className="ext-lib-badges">
                          {stats.videos > 0 ? <span className="badge ext-badge-video">视频 {stats.videos}</span> : null}
                          {stats.images > 0 ? <span className="badge ext-badge-image">图片 {stats.images}</span> : null}
                          {stats.tables > 0 ? <span className="badge ext-badge-table">表格 {stats.tables}</span> : null}
                        </span>
                      </span>
                      <span className="ext-lib-toggle" aria-hidden="true">{open ? '收起材料 ▲' : '展开材料 ▼'}</span>
                    </button>
                    {open ? (
                      <div id={`ext-lib-body-${i}`} className="ext-lib-body">
                        <ExtensionMaterial doc={doc} />
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
