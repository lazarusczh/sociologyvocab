// 日常练习的「范围」状态钩子（2026-12-21）
//
// 把「默认范围（班名推出）→ 学生手动调整 → 教师本周推荐」三层的优先级、持久化、
// 过期与「本周内不再提示」都收在这里，8 个日常练习组件与 PracticeScopeCard 共用。
// 纯逻辑在 scope.ts；本文件只做 React 状态与 localStorage 读写。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from './store';
import {
  defaultScopeForClass,
  isAllScope,
  normalizeScope,
  recToScope,
  resolvePracticeScope,
  sameScope,
  unitCountOf,
  weekStartKey,
  type PracticeScopePref,
  type Scope,
  type ScopeSource,
  type ScopeTag,
} from './scope';
import { loadPracticeScopePref, savePracticeScopePref } from './storage';
import type { PracticeRecRow } from './cloud';

export interface PracticeScopeApi {
  /** 当前生效的范围 */
  scope: Scope;
  /** 当前大纲 / 本练习可用的考卷（按顺序） */
  allPapers: string[];
  source: ScopeSource;
  tag: ScopeTag;
  isDefault: boolean;
  isAll: boolean;
  unitCount: number;
  /** 本班本周的推荐（没有为 null） */
  rec: PracticeRecRow | null;
  /** 推荐折算成范围后的结果（受当前可用考卷约束） */
  recScope: Scope | null;
  /** 已采用旧版推荐、教师周中更新了 → 显示「老师更新了」条 */
  recUpdated: boolean;
  modalOpen: boolean;
  /** 轻提示文案（自动消失） */
  note: string;
  notify: (msg: string) => void;
  /** 学生手动改范围（跨天记住；会放弃已采用的推荐快照） */
  setScopeManual: (next: Scope) => void;
  /** 恢复本班默认范围（并清掉手动 / 推荐快照） */
  resetToDefault: () => void;
  /** 采用本周推荐（不开始做题） */
  acceptRec: () => void;
  /** 采用本周推荐并立刻开始一轮（等范围状态落地后 startTick 自增，组件用 effect 调 start） */
  acceptRecAndStart: () => void;
  /** 自增序号：每次弹窗主按钮「用推荐范围开始练习」且新范围已生效后 +1；组件 watch 它来开始一轮 */
  startTick: number;
  /** 应用老师更新后的推荐 */
  applyRecUpdate: () => void;
  /** 弹窗里「暂不使用」：week = 本周内不再提示；next = 下次再提醒我 */
  dismissRec: (mode: 'week' | 'next') => void;
  closeModal: () => void;
}

/**
 * 日常练习范围状态（由 8 个日常练习组件在准备屏无条件调用一次）。
 *   @param availablePapers 本练习实际可用的考卷（不传 = store 的 papers）。定义题的题库可能缺卷。
 * 「用推荐范围开始练习」：acceptRecAndStart() 自增 startTick；组件 watch startTick 调自己的 start()，
 * 此时本次渲染的 scope / filtered 已是推荐范围（避免旧闭包）。
 */
