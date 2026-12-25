// 教师后台「内容管理 → 延伸材料」：先搜索词条，选中后才加载编辑器。
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../lib/store';
import { DEFAULT_SYLLABUS, SYLLABUS_LABELS, type SyllabusId } from '../lib/syllabus';
import { cleanExtensionDoc, type ExtensionDoc } from '../lib/extension';
import type { VocabItem } from '../lib/types';

const ExtensionEditor = lazy(() => import('./ExtensionEditor'));

function sameDoc(a: ExtensionDoc | null, b: ExtensionDoc | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function docJson(doc: ExtensionDoc | null | undefined): ExtensionDoc | null {
  return cleanExtensionDoc(doc);
}

export default function ExtensionManager({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void }) {
  const {
    vocab, scopedVocab, overrides, activeSyllabus, setActiveSyllabus,
    replaceVocab, saveOverride,
  } = useStore();
  const [keyword, setKeyword] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<ExtensionDoc | null>(null);
  const [baseline, setBaseline] = useState<ExtensionDoc | null>(null);
  const [editorEpoch, setEditorEpoch] = useState(0);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const selected = useMemo(() => scopedVocab.find((i) => i.id === selectedId) ?? null, [scopedVocab, selectedId]);
  const normalizedDraft = useMemo(() => docJson(draft), [draft]);
  const dirty = !sameDoc(normalizedDraft, baseline);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const prevSyllabusRef = useRef(activeSyllabus);
  const selectedRef = useRef<VocabItem | null>(selected);
  selectedRef.current = selected;

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  // 未保存时关闭/刷新页面要拦住。
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);

  const resetSelection = useCallback(() => {
    setKeyword('');
    setSelectedId(null);
    setDraft(null);
    setBaseline(null);
    setMsg(null);
    setEditorEpoch((n) => n + 1);
  }, []);

  // 切换大纲：有未保存修改先确认；取消则把大纲切回去。确认后清空搜索/选中回未选。
  useEffect(() => {
    const prev = prevSyllabusRef.current;
    if (prev === activeSyllabus) return;
    if (dirtyRef.current) {
      const ok = window.confirm('当前延伸材料有未保存的修改，切换大纲将丢弃这些修改。确定要切换吗？');
      if (!ok) {
        setActiveSyllabus(prev as SyllabusId);
        return;
      }
    }
    prevSyllabusRef.current = activeSyllabus;
    resetSelection();
  }, [activeSyllabus, resetSelection, setActiveSyllabus]);

  const results = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    if (!q) return [];
    return scopedVocab.filter((item) => {
      if (item.term.toLowerCase().includes(q)) return true;
      if ((item.chinese ?? '').toLowerCase().includes(q)) return true;
      return (item.aliases ?? []).some((a) => a.toLowerCase().includes(q));
    });
  }, [keyword, scopedVocab]);

  const overrideFor = useCallback((id: string) => overrides.find((o) => o.item_id === id) ?? null, [overrides]);

  const editMode = useMemo((): 'base' | 'override-add' | 'readonly' | 'missing' => {
    if (!selected) return 'missing';
    if (activeSyllabus === DEFAULT_SYLLABUS) return 'base';
    const o = overrideFor(selected.id);
    if (o?.op === 'add') return 'override-add';
    if (selected.syllabus !== activeSyllabus) return 'readonly';
    return 'base';
  }, [selected, activeSyllabus, overrideFor]);

  const confirmDiscard = (): boolean => {
    if (!dirtyRef.current) return true;
    return window.confirm('当前延伸材料有未保存的修改，继续将丢弃这些修改。确定吗？');
  };

  const selectItem = (item: VocabItem) => {
    if (item.id === selectedId) return;
    if (!confirmDiscard()) return;
    const base = docJson(item.extension);
    setSelectedId(item.id);
    setDraft(base);
    setBaseline(base);
    setMsg(null);
    setEditorEpoch((n) => n + 1);
  };

  const discard = () => {
    if (!dirty) return;
    if (!window.confirm('确定放弃未保存的修改，恢复到上次保存的内容吗？')) return;
    setDraft(baseline);
    setMsg(null);
    setEditorEpoch((n) => n + 1);
  };

  const clearMaterial = () => {
    if (editMode === 'readonly') return;
    if (!window.confirm(selected?.extension ? `确定清空「${selected.term}」的延伸材料吗？\n保存前仍可以通过「放弃修改」恢复。` : '当前材料已经是空的。')) return;
    setDraft(null);
    setMsg(null);
    setEditorEpoch((n) => n + 1);
  };

  const save = async () => {
    const item = selectedRef.current;
    if (!item || editMode === 'readonly' || editMode === 'missing' || saving) return;
    const next = docJson(draft);
    if (sameDoc(next, baseline)) {
      setMsg({ kind: 'ok', text: '没有改动。' });
      return;
    }
    const immediate = editMode === 'override-add';
    if (immediate && !window.confirm(
      '这是 0495 专属词条。它的延伸材料保存在 0495 的覆盖层，保存后会立即对 0495 生效，不经过「发布新版本」。\n\n确定现在保存吗？',
    )) return;
    setSaving(true);
    setMsg(null);
    try {
      if (editMode === 'override-add') {
        const o = overrideFor(item.id);
        if (!o || o.op !== 'add') throw new Error('找不到这条 0495 专属词条的覆盖记录');
        await saveOverride(item.id, 'add', { ...o.patch, extension: next });
      } else {
        const updated: VocabItem = { ...item };
        if (next) updated.extension = next; else delete updated.extension;
        replaceVocab(vocab.map((i) => (i.id === item.id ? updated : i)));
      }
      setBaseline(next);
      setDraft(next);
      setEditorEpoch((n) => n + 1);
      setMsg({
        kind: 'ok',
        text: immediate
          ? next
            ? '已保存。这是 0495 专属词条的覆盖层内容，已立即对 0495 生效，不需要也不会经过词库发布。'
            : '已清空并保存。这项改动已立即对 0495 生效，不需要也不会经过词库发布。'
          : next
            ? '已保存，尚未发布。请到「批量导入 → 发布新版本」发布，学生端才会看到。'
            : '已清空并保存，尚未发布。请到「批量导入 → 发布新版本」发布，学生端才会看到变化。',
      });
    } catch (e) {
      setMsg({ kind: 'err', text: `保存失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setSaving(false);
    }
  };

  const canEdit = editMode === 'base' || editMode === 'override-add';

  return (
    <div className="ext-manager">
      <div className="row ext-manager-head" style={{ alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.8rem', flexWrap: 'wrap' }}>
        <div>
          <h2 style={{ margin: 0 }}>延伸材料</h2>
          <p className="muted ext-manager-intro">
            给教学词条附加教师自编的图文、表格、视频（本地 MP4 或 B 站）。这里只编辑内容，不改词条、题库、练习记录；{editMode === 'override-add' ? '0495 专属补充条目直接保存到覆盖层（立即生效），其余条目保存后需发布新版本。' : '保存后需发布新版本。'}
          </p>
        </div>
        <span className="badge">{SYLLABUS_LABELS[activeSyllabus] ?? activeSyllabus}</span>
      </div>

      <div className="ext-search-row">
        <label htmlFor="ext-search" className="sr-only">搜索词条</label>
        <input
          id="ext-search"
          type="search"
          placeholder="搜索词条：英文术语、中文或别名…"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          autoComplete="off"
        />
        {keyword ? <button type="button" className="secondary small" onClick={() => setKeyword('')}>清除搜索</button> : null}
      </div>

      {!keyword.trim() ? (
        <div className="card ext-empty">
          <p style={{ margin: 0 }}>输入词条的英文、中文或别名开始查找，选中词条后编辑它的延伸材料。</p>
          <p className="muted" style={{ margin: '0.4rem 0 0' }}>当前范围内共 {scopedVocab.length} 条词条 · {scopedVocab.filter((i) => !!cleanExtensionDoc(i.extension)).length} 条已有延伸材料</p>
        </div>
      ) : results.length === 0 ? (
        <div className="card ext-empty">
          <p style={{ margin: 0 }}>没有找到匹配「{keyword.trim()}」的词条。</p>
          <p className="muted" style={{ margin: '0.4rem 0 0' }}>当前只搜索「{SYLLABUS_LABELS[activeSyllabus] ?? activeSyllabus}」范围内的词条；可以换个关键词，或先到顶部切换大纲。</p>
        </div>
      ) : (
        <div className="card ext-results" aria-label="搜索结果">
          <div className="ext-results-head">找到 {results.length} 条{results.length > 80 ? '（仅显示前 80 条，可继续输入缩小范围）' : ''}</div>
          <ul className="ext-result-list">
            {results.slice(0, 80).map((item) => {
              const has = !!cleanExtensionDoc(item.extension);
              const active = item.id === selectedId;
              const o = activeSyllabus !== DEFAULT_SYLLABUS ? overrides.find((x) => x.item_id === item.id) : undefined;
              const readOnly = activeSyllabus !== DEFAULT_SYLLABUS && o?.op !== 'add' && item.syllabus !== activeSyllabus;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    className={`ext-result-item${active ? ' is-active' : ''}`}
                    onClick={() => selectItem(item)}
                    aria-pressed={active}
                  >
                    <span className="ext-result-main">
                      <strong>{item.term}</strong>
                      {item.chinese ? <span className="ext-result-cn">{item.chinese}</span> : null}
                    </span>
                    <span className="ext-result-meta">
                      <span>{item.type === 'scholar' ? '学者' : '术语'} · {item.paper}{item.category ? ` / ${item.category}` : ''}{item.unit?.length ? ` · ${item.unit.join('、')}` : ''}</span>
                      <span className="ext-result-badges">
                        {readOnly ? <span className="badge">9699 共用 · 只读</span> : null}
                        <span className={`badge ${has ? 'ext-badge-has' : 'ext-badge-none'}`}>{has ? '有延伸材料' : '无延伸材料'}</span>
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {selected && editMode !== 'missing' ? (
        <div className="card ext-workbench">
          <div className="ext-selected-head">
            <div>
              <div className="ext-selected-title">{selected.term} {selected.chinese ? <span className="muted">· {selected.chinese}</span> : null}</div>
              <div className="muted ext-selected-meta">{selected.type === 'scholar' ? '学者' : '术语'} · {selected.paper}{selected.category ? ` / ${selected.category}` : ''} · ID: {selected.id}</div>
            </div>
            <div className="ext-selected-actions">
              {dirty ? <span className="ext-unsaved-dot">● 未保存</span> : <span className="muted">{baseline ? '已保存内容' : '暂无延伸材料'}</span>}
            </div>
          </div>

          {editMode === 'readonly' ? (
            <div className="ext-readonly-banner">
              <strong>这条词条继承自 9699，延伸材料由两个大纲共用，此处只读。</strong>
              <span> 请切换到大纲 9699，搜索并编辑「{selected.term}」；保存后按 9699 的发布流程发布。0495 专属词条不受影响。</span>
            </div>
          ) : editMode === 'override-add' ? (
            <div className="ext-mode-note">这是 0495 专属词条，它的延伸材料只属于 0495，不影响 9699。它保存在 0495 覆盖层：保存后立即生效，不经过词库发布。</div>
          ) : null}

          {msg ? <div className={`ext-save-msg ${msg.kind === 'err' ? 'is-err' : 'is-ok'}`} role={msg.kind === 'err' ? 'alert' : 'status'}>{msg.text}</div> : null}

          <div className="ext-editor-wrap">
            <Suspense fallback={<div className="ext-editor-loading">正在加载编辑器…</div>}>
              <ExtensionEditor
                key={`${selected.id}:${editorEpoch}`}
                initialDoc={draft}
                onChange={setDraft}
                readOnly={!canEdit}
              />
            </Suspense>
          </div>

          <div className="ext-footer-actions">
            {canEdit ? (
              <>
                <button type="button" onClick={() => void save()} disabled={saving || !dirty}>{saving ? '正在保存…' : '保存材料'}</button>
                <button type="button" className="secondary" onClick={discard} disabled={saving || !dirty}>放弃修改</button>
                <button type="button" className="secondary danger" onClick={clearMaterial} disabled={saving || (!baseline && !normalizedDraft)}>清空材料</button>
                <span className="muted ext-footer-hint">
                  {editMode === 'override-add'
                    ? '这是覆盖层内容：保存后立即对 0495 生效（保存前会再确认）。不会改动词条本体或正在进行的作业。'
                    : '保存只改本机词库草稿并标记“未发布”，不会自动发布，也不会改动正在进行的作业。'}
                </span>
              </>
            ) : (
              <span className="muted">只读词条：如需修改，请到 9699 找到同一词条编辑。</span>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