export function usePracticeScope(availablePapers?: string[]): PracticeScopeApi {
  const { studentClass, studentClassLoaded, classRec, classRecLoaded, refreshClassRec, papers, authUser } = useStore();

  const availKey = availablePapers ? availablePapers.join('|') : '';
  const allPapers = useMemo(() => {
    const avail = availKey ? availKey.split('|') : [];
    return avail.length ? avail : papers;
  }, [availKey, papers]);

  const weekStart = weekStartKey();

  const [pref, setPref] = useState<PracticeScopePref>(() => loadPracticeScopePref());
  // 切换账号后重新读一次（storage 按用户命名空间隔离）
  const uid = authUser?.id ?? '';
  useEffect(() => {
    setPref(loadPracticeScopePref());
  }, [uid]);

  // 进入练习页时刷新一次本周推荐（周中教师更新 → 下次进入即可拿到）
  useEffect(() => {
    if (!studentClassLoaded) return;
    void refreshClassRec();
  }, [refreshClassRec, studentClassLoaded]);

  const rec = classRec && classRec.week_start === weekStart ? classRec : null;

  const defaultScope = useMemo(
    () => defaultScopeForClass(studentClass?.name ?? '', studentClass?.syllabus ?? null, allPapers),
    [studentClass, allPapers],
  );

  // 生效范围：已采用的推荐（本周且有推荐）> 手动的之前范围 > 本班默认（见 scope.ts resolvePracticeScope）
  const resolved = resolvePracticeScope(pref, {
    weekStart,
    rec,
    defaultScope,
    allPapers,
    recSettled: classRecLoaded && studentClassLoaded,
  });
  const { scope, source, recUpdated } = resolved;
  const effPref = resolved.pref;

  // 本周已过 / 推荐被老师撤回：把清理后的偏好（回到之前的手动范围或默认）写回本地
  useEffect(() => {
    if (resolved.needsCleanup) {
      setPref(resolved.pref);
      savePracticeScopePref(resolved.pref);
    }
  }, [resolved]);

  const isAll = isAllScope(scope, allPapers);
  const isDefault = sameScope(scope, defaultScope);
  const tag: ScopeTag =
    source === 'rec' ? '本周推荐' : isAll ? '全部考卷' : source === 'default' ? '本班默认' : '自定义范围';
  const unitCount = unitCountOf(scope);

  const recScope = useMemo(() => (rec ? recToScope(rec.units) : null), [rec]);

  // ---- 轻提示 ----
  const [note, setNote] = useState('');
  const noteTimer = useRef<number | null>(null);
  const notify = useCallback((msg: string) => {
    setNote(msg);
    if (noteTimer.current) window.clearTimeout(noteTimer.current);
    noteTimer.current = window.setTimeout(() => setNote(''), 2800);
  }, []);
  useEffect(
    () => () => {
      if (noteTimer.current) window.clearTimeout(noteTimer.current);
    },
    [],
  );

  // ---- 推荐弹窗：进入练习页时最多自动弹一次 ----
  const [modalOpen, setModalOpen] = useState(false);
  const autoShown = useRef(false);
  useEffect(() => {
    if (autoShown.current) return;
    if (!studentClassLoaded || !classRecLoaded) return;
    autoShown.current = true;
    if (!rec) return;
    if (source === 'rec') return; // 已采用（含已采用旧版，等待「应用更新」）
    if (effPref.dismissedWeek === weekStart) return; // 本周内不再提示
    setModalOpen(true);
  }, [studentClassLoaded, classRecLoaded, rec, source, effPref.dismissedWeek, weekStart]);

  const persist = useCallback((next: PracticeScopePref) => {
    setPref(next);
    savePracticeScopePref(next);
  }, []);

  const setScopeManual = useCallback(
    (next: Scope) => {
      persist({ ...effPref, manual: true, scope: normalizeScope(next, allPapers), accepted: undefined });
    },
    [effPref, allPapers, persist],
  );

  const resetToDefault = useCallback(() => {
    persist({ ...effPref, manual: false, scope: undefined, accepted: undefined });
    notify('已恢复本班默认范围');
  }, [effPref, persist, notify]);

  const acceptRec = useCallback(() => {
    if (!rec || !recScope) return;
    const prev = effPref.manual && effPref.scope ? { manual: true, scope: effPref.scope } : effPref.accepted?.prev;
    persist({
      ...effPref,
      manual: false,
      scope: undefined,
      accepted: { weekStart, updatedAt: rec.updated_at, scope: recScope, prev },
    });
    setModalOpen(false);
    notify('已应用本周推荐范围');
  }, [rec, recScope, effPref, weekStart, persist, notify]);

  // 「用推荐范围开始练习」：先把范围落地（acceptRec），等下一次渲染（source === 'rec'、新 scope 生效）
  // 再自增 startTick，组件用 effect 调 start() 时闭包里已是最新范围。
  const [pendingStart, setPendingStart] = useState(false);
  const [startTick, setStartTick] = useState(0);
  const acceptRecAndStart = useCallback(() => {
    if (!rec || !recScope) return;
    acceptRec();
    setPendingStart(true);
  }, [rec, recScope, acceptRec]);
  useEffect(() => {
    if (!pendingStart) return;
    if (source !== 'rec') return;
    setPendingStart(false);
    setStartTick((t) => t + 1);
  }, [pendingStart, source]);

  const applyRecUpdate = useCallback(() => {
    if (!rec || !recScope) return;
    persist({
      ...effPref,
      manual: false,
      scope: undefined,
      accepted: {
        weekStart,
        updatedAt: rec.updated_at,
        scope: recScope,
        prev: effPref.accepted?.prev ?? (effPref.manual && effPref.scope ? { manual: true, scope: effPref.scope } : undefined),
      },
    });
    notify('已应用更新后的推荐范围');
  }, [rec, recScope, effPref, weekStart, persist, notify]);

  const dismissRec = useCallback(
    (mode: 'week' | 'next') => {
      setModalOpen(false);
      if (mode === 'week') {
        persist({ ...effPref, dismissedWeek: weekStart });
        notify('已关闭：本周内不再提示。推荐入口仍保留在范围卡里');
      }
    },
    [effPref, weekStart, persist, notify],
  );

  const closeModal = useCallback(() => setModalOpen(false), []);

  return {
    scope,
    allPapers,
    source,
    tag,
    isDefault,
    isAll,
    unitCount,
    rec,
    recScope,
    recUpdated,
    modalOpen,
    note,
    notify,
    setScopeManual,
    resetToDefault,
    acceptRec,
    acceptRecAndStart,
    startTick,
    applyRecUpdate,
    dismissRec,
    closeModal,
  };
}
