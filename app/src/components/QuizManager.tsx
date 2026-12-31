import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../lib/store';
import type { VocabItem, Quiz, QuizSubmission, QuizQuestionType, QuizKind } from '../lib/types';
import { buildQuizQuestions, sampleItems, TYPE_LABELS, KIND_LABELS, formatDuration, isAnswerCorrect, answerText, correctAnswerText, totalPoints, matchingCorrectCount, gradeQuiz, refreshQuestionAliases, correctionBonus, crosswordClueResults, isStatType } from '../lib/quiz';
import { unitListFor } from '../lib/unitMapping';
import { maskEmail } from '../lib/shuffle';
import { copyText } from '../lib/clipboard';
import { createQuiz, updateQuiz, updateQuizQuestions, listQuizzes, listQuizSubmissions, deleteQuiz, listDeveloperIds, listStaffIds, deleteSubmission, countSubmittedByQuizzes, countInProgressByQuizzes, regradeQuizSubmissions, ensureQuizShortCode, listMbTaskLinksForQuiz, listMbRoster, listClassesWithMb, matchMbTask, replaceMbTaskLink, deleteMbTaskLink, fetchMbMarks, writeMbMarks, logMbWrite, logScoreEntry, duplicateQuiz, listAnswerEvents, type MbTaskLinkRow, type ClassMbRow, type RegradeEntry } from '../lib/cloud';
import { restoreQuizDetail, type AnswerEvent } from '../lib/studentScoreExport';
import { hasMalformedAnswers } from '../lib/regradeHints';
import { finalScoreOf } from '../lib/mbStale';
import {
  aliasClusters,
  aliasSnapshotChanged,
  driftLabel,
  scoreDrift,
  type HintSub,
} from '../lib/regradeHints';
import { asGrade, classMatchesGrade, firstPaperNumber, GRADE_OPTIONS, inferGrade, type Grade } from '../lib/mbSync';
import QuizWrongBoard from './QuizWrongBoard';
import ScrollText from './ScrollText';
import { CrosswordClueResults } from './CrosswordAnswer';
import { SYLLABUS_IDS, SYLLABUS_LABELS } from '../lib/syllabus';
import { exportQuizDocx, printQuizPdf, inferHeaderLeft } from '../lib/exportQuiz';
import { resolveStatQuestions, resolveStatQuestionsExplicit, canOfferStatType } from '../lib/statQuestions';
import HomeworkNoticeDialog from './HomeworkNoticeDialog';

// —— ManageBac 同步预览（测验/作业）——
// 与试卷成绩那边同一套视角：以成绩册的行为主，逐行往站内对应。
// 分数口径：测验/作业是标准答案作业 → **写原始分**（取最终分，含迟交罚分/订正加分，与「复制成绩」一致）。
type QuizMbStatus = 'same' | 'diff' | 'empty' | 'noscore' | 'unlinked';

interface QuizMbLine {
  mbName: string;         // 成绩册行上的名字
  mbAlt: string;          // 该行学生列完整文本
  mbScore: string;        // ManageBac 当前值
  email: string | null;   // 由名单反查到的邮箱
  stName: string | null;  // 对应的站内学生
  /** 站内学生 user_id（登分快照的键用它，不用显示名 —— 改名会错位）；对不上站内时为 null */
  userId: string | null;
  finalScore: number | null; // 要写入的值（最终分）
  rawScore: number | null;   // 卷面原始分（仅供参考）
  penalty: number;           // 迟交罚分（非 0 时提示）
  status: QuizMbStatus;
  checked: boolean;          // 是否写入（默认只勾"需要写"的行）
}

interface QuizMbPreview {
  lines: QuizMbLine[];
  orphans: { name: string; score: number }[]; // 站内已交卷、但成绩册里找不到对应行
  rosterCount: number;
  taskName: string;
  maxPts: number;
  at: string;
  elapsedMs?: number;
}

// 创建表单草稿
interface Draft {
  kind: QuizKind;
  title: string;
  selectionMode: 'random' | 'manual';
  paper: string;          // 'all' 或 'Paper N'
  cat: string;            // 次级标签
  units: string[];        // 单元（多选；空数组 = 全部）
  typeFilter: 'all' | 'term' | 'scholar'; // 类型筛选
  questionCount: number;  // 题量（random 模式）
  durationMinutes: number;
  questionTypes: QuizQuestionType[];
  manualIds: string[];    // 手动勾选的词条 id
  itemTypes: Record<string, QuizQuestionType>; // 逐条指定题型（缺省 = 按勾选题型随机分配）
  openAt: string;         // 统一开考时间（'' = 随时可进）
  dueAt: string;          // 作业截止时间
  allowLate: boolean;     // 作业：允许迟交（迟交按罚分规则扣分）
  allowCorrection: boolean; // 作业：是否允许学生订正错题（默认 true）
  lateEnabled: boolean;   // 迟交罚分是否启用
  latePercents: string;   // 每迟一天追加的百分比（逗号分隔，如 "10,20,30,40"）
}

// 纵横填字是「块型题」，且按决策八**只允许作业使用**（随堂测验不提供该题型）
const ALL_TYPES: QuizQuestionType[] = ['spelling', 'choice', 'matching', 'crossword', 'stat_fill', 'stat_choice'];

// 教师默认评分规则（localStorage）：创建作业时快照进 quizzes.grading_rules
const GRADING_RULES_KEY = 'socio_vocab_grading_rules';
const DEFAULT_LATE_PERCENTS = '10,20,30,40';

// 解析逗号分隔的百分比字符串 → 数字数组（非法值过滤；空则返回空数组）
function parsePercents(s: string): number[] {
  return s
    .split(/[,，]/)
    .map((x) => parseInt(x.trim(), 10))
    .filter((n) => Number.isFinite(n) && n >= 0);
}

// 构建 grading_rules 对象（供创建/更新时快照）
// 加分规则暂无可编辑 UI：始终写入内置默认（作业订正全对 → 满分百分比与几何平均取高者）
function buildGradingRules(lateEnabled: boolean, percentsStr: string) {
  return {
    late_penalty: {
      enabled: lateEnabled,
      daily_percents: parsePercents(percentsStr),
    },
    correction_bonus: {
      enabled: true,
      method: 'max_of_two',
      percent: 10,
    },
  };
}

function loadDefaultPercents(): string {
  try {
    return localStorage.getItem(GRADING_RULES_KEY) ?? DEFAULT_LATE_PERCENTS;
  } catch {
    return DEFAULT_LATE_PERCENTS;
  }
}
function saveDefaultPercents(s: string): void {
  try { localStorage.setItem(GRADING_RULES_KEY, s); } catch { /* ignore */ }
}

// 暂存草稿（localStorage）：保存教师未完成填写的表单，可稍后恢复继续编辑
const DRAFT_KEY = 'socio_vocab_quiz_draft';
interface SavedDraft {
  draft: Draft;
  editingId: string | null;
  savedAt: number;
}

// 把已有 Quiz 转成编辑草稿（编辑时预填）
function toDraft(q: Quiz): Draft {
  return {
    kind: q.kind,
    title: q.title,
    selectionMode: q.selection_mode,
    paper: q.papers.length ? q.papers[0] : 'all',
    cat: q.category ?? 'all',
    units: q.units ?? [],
    typeFilter: q.type_filter ?? 'all',
    questionCount: q.question_count,
    durationMinutes: q.duration_minutes,
    questionTypes: q.question_types,
    itemTypes: { ...(q.item_types ?? {}) },
    // 手动模式：从题目快照反推勾选的词条。块型题（匹配 / 填字）的 itemId 只是块内第一个词，
    // 其余词分别在 pairs / crossword.clues 里——必须展开，否则编辑时显示少 5-7 条
    manualIds: q.selection_mode === 'manual'
      ? [...new Set(q.questions.flatMap((x) => {
        if (x.type === 'matching' && x.pairs) return x.pairs.map((p) => p.itemId);
        if (x.type === 'crossword' && x.crossword) return x.crossword.clues.map((cl) => cl.id);
        return [x.itemId];
      }))]
      : [],
    openAt: q.open_at ? toLocalInput(q.open_at) : '',
    dueAt: q.due_at ? toLocalInput(q.due_at) : '',
    allowLate: q.allow_late ?? false,
    allowCorrection: q.allow_correction ?? true, // 旧作业无该字段 → 视为允许订正
    lateEnabled: (q.grading_rules as { late_penalty?: { enabled?: boolean } } | null)?.late_penalty?.enabled ?? true,
    latePercents: ((q.grading_rules as { late_penalty?: { daily_percents?: number[] } } | null)?.late_penalty?.daily_percents ?? [10, 20, 30, 40]).join(','),
  };
}

// ISO 时间 → datetime-local 输入框需要的本地时间字符串
function toLocalInput(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function QuizManager() {
  // `vocab` 全量：用来按 id 反查历史题目（0495 学生做过 9699 时期的题也不能找不到）。
  // `scopedVocab` 当前大纲可见：抽题池只用它，否则 0495 教师能抽到 Paper 4 的词。
  const { vocab, scopedVocab, papers, authUser, unitOrder, activeSyllabus, mySyllabi } = useStore();
  const [quizzes, setQuizzes] = useState<Quiz[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // —— ManageBac 同步（短码 / task 绑定 / 名单）——
  const [shortCode, setShortCode] = useState<string | null>(null);
  const [mbLinks, setMbLinks] = useState<MbTaskLinkRow[]>([]);
  const [mbClasses, setMbClasses] = useState<ClassMbRow[]>([]);
  const [mbRosterCount, setMbRosterCount] = useState<number | null>(null);
  // 年级位：null = 还没法确定（0495 的 G1/G2 只能人选，不允许默认塞一个 A1）
  const [mbGrade, setMbGrade] = useState<Grade | null>(null);
  const [mbBusy, setMbBusy] = useState(false);
  const [mbPreview, setMbPreview] = useState<QuizMbPreview | null>(null); // 同步预览（只读）
  // 未确认成功的行：ok=false 是「没能写入」（定位不到行/没有分数框），ok=true 而没 saved 是「写进去了但回读还没看到」
  const [writeReport, setWriteReport] = useState<{ row: string; ok: boolean; want: string; actual: string; reason?: string; steps?: string[] }[]>([]);
  const [manualCopy, setManualCopy] = useState('');   // 剪贴板被拒时，展示可手动 Ctrl+C 的文本
  const [regenCode, setRegenCode] = useState(false);  // 点「修正」后，回到可重选年级位的状态
  const [msg, setMsg] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  // —— 「另存为补交卷」：给个别学生补做（复制题目快照，不重新组题）——
  const [dupSource, setDupSource] = useState<Quiz | null>(null);
  // —— 首页作业通知：教师手动预览 / 发布 / 撤下 ——
  const [noticeQuiz, setNoticeQuiz] = useState<Quiz | null>(null);
  const closeNoticeDialog = useCallback(() => setNoticeQuiz(null), []);
  const [dupTitle, setDupTitle] = useState('');
  const [dupHours, setDupHours] = useState<number | null>(24);
  const [dupBusy, setDupBusy] = useState(false);
  const [dupResult, setDupResult] = useState<{ title: string; code: string } | null>(null);
  // —— 导出 Word / PDF（只读题目快照，不写库）——
  const [exportSource, setExportSource] = useState<Quiz | null>(null);
  const [exportFormat, setExportFormat] = useState<'docx' | 'pdf'>('docx');
  const [exportBlank, setExportBlank] = useState(true);
  const [exportIncludeContext, setExportIncludeContext] = useState(false);
  const [exportHeaderLeft, setExportHeaderLeft] = useState('');
  const [exportHeaderRight, setExportHeaderRight] = useState('');
  const [exportBusy, setExportBusy] = useState(false);
  const [viewing, setViewing] = useState<Quiz | null>(null); // 正在查看成绩的试卷
  const [analysisOpen, setAnalysisOpen] = useState(false);   // 跨卷全局错题榜视图
  const [subs, setSubs] = useState<QuizSubmission[]>([]);
  const [regrading, setRegrading] = useState(false);
  const [submissionCounts, setSubmissionCounts] = useState<Record<string, number>>({});
  const [activeCounts, setActiveCounts] = useState<Record<string, number>>({}); // 进行中（in_progress）人数
  const [answerEventsBySub, setAnswerEventsBySub] = useState<Record<string, AnswerEvent[]>>({});
  // —— ManageBac 同步 ——
  // 「卷列表的 ManageBac 登分状态」一列已于 2026-12-17 去掉 —— 它读的是 mb_write_log 快照 + 自动登分，
  // 而线上自动登分（browser run）早已失效，快照也不会再更新 ⇒ 整列恒显「未记录登分」，没有参考价值。
  // 现在的「登分之后又有分数变化」提醒统一走后台外壳顶部的 ScoreAlertBanner（ScoreAlertBanner 自己读这些表）。
  // 注意：`mb_write_log` / `logMbWrite` 本身保留 —— 进卷后「我已手动登分」仍会写一份快照，只是列表不再读。
  const [detailUser, setDetailUser] = useState<string | null>(null); // 正在查看答卷详情的学生 user_id
  const [devIds, setDevIds] = useState<Set<string>>(new Set()); // developer 账户 user_id（仅用于「能否删除这条记录」）
  // 教职工账户（teacher + developer）：统计、ManageBac 同步、重判提示都要排除。
  // 教师登录后也会在 quiz_submissions 留记录（试做/自测），那不是学生成绩。
  const [staffIds, setStaffIds] = useState<Set<string>>(new Set());
  const [manualSearch, setManualSearch] = useState(''); // 手动勾选词条的检索词
  const [pendingDraft, setPendingDraft] = useState<SavedDraft | null>(null); // 启动时检测到的暂存草稿
  // 列表按大纲筛选：'all' 之外用 syllabus id。教师可能同时教 9699 与 0495 两种班，
  // 列表混在一起时很难分辨哪些卷属于哪个大纲 —— 默认仍看全部，不改变现有人的习惯。
  const [listSyllabus, setListSyllabus] = useState<'all' | string>('all');
  // 任教班级推出来的默认筛选：只设一次（首次拿到 mySyllabi 时），此后由教师自己切，
  // 否则每次 mySyllabi 数组重建都会把教师手选的筛选顶回去。
  const defaultedListSyllabus = useRef(false);
  useEffect(() => {
    if (defaultedListSyllabus.current) return;
    if (mySyllabi.length !== 1) return; // 一个都没教 / 同时教两个大纲 → 保持「全部」
    defaultedListSyllabus.current = true;
    setListSyllabus(mySyllabi[0]);
  }, [mySyllabi]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const qs = await listQuizzes();
      setQuizzes(qs);
      if (qs.length > 0) {
        const ids = qs.map((q) => q.id);
        // 卷列表只需要「已提交人数」与「进行中人数」；跨卷答卷 / 登分快照不再为列表拉（见上方说明）
        const [submitted, active] = await Promise.all([
          countSubmittedByQuizzes(ids),
          countInProgressByQuizzes(ids),
        ]);
        setSubmissionCounts(submitted);
        setActiveCounts(active);
      } else {
        setSubmissionCounts({});
        setActiveCounts({});
      }
    } catch (e) {
      setError((e as Error).message);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // 重判前检查：口径漂移 + 疑似别名缺口（纯站内计算，不抓 ManageBac，不耗配额）。
  // 只在进入某卷成绩页时算 —— 主列表一次算全部卷会白跑（绝大多数是已同步的卷）。
  // ⚠ 排除教职工账号（teacher + developer），口径与 previewSync 一致。
  const regradeHints = useMemo(() => {
    if (!viewing) return null;
    const itemById = new Map(vocab.map((i) => [i.id, i]));
    const refreshed = refreshQuestionAliases(viewing.questions, itemById);
    // 只有当**别名快照确实落后于当前词库**时，漂移才是教师能处理的信息。
    // 快照已是最新却仍与库里分数不符，说明差异来自代码层归一化的历史变更
    // （例如 2026-09 给 normalizeKey 加了 &→and），改别名也改不动它 —— 不提示。
    const aliasChanged = aliasSnapshotChanged(viewing.questions, refreshed);
    const hints: HintSub[] = subs
      .filter((s) => s.status === 'submitted' && !staffIds.has(s.user_id))
      .map((s) => ({
        id: s.id,
        user_id: s.user_id,
        status: s.status,
        score: s.score,
        name: s.name,
        answers: s.answers,
      }));
    return {
      drift: aliasChanged
        ? scoreDrift(refreshed, hints)
        : { total: hints.length, changed: 0, samples: [] },
      // 阈值 3：同题同一错法要 3 人才提示 —— 2 人可能是各自拼错，
      // 又会把班级小卷刷成满屏提示；够不到阈值的仍能在「错题分析」里看到。
      clusters: aliasClusters(refreshed, hints, 3),
    };
  }, [viewing, subs, vocab, staffIds]);

  // 启动时检测是否有暂存草稿
  useEffect(() => {
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      if (raw) setPendingDraft(JSON.parse(raw) as SavedDraft);
    } catch {
      // 草稿损坏则忽略
    }
  }, []);

  // 暂存草稿
  const saveDraft = () => {
    if (!draft) return;
    const saved: SavedDraft = { draft, editingId, savedAt: Date.now() };
    localStorage.setItem(DRAFT_KEY, JSON.stringify(saved));
    setMsg('已暂存草稿，可稍后继续编辑');
  };

  // 清除草稿
  const clearDraft = () => {
    localStorage.removeItem(DRAFT_KEY);
    setPendingDraft(null);
  };

  // 恢复草稿
  const restoreDraft = () => {
    if (!pendingDraft) return;
    setDraft(pendingDraft.draft);
    setEditingId(pendingDraft.editingId);
    clearDraft();
    setMsg('已恢复暂存的草稿');
  };

  const startCreate = () => {
    setDraft({
      kind: 'quiz',
      title: '',
      selectionMode: 'random',
      paper: 'all',
      cat: 'all',
      units: [],
      typeFilter: 'all',
      questionCount: 10,
      durationMinutes: 20,
      questionTypes: ['spelling', 'choice'],
      manualIds: [],
      itemTypes: {},
      openAt: '',
      dueAt: '',
      allowLate: false,
      allowCorrection: true,
      lateEnabled: true,
      latePercents: loadDefaultPercents(),
    });
    setEditingId(null);
    setMsg('');
    setError('');
  };

  const startEdit = (q: Quiz) => {
    setDraft(toDraft(q));
    setEditingId(q.id);
    setMsg('');
    setError('');
  };

  // 当前大纲视图里有没有学者词条：0495 整类屏蔽学者，这时不给「学者」筛选按钮，
  // 否则教师选了它只会得到空题库。
  const hasScholarItem = useMemo(() => scopedVocab.some((i) => i.type === 'scholar'), [scopedVocab]);

  // 列表按大纲筛选后的结果。quizzes.syllabus 是后加的列，历史行是 null ⇒ 视同 9699。
  const visibleQuizzes = useMemo(
    () => (listSyllabus === 'all'
      ? quizzes
      : quizzes.filter((q) => (q.syllabus ?? '9699') === listSyllabus)),
    [quizzes, listSyllabus],
  );
  // 各大纲各有多少份卷：显示在筛选按钮上，让教师一眼看出另一个大纲有没有卷
  const syllabusCounts = useMemo(() => {
    const out: Record<string, number> = {};
    for (const q of quizzes) {
      const k = q.syllabus ?? '9699';
      out[k] = (out[k] ?? 0) + 1;
    }
    return out;
  }, [quizzes]);
  // 筛选条在列表非空时始终显示：多 syllabus 之后它是一等维度，藏起来反而让人以为列表漏了东西。

  // random 模式抽题池：按 考卷 / 主题 / 单元（多选）/ 类型 过滤
  // （此前主题与单元未参与随机抽题，选了单元对抽题不生效，本次一并修正）
  const paperItems = useMemo(
    () => (draft ? scopedVocab.filter((i) =>
      (draft.paper === 'all' || i.paper === draft.paper) &&
      (draft.cat === 'all' || i.category === draft.cat) &&
      (draft.units.length === 0 || (i.unit ?? []).some((u) => draft.units.includes(u))) &&
      (draft.typeFilter === 'all' || i.type === draft.typeFilter),
    ) : []),
    [scopedVocab, draft?.paper, draft?.cat, draft?.units, draft?.typeFilter],
  );
  // 主题列表来源：仅按考卷过滤，避免选了某主题后其它主题从选项中消失
  const paperPool = useMemo(
    () => (draft ? scopedVocab.filter((i) =>
      (draft.paper === 'all' || i.paper === draft.paper) &&
      (draft.typeFilter === 'all' || i.type === draft.typeFilter),
    ) : []),
    [scopedVocab, draft?.paper, draft?.typeFilter],
  );
  const subLabels = useMemo(() => {
    if (!draft || draft.paper === 'all') return [];
    return [...new Set(paperPool.map((i) => i.category).filter(Boolean))];
  }, [draft?.paper, paperPool]);
  const units = useMemo(() => {
    if (!draft) return [];
    return unitListFor(scopedVocab, draft.paper, draft.cat, unitOrder);
  }, [draft?.paper, draft?.cat, scopedVocab, unitOrder]);

  // 干扰项来源池：按类型筛选，保证术语题的干扰项不混入学者（反之亦然）
  const typePool = useMemo(
    () => (draft && draft.typeFilter !== 'all' ? scopedVocab.filter((i) => i.type === draft.typeFilter) : scopedVocab),
    [scopedVocab, draft?.typeFilter],
  );

  // 手动模式下的候选词条（按 paper/cat/unit/类型 筛选 + 检索词过滤）
  // 已勾选的词条稳定置顶，方便教师查看/取消（组内保持原顺序）
  const manualCandidates = useMemo(() => {
    if (!draft) return [];
    const kw = manualSearch.trim();
    const kwLower = kw.toLowerCase();
    const filtered = scopedVocab.filter((i) => {
      if (draft.paper !== 'all' && i.paper !== draft.paper) return false;
      if (draft.cat !== 'all' && i.category !== draft.cat) return false;
      if (draft.units.length > 0 && !(i.unit ?? []).some((u) => draft.units.includes(u))) return false;
      if (draft.typeFilter !== 'all' && i.type !== draft.typeFilter) return false;
      if (kw) {
        const hitTerm = i.term.toLowerCase().includes(kwLower);
        const hitChinese = (i.chinese || '').includes(kw);
        const hitDef = i.definition.toLowerCase().includes(kwLower);
        if (!hitTerm && !hitChinese && !hitDef) return false;
      }
      return true;
    });
    // 稳定分组：已勾选在前、未勾选在后；分组内保持原始相对顺序
    return filtered
      .map((i) => ({ i, picked: draft.manualIds.includes(i.id) }))
      .sort((a, b) => Number(b.picked) - Number(a.picked))
      .map((x) => x.i);
  }, [draft?.paper, draft?.cat, draft?.units, draft?.typeFilter, scopedVocab, manualSearch, draft?.manualIds]);

  const toggleType = (t: QuizQuestionType) => {
    setDraft((d) => {
      if (!d) return d;
      const has = d.questionTypes.includes(t);
      const next = has ? d.questionTypes.filter((x) => x !== t) : [...d.questionTypes, t];
      return { ...d, questionTypes: next };
    });
  };

  const toggleUnit = (u: string) => {
    setDraft((d) => {
      if (!d) return d;
      const has = d.units.includes(u);
      return { ...d, units: has ? d.units.filter((x) => x !== u) : [...d.units, u] };
    });
  };

  const toggleManual = (id: string) => {
    setDraft((d) => {
      if (!d) return d;
      const has = d.manualIds.includes(id);
      return { ...d, manualIds: has ? d.manualIds.filter((x) => x !== id) : [...d.manualIds, id] };
    });
  };

  const submit = async () => {
    if (!draft) return;
    setError('');
    setMsg('');
    if (!draft.title.trim()) { setError('请填写标题'); return; }

    let items: VocabItem[];
    if (draft.selectionMode === 'random') {
      if (draft.questionCount < 1) { setError('题量至少为 1'); return; }
      items = sampleItems(paperItems, draft.questionCount);
      if (items.length === 0) { setError('该范围内没有可用词条'); return; }
    } else {
      items = vocab.filter((i) => draft.manualIds.includes(i.id));
      if (items.length === 0) { setError('请手动勾选至少一个词条'); return; }
    }

    // 校验：至少勾一种题型，或所选词条全部逐条指定了题型
    const allOverridden = items.every((it) => draft.itemTypes[it.id] !== undefined);
    if (draft.questionTypes.length === 0 && !allOverridden) {
      setError('请至少勾选一种题型（或为每条词条逐条指定题型）');
      return;
    }

    const itemTypes = Object.fromEntries(
      Object.entries(draft.itemTypes).filter(([id]) => items.some((it) => it.id === id)),
    ) as Record<string, QuizQuestionType>;
    const questions = buildQuizQuestions(items, draft.questionTypes, typePool, { itemTypes });
    const statChecked = draft.questionTypes.some(isStatType) || Object.values(itemTypes).some(isStatType);
    const noStatCount = statChecked
      ? items.filter((it) => {
          const ov = itemTypes[it.id];
          // 逐条显式指定数据题型的，以「显式口径」（不受白名单限制）判断有没有数据题
          if (ov && isStatType(ov)) return resolveStatQuestionsExplicit(it).length === 0;
          return resolveStatQuestions(it).length === 0;
        }).length
      : 0;
    const statNote = noStatCount > 0
      ? `；注意：所选词条中 ${noStatCount} 条没有可用数据题，不会被分到数据题型（逐条指定数据题型也不行；自动分配时按常规题型出，只勾数据题型时按选择题出）`
      : '';
    const payload = {
      title: draft.title.trim(),
      kind: draft.kind,
      selection_mode: draft.selectionMode,
      papers: draft.paper === 'all' ? [] : [draft.paper],
      category: draft.cat === 'all' ? null : draft.cat,
      units: draft.units,
      type_filter: draft.typeFilter,
      question_count: totalPoints(questions),
      duration_minutes: draft.durationMinutes,
      // 题型以「实际出到的题」为准：填字块排不下时会有词降级为选择题，
      // 若仍写教师勾选的原集合，学生端确认页显示的题型与实际不符
      question_types: [...new Set(questions.map((q) => q.type))]
        .sort((a, b) => ALL_TYPES.indexOf(a) - ALL_TYPES.indexOf(b)),
      questions,
      open_at: draft.openAt ? new Date(draft.openAt).toISOString() : null,
      due_at: draft.dueAt ? new Date(draft.dueAt).toISOString() : null,
      allow_resume: draft.kind === 'homework',
      allow_late: draft.kind === 'homework' && draft.allowLate,
      // 是否允许订正错题：仅作业（homework）有意义；测验恒 false
      allow_correction: draft.kind === 'homework' && draft.allowCorrection,
      // 评分规则快照：仅作业携带（测验无罚分）；创建时同时记忆教师默认规则
      grading_rules: draft.kind === 'homework' ? buildGradingRules(draft.lateEnabled, draft.latePercents) : null,
      // 归属大纲：0495 只有一张证书，短码不能落成 A1（见 db-migration-run-syllabus.sql）
      syllabus: activeSyllabus,
      // 逐条指定题型（只存显式指定；缺省 = 按勾选题型随机分配）
      item_types: Object.keys(itemTypes).length ? itemTypes : null,
    };
    if (draft.kind === 'homework') saveDefaultPercents(draft.latePercents);

    // 已有交卷的卷子：保存设置时**不重建题目快照**。
    // 早期做法是每次保存都按当前勾选的题型重新生成题目，导致历史答卷的 answers
    // 与题目对不上（2026-11-08「A2 Globalisation #1」的逐题明细因此全部错乱，
    // 只能靠交卷时的 xp_events 还原）。要换题就新建或「另存为补交卷」。
    const originalQuiz = editingId ? quizzes.find((q) => q.id === editingId) : undefined;
    // 保护（in_progress 也保护）：只要已有任何答卷（已交卷或学生正在作答），保存设置时**不重建题目快照**。
    // 不能只信列表加载时的缓存计数——学生可能在教师打开编辑后、点保存前开始作答 ⇒ 保存前实时查一次。
    let submittedCount = editingId ? (submissionCounts[editingId] ?? 0) : 0;
    let activeCount = editingId ? (activeCounts[editingId] ?? 0) : 0;
    let countCheckFailed = false;
    if (editingId && originalQuiz) {
      try {
        const [s, a] = await Promise.all([
          countSubmittedByQuizzes([editingId]),
          countInProgressByQuizzes([editingId]),
        ]);
        submittedCount = s[editingId] ?? 0;
        activeCount = a[editingId] ?? 0;
      } catch {
        // 查不到计数时按保守处理：宁可保持快照不变，也不冒险重建
        countCheckFailed = true;
      }
    }
    const keepSnapshot = Boolean(originalQuiz) && (submittedCount > 0 || activeCount > 0 || countCheckFailed);
    if (originalQuiz && keepSnapshot) {
      payload.questions = originalQuiz.questions;
      payload.question_count = totalPoints(originalQuiz.questions);
      payload.question_types = [...new Set(originalQuiz.questions.map((q) => q.type))]
        .sort((a, b) => ALL_TYPES.indexOf(a) - ALL_TYPES.indexOf(b));
    }

    try {
      if (editingId) {
        await updateQuiz(editingId, payload);
        const parts: string[] = [];
        if (submittedCount > 0) parts.push(`${submittedCount} 份已交卷`);
        if (activeCount > 0) parts.push(`${activeCount} 人正在作答`);
        if (countCheckFailed) parts.push('暂时无法确认答卷数');
        setMsg(
          keepSnapshot
            ? `已保存「${draft.title.trim()}」的设置；该卷已有 ${parts.join('、')}，题目保持不变（要换题请新建或「另存为补交卷」）`
            : `已保存「${draft.title.trim()}」的修改`,
        );
      } else {
        const code = await createQuiz({ ...payload, created_by: authUser?.id ?? null });
        setMsg(`已创建「${draft.title.trim()}」，密码：${code}（请告知学生）${statNote}`);
      }
      setDraft(null);
      setEditingId(null);
      clearDraft();
      refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const viewSubmissions = async (q: Quiz) => {
    setViewing(q);
    setError('');
    setAnswerEventsBySub({});
    try {
      const rows = await listQuizSubmissions(q.id);
      setSubs(rows);
      setDevIds(new Set(await listDeveloperIds()));
      setStaffIds(new Set(await listStaffIds()));
      // 逐题事件：题目快照被重建过的旧答卷靠它还原当时的题型与对错。
      // 每份答卷取「交卷前 3 分钟 ~ 交卷后 15 秒」的小窗口。
      const dated = rows
        .filter((s) => s.submitted_at)
        .map((s) => ({ id: s.id, userId: s.user_id, at: s.submitted_at as string }));
      const per = await Promise.all(
        dated.map(async (d) => {
          const t = new Date(d.at).getTime();
          if (Number.isNaN(t)) return [d.id, [] as AnswerEvent[]] as const;
          const evs = await listAnswerEvents(
            d.userId,
            new Date(t - 180000).toISOString(),
            new Date(t + 15000).toISOString(),
          );
          return [d.id, evs.map((e) => ({
            itemId: e.item_id,
            mode: e.mode,
            correct: e.correct,
            answeredAt: e.answered_at,
          }))] as const;
        }),
      );
      setAnswerEventsBySub(Object.fromEntries(per.filter(([, v]) => v.length > 0)));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  // 删除某条答题记录（RLS 限制：仅 developer 账户的记录可删）
  const removeSubmission = async (id: string) => {
    if (!window.confirm('确认删除这条答题记录？')) return;
    setError('');
    try {
      await deleteSubmission(id);
      setSubs((prev) => prev.filter((s) => s.id !== id));
      setDetailUser(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const remove = async (q: Quiz) => {
    try {
      await deleteQuiz(q.id);
      setConfirmingDelete(null);
      refresh();
      if (viewing?.id === q.id) setViewing(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  // —— 导出 Word / PDF ——
  const openExport = (q: Quiz) => {
    setExportSource(q);
    setExportFormat('docx');
    setExportBlank(true);
    setExportIncludeContext(false);
    setExportHeaderLeft(inferHeaderLeft(q));
    setExportHeaderRight('');
    setError('');
  };

  const confirmExport = async () => {
    if (!exportSource) return;
    setExportBusy(true);
    setError('');
    try {
      const opts = {
        blank: exportBlank,
        includeContext: exportIncludeContext,
        headerLeft: exportHeaderLeft,
        headerRight: exportHeaderRight.trim() || undefined,
      };
      if (exportFormat === 'docx') await exportQuizDocx(exportSource, opts);
      else printQuizPdf(exportSource, opts);
      setExportSource(null);
    } catch (e) {
      setError('导出失败：' + ((e as Error).message || String(e)));
    } finally {
      setExportBusy(false);
    }
  };

  // 另存为补交卷：题目快照原样复制，只换新短码与时间窗口。
  // 用途是「个别学生误交/缺考，只给他一个人补做」——原卷与原成绩完全不受影响。
  const openDuplicate = (q: Quiz) => {
    setDupSource(q);
    setDupTitle(`【补交】${q.title}`);
    setDupHours(q.kind === 'homework' ? 24 : null); // 测验靠限时，不需要截止时间
    setDupResult(null);
    setError('');
  };
  const confirmDuplicate = async () => {
    if (!dupSource) return;
    const title = dupTitle.trim();
    if (!title) {
      setError('补交卷需要一个标题');
      return;
    }
    setDupBusy(true);
    setError('');
    try {
      const code = await duplicateQuiz(dupSource, { title, dueInHours: dupHours, createdBy: authUser?.id ?? null });
      setDupResult({ title, code });
      setDupSource(null);
      refresh();
    } catch (e) {
      setError('另存失败：' + ((e as Error).message || String(e)));
    } finally {
      setDupBusy(false);
    }
  };

  // 重判：用最新容错规则对当前试卷全部已提交卷重新判分，并写回云端。
  // 关键：题目快照的 aliases 不随词库发布自动更新——教师在词库新增/修改容错后，
  // 先用「当前词库」刷新拼写题快照再判分，并把新快照写回，保证学生端历史详情、
  // 后续迟交作答与错题分析都同口径（旧卷此前按快照判错是「没加分」的根因）。
  //
  // ⚠ 订正加分必须**跟着新 score 一起重算**：`correctionBonus(S, M, percent)` 的自变量
  //   就是原始分 S，重判改了 S 而 bonus 不动，最终分就会算错。这也正是
  //   db-migration-regrade-v2.sql 里 bonus 由前端传入（而非 SQL 自己算）的原因。
  //   用户已确认：实测中人工重判都是及时的，不存在「学生先订正、教师后改 alias」的错乱，
  //   故不必为历史数据做特殊规避。
  const regrade = async () => {
    if (!viewing) return;
    // in_progress 保护：有学生正在答题时不刷新题目快照（重判会写回刷新后的 aliases）
    if (subs.some((s) => s.status === 'in_progress')) {
      setError('有学生正在答题（进行中），请等其交卷后再重判——重判会刷新题目快照，可能影响进行中的作答。');
      return;
    }
    const itemById = new Map(vocab.map((i) => [i.id, i]));
    const refreshedQuestions = refreshQuestionAliases(viewing.questions, itemById);
    const questionsChanged = refreshedQuestions.some((q, i) => q !== viewing.questions[i]);
    const maxPoints = totalPoints(refreshedQuestions);
    const percent = viewing.grading_rules?.correction_bonus?.percent ?? 10;
    const grades: Record<string, RegradeEntry> = {};
    for (const s of subs) {
      if (s.status !== 'submitted') continue;
      const score = gradeQuiz(refreshedQuestions, s.answers ?? {});
      // 订正加分口径与 CorrectionPractice.tsx:94-120 完全一致：只有「订正全对」且作业才加分
      const bonus = s.correction?.all_correct && viewing.kind === 'homework'
        ? correctionBonus(score, maxPoints, percent)
        : 0;
      grades[s.id] = { score, bonus };
    }
    try {
      setRegrading(true);
      // 先把最新容错写回快照（即使暂无已交卷，后续迟交/详情/错题榜也同口径）
      if (questionsChanged) {
        await updateQuizQuestions(viewing.id, refreshedQuestions);
        setViewing({ ...viewing, questions: refreshedQuestions });
      }
      if (Object.keys(grades).length === 0) {
        setError(questionsChanged ? '已按当前词库刷新拼写题容错快照，但暂无已提交答卷可重判。' : '没有已提交的答卷可重判。');
        return;
      }
      const n = await regradeQuizSubmissions(viewing.id, grades);
      setSubs(await listQuizSubmissions(viewing.id));
      setMsg(
        questionsChanged
          ? `已按当前词库容错刷新拼写题并重判 ${n} 份答卷。`
          : `已按最新容错规则重判 ${n} 份答卷。`,
      );
    } catch (e) {
      setError(`重判失败：${(e as Error).message}（如尚未执行重判 RPC，请先在 Supabase SQL Editor 运行 db-migration-regrade-v2.sql）`);
    } finally {
      setRegrading(false);
    }
  };

  // 复制成绩，供 ManageBac 用户脚本导入：每行「邮箱<Tab>分数」
  // - 只取已交卷、带邮箱、非教职工账号（teacher / developer）的记录；同一学生多次交卷取最近一次
  // - 分数用最终分（含迟交罚分/订正加分），无结算则为原始分
  const copyGradesForManageBac = async () => {
    if (!viewing) return;
    setError('');
    setMsg('');
    const byUser = new Map<string, QuizSubmission>();
    for (const s of subs) {
      if (s.status !== 'submitted' || !s.email || staffIds.has(s.user_id)) continue;
      const prev = byUser.get(s.user_id);
      if (!prev || (s.submitted_at ?? '') > (prev.submitted_at ?? '')) byUser.set(s.user_id, s);
    }
    const rows = [...byUser.values()];
    if (rows.length === 0) { setError('没有可复制的成绩（需已交卷且有邮箱，且排除教师与测试账号）'); return; }
    const maxPts = totalPoints(viewing.questions);
    const text = rows
      .map((s) => `${s.email}\t${s.grading?.final_score != null ? s.grading.final_score : s.score}`)
      .join('\n');
    try {
      const how = await copyText(text);
      if (how === 'failed') {
        setManualCopy(text);
        setMsg(`剪贴板被此环境拒绝：请在下方文本框里选中后按 Ctrl+C（共 ${rows.length} 条）`);
      } else {
        setMsg(`已复制 ${rows.length} 条到剪贴板（邮箱 + 分数，本次满分 ${maxPts}）`);
      }
      // 记一次「已登分」时间戳：横幅用它提醒「这之后又有学生交卷（迟交）」。
      // 复制成功与否都记 —— 两条路都意味着教师手上的分数就是此刻的分数。
      // ⚠ 记录失败只提示，不影响复制本身。
      try {
        await logScoreEntry(viewing.id, 'copy');
      } catch (e) {
        setMsg((m) => `${m}；但登分时间没记上（${(e as Error).message}），「登分后交卷」提醒会不准`);
      }
    } catch (e) {
      setError('复制失败：' + ((e as Error).message || String(e)));
    }
  };

  // ManageBac：打开某份测验成绩时，载入班级绑定 / 名单人数 / 已绑定 task
  const viewingId = viewing?.id ?? '';
  useEffect(() => {
    if (!viewing || !viewingId) {
      setShortCode(null);
      setMbLinks([]);
      setMbRosterCount(null);
      return;
    }
    const g = inferGrade(viewing.title, firstPaperNumber(viewing.papers), viewing.syllabus);
    setShortCode(viewing.mb_short_code ?? null);
    setMbGrade(g); // 0495 推不出 → null，等教师手选
    setRegenCode(false);
    let alive = true;
    void (async () => {
      try {
        const [cls, links] = await Promise.all([
          listClassesWithMb(),
          listMbTaskLinksForQuiz(viewingId),
        ]);
        if (!alive) return;
        setMbClasses(cls);
        setMbLinks(links);
        // 只在同一 syllabus 的班里找：0495 的班与 9699 的班不是同一份成绩册
        // 年级位推不出（0495）时先不取名单人数 —— 教师选好 G1/G2 后 mbClass 会自动接上
        const sameSyllabus = cls.filter((c) => (c.syllabus ?? '9699') === (viewing.syllabus ?? '9699'));
        const clsHit = (g ? sameSyllabus.find((c) => classMatchesGrade(c.name, g)) : undefined) ?? null;
        setMbRosterCount(clsHit ? (await listMbRoster(clsHit.id)).length : null);
      } catch {
        if (alive) { setMbLinks([]); setMbRosterCount(null); }
      }
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewingId]);

  // 当前年级位对应的班级（班级名含 A1/AS、A2、G1 或 G2；且必须同一 syllabus）
  const mbClass = (mbGrade
    ? mbClasses.find((c) => (c.syllabus ?? '9699') === (viewing?.syllabus ?? '9699') && classMatchesGrade(c.name, mbGrade))
    : undefined) ?? null;

  // 当前班已绑定的那条 task（一份测验在每个班只保留一条）
  const curLink = mbLinks.find((l) => l.class_id === mbClass?.id) ?? null;

  const genShortCode = async () => {
    if (!viewing) return;
    setMbBusy(true);
    setError('');
    setMsg('');
    try {
      const forced = regenCode;
      const code = await ensureQuizShortCode(viewing.id, viewing.title, viewing.papers, mbGrade, forced);
      if (!code) {
        // 0495：G1/G2 推不出，必须手选 —— 说明白，别让人以为是失败
        setError('这份作业属于 0495：G1 / G2 无法自动推断（Paper 1、2 是同一张证书），请先在左边下拉里选好年级。');
        return;
      }
      setShortCode(code);
      setRegenCode(false);
      setViewing((v) => (v ? { ...v, mb_short_code: code } : v));
      setQuizzes((qs) => qs.map((q) => (q.id === viewing.id ? { ...q, mb_short_code: code } : q)));
      setMsg(forced
        ? `已重算为 [${code}] —— 记得把 ManageBac 的 task 名同步改一下`
        : `已生成短码 [${code}]`);
    } catch (e) {
      setError('生成短码失败：' + ((e as Error).message || String(e)));
    } finally {
      setMbBusy(false);
    }
  };

  const copyShortCode = async () => {
    if (!shortCode) return;
    setError('');
    try {
      const how = await copyText(`[${shortCode}]`);
      if (how === 'failed') {
        setManualCopy(`[${shortCode}]`);
        setMsg('剪贴板被此环境拒绝：请在下方文本框里选中后按 Ctrl+C');
      } else {
        setMsg(`已复制 [${shortCode}] —— 粘到 ManageBac 的 task 名里即可`);
      }
    } catch (e) {
      setError('复制失败：' + ((e as Error).message || String(e)));
    }
  };

  // —— ManageBac task 绑定 ——
  // Worker 侧只读抓取；**匹配不到或多条一律停下报告，绝不猜、不写**（设计见《分数同步到ManageBac方案.md》）
  const bindTask = async () => {
    if (!viewing) return;
    if (!mbClass?.mb_class_id) {
      setError('该班还没绑定 ManageBac 成绩册：去「班级管理」贴一次该班的成绩册链接');
      return;
    }
    if (!shortCode) {
      setError('先生成短码，并把它粘进 ManageBac 的 task 名');
      return;
    }
    if (curLink && !confirm(`「${mbClass.name}」现绑定的是「${curLink.mb_task_name ?? curLink.mb_task_id}」，改成新匹配到的 task？`)) return;
    setMbBusy(true);
    setError('');
    setMsg('');
    try {
      const r = await matchMbTask(mbClass.mb_class_id, shortCode);
      if (!r.match) {
        const n = typeof r.taskCount === 'number' ? `（该班当前学期共 ${r.taskCount} 个 task）` : '';
        setError(
          `没有唯一匹配到 task：${r.reason ?? '未命中'}${n}。请检查 ManageBac 里那个 task 名是否含 [${shortCode}]（含方括号），或它是否在另一个学期。`,
        );
        return;
      }
      await replaceMbTaskLink({
        quizId: viewing.id,
        classId: mbClass.id,
        mbClassId: mbClass.mb_class_id,
        mbTaskId: r.match.id,
        mbTaskName: r.match.name,
      });
      setMbLinks(await listMbTaskLinksForQuiz(viewing.id));
      setMsg(`已绑定：${r.match.name}`);
    } catch (e) {
      setError('绑定失败：' + ((e as Error).message || String(e)));
    } finally {
      setMbBusy(false);
    }
  };

  const unbindTask = async (id: string) => {
    if (!viewing) return;
    if (!confirm('解除这条 task 绑定？')) return;
    setError('');
    setMsg('');
    try {
      await deleteMbTaskLink(id);
      setMbLinks(await listMbTaskLinksForQuiz(viewing.id));
      setMsg('已解除 task 绑定');
    } catch (e) {
      setError('解除失败：' + ((e as Error).message || String(e)));
    }
  };

  // —— 读取差异（只读）——
  // 视角与试卷成绩一致：以成绩册的行为主；分数取「最终分」（含迟交罚分/订正加分，与「复制成绩」同口径）。
  const previewSync = async () => {
    if (!viewing) return;
    if (!mbClass?.mb_class_id) {
      setError('该班还没绑定 ManageBac 成绩册：去「班级管理」贴一次该班的成绩册链接');
      return;
    }
    if (!curLink) {
      setError('先点「绑定」，把这份测验和 ManageBac 的 task 对上');
      return;
    }
    setMbBusy(true);
    setError('');
    setMsg('');
    try {
      const [marks, roster] = await Promise.all([
        fetchMbMarks(mbClass.mb_class_id, curLink.mb_task_id),
        listMbRoster(mbClass.id),
      ]);
      const norm = (s: string) => s.replace(/\s+/g, '').toLowerCase();
      const rosterNames = roster
        .map((r) => ({ key: norm(r.mb_name), email: r.email.toLowerCase() }))
        .filter((x) => x.key);

      // 站内：同一学生多次交卷取最近一次（排除教职工账号），分数用最终分
      const byUser = new Map<string, QuizSubmission>();
      for (const s of subs) {
        if (s.status !== 'submitted' || !s.email || staffIds.has(s.user_id)) continue;
        const prev = byUser.get(s.user_id);
        if (!prev || (s.submitted_at ?? '') > (prev.submitted_at ?? '')) byUser.set(s.user_id, s);
      }
      const byEmail = new Map<string, QuizSubmission>();
      for (const s of byUser.values()) byEmail.set((s.email ?? '').toLowerCase(), s);

      const linked = new Set<string>();
      const lines: QuizMbLine[] = (marks.rows ?? []).map((r) => {
        const hay = `${norm(r.name)}|${norm(r.alt)}`;
        const hits = rosterNames.filter((x) => x.key && hay.includes(x.key));
        const email: string | null = hits.length === 1 ? hits[0].email : null;
        const sub = email ? byEmail.get(email) ?? null : null;
        if (email && sub) linked.add(email);
        const finalScore = sub ? (sub.grading?.final_score != null ? sub.grading.final_score : sub.score) : null;
        let status: QuizMbStatus;
        if (!email || !sub) status = email ? 'noscore' : 'unlinked';
        else if (r.score === '') status = 'empty';
        else if (finalScore != null && Number(r.score) === finalScore) status = 'same';
        else status = 'diff';
        return {
          mbName: r.name,
          mbAlt: r.alt,
          mbScore: r.score,
          email,
          stName: sub?.name ?? null,
          userId: sub?.user_id ?? null,
          finalScore,
          rawScore: sub ? sub.score : null,
          penalty: sub?.grading?.penalty ?? 0,
          status,
          checked: status === 'diff' || status === 'empty', // 默认只勾需要写的行
        };
      });

      const orphans = [...byUser.values()]
        .filter((s) => !linked.has((s.email ?? '').toLowerCase()))
        .map((s) => ({
          name: s.name || (s.email ?? ''),
          score: s.grading?.final_score != null ? s.grading.final_score : s.score,
        }));

      setWriteReport([]);
      setMbPreview({
        lines,
        orphans,
        rosterCount: roster.length,
        taskName: curLink.mb_task_name ?? curLink.mb_task_id,
        maxPts: totalPoints(viewing.questions),
        at: new Date().toLocaleTimeString('zh-CN'),
        elapsedMs: marks.elapsedMs,
      });
    } catch (e) {
      setError('读取差异失败：' + ((e as Error).message || String(e)));
    } finally {
      setMbBusy(false);
    }
  };

  const toggleLine = (mbName: string) => {
    setMbPreview((p) =>
      p ? { ...p, lines: p.lines.map((l) => (l.mbName === mbName ? { ...l, checked: !l.checked } : l)) } : p,
    );
  };

  // —— 写入（破坏性：真的改线上成绩册；只改分数框）——
  const writeSync = async () => {
    if (!viewing || !mbPreview || !mbClass?.mb_class_id || !curLink) return;
    const todo = mbPreview.lines.filter((l) => l.checked && (l.status === 'diff' || l.status === 'empty'));
    if (todo.length === 0) {
      setError('没有勾选要写入的行');
      return;
    }
    const go = confirm(
      `将把 ${todo.length} 行分数写入 ManageBac 的「${mbPreview.taskName}」。\n\n`
      + '这是对线上成绩册的实际改动（只改分数框，不动姓名与备注）。确认继续？',
    );
    if (!go) return;
    setMbBusy(true);
    setError('');
    setMsg('');
    try {
      const res = await writeMbMarks(
        mbClass.mb_class_id,
        curLink.mb_task_id,
        todo.map((l) => ({ row: l.mbName, score: String(l.finalScore ?? '') })),
      );
      const verified = res.verified ?? [];
      // 三种结果分开说（2026-09-16）：没能写入 / 写了但未回读到 / 已确认。
      // 混成一句「未确认落库」，教师会把"还在保存"读成"失败"（这次就是这么误判的）。
      const failed = verified.filter((v) => !v.ok);
      const unconfirmed = verified.filter((v) => v.ok && !v.saved);
      const done = verified.length - failed.length - unconfirmed.length;
      const extra = [
        failed.length ? `${failed.length} 行没能写入` : '',
        unconfirmed.length ? `${unconfirmed.length} 行写了两遍都没回读到（逐行步骤见下方排查信息）` : '',
      ].filter(Boolean).join('；');
      setMsg(`已写入并确认 ${done} 行${extra ? `；${extra}` : ''}`);
      // 落一行登分快照（mb_write_log）。
      // ⚠ 只记 saved === true 的行：未确认的行记进去，会让快照与 ManageBac 不一致。
      // ⚠ 键用 user_id（不是 mbName）：显示名改名会错位。
      // 快照失败不影响写入结果本身（分数已经进 ManageBac 了），只提示一句。
      // 2026-12-17：卷列表那列「登分状态」已移除，但快照仍照写（留作审计 / 将来恢复）。
      try {
        const scores: Record<string, string> = {};
        for (const l of todo) {
          const v = verified.find((x) => x.row === l.mbName);
          if (!v || !v.ok || !v.saved) continue;
          if (!l.userId) continue; // 定位不到站内学生的行无法建键，跳过
          scores[l.userId] = String(l.finalScore ?? '');
        }
        if (Object.keys(scores).length > 0) {
          await logMbWrite({
            quizId: viewing.id,
            classId: mbClass.id,
            mbTaskId: curLink.mb_task_id,
            scores,
            source: 'auto',
          });
          // 同一时刻也抬一次「登分水位线」：横幅据此提醒「这之后又有学生交卷」
          await logScoreEntry(viewing.id, 'online');
        }
      } catch (e) {
        setError(`分数已写入，但登分记录没记上（${(e as Error).message}）——「登分后交卷」等提醒可能会不准`);
      }
      // 用云端回读的结果更新表格，不再多跑一次（省额度）
      setMbPreview((p) =>
        p
          ? {
              ...p,
              lines: p.lines.map((l) => {
                const v = verified.find((x) => x.row === l.mbName);
                // 定位失败的行原样不动：那时 actual 是空串，照写会把表格里本来的分数抹成空白
                if (!v || !v.ok) return l;
                return { ...l, mbScore: v.actual, status: v.saved ? 'same' : l.status, checked: !v.saved };
              }),
            }
          : p,
      );
      setWriteReport(
        verified
          .filter((v) => !v.saved)
          .map((v) => ({ row: v.row, ok: v.ok, want: v.want, actual: v.actual, reason: v.reason, steps: v.steps })),
      );
    } catch (e) {
      setError('写入失败：' + ((e as Error).message || String(e)));
    } finally {
      setMbBusy(false);
    }
  };

  /**
   * 「我已手动登分」—— 给油猴脚本 / 手工填分那条兜底路径用。
   *
   * 那条路不经过 `writeMbMarks`，系统无从得知分数已经登上去了，
   * 于是「登分后交卷」等提醒的参照点会落后（点这里把参照点抬到此刻）。
   *
   * 语义 = 「ManageBac 现在与站内一致了」⇒ 快照取**站内当前全量**（不是只取勾选的行）。
   */
  const markManualWritten = async () => {
    if (!viewing || !curLink || !mbClass) return;
    // 与 previewSync 同口径：已交卷、有邮箱、排除教职工账号、同一学生取最近一次
    const byUser = new Map<string, QuizSubmission>();
    for (const s of subs) {
      if (s.status !== 'submitted' || !s.email || staffIds.has(s.user_id)) continue;
      const prev = byUser.get(s.user_id);
      if (!prev || (s.submitted_at ?? '') > (prev.submitted_at ?? '')) byUser.set(s.user_id, s);
    }
    const scores: Record<string, string> = {};
    for (const s of byUser.values()) scores[s.user_id] = String(finalScoreOf(s));
    if (Object.keys(scores).length === 0) {
      setError('这份卷还没有已交卷的学生，没有可标记的分数');
      return;
    }
    const go = confirm(
      `标记为「已在 ManageBac 手动登好分」？\n\n`
      + `将把当前站内 ${Object.keys(scores).length} 名学生的最终分记成登分快照，`
      + `并把「此刻」记为登分时间点 —— 之后再有学生交卷 / 订正 / 用加分卡，顶部横幅才会提醒。\n`
      + '请确认你确实已经把这些分填进 ManageBac 了 —— 这只改记录，不动线上成绩册。',
    );
    if (!go) return;
    setMbBusy(true);
    setError('');
    setMsg('');
    try {
      await logMbWrite({
        quizId: viewing.id,
        classId: mbClass.id,
        mbTaskId: curLink.mb_task_id,
        scores,
        source: 'manual',
      });
      // 同步抬水位线：手动登分同样意味着「ManageBac 到这一刻为止是对的」
      await logScoreEntry(viewing.id, 'manual');
      setMsg(`已标记为手动登分（${Object.keys(scores).length} 人）`);
    } catch (e) {
      setError('标记失败：' + ((e as Error).message || String(e)));
    } finally {
      setMbBusy(false);
    }
  };

  const mbStatusText = (s: QuizMbStatus): string => {
    switch (s) {
      case 'same':
        return '一致';
      case 'diff':
        return '需更新';
      case 'empty':
        return 'ManageBac 里为空';
      case 'noscore':
        return '站内未交卷';
      default:
        return '站内没有对应学生';
    }
  };

  if (analysisOpen) {
    return <QuizWrongBoard onBack={() => setAnalysisOpen(false)} />;
  }

  if (viewing) {
    const detailSubmission = detailUser ? subs.find((s) => s.user_id === detailUser) : null;
    // 只有「旧版格式」的答卷才走还原：正常答卷必须按当前题目判，
    // 否则会把所有正常作答都盖成「选项文本未保留」。
    const restoredDetail = detailSubmission
      && hasMalformedAnswers(viewing.questions, detailSubmission.answers ?? {})
      ? restoreQuizDetail(viewing, detailSubmission, answerEventsBySub[detailSubmission.id])
      : null;
    // 重判前检查（B/C）合并成一张卡片，避免两条提示各占一块、把页面顶乱
    const driftNote = regradeHints ? driftLabel(regradeHints.drift) : null;
    const clusters = regradeHints?.clusters ?? [];
    const shownClusters = clusters.slice(0, 6);
    return (
      <div>
        <div className="card" style={{ marginBottom: '0.8rem' }}>
          <div className="row" style={{ alignItems: 'center' }}>
            <button className="ghost" onClick={() => setViewing(null)}>← 返回</button>
            <h3 style={{ margin: 0 }}>成绩：{viewing.title}</h3>
            <span className="spacer" />
            <button className="ghost" onClick={regrade} disabled={regrading}>
              {regrading ? '重判中…' : '重判'}
            </button>
            <span className="muted" style={{ fontSize: '0.85rem' }}>密码 {viewing.code} · 共 {viewing.question_count} 题</span>
          </div>
        </div>

        {/* 重判前检查：两块提示合并成一张卡（用户要求 BC 同时出现时也不能乱）。
            两块都是纯站内比对——不抓 ManageBac，不耗配额，也不改任何数据。 */}
        {(driftNote || clusters.length > 0) && (
          <div className="card" style={{ marginBottom: '0.8rem', padding: '0.8rem' }}>
            <div className="row" style={{ alignItems: 'center', gap: '0.4rem' }}>
              <strong>重判前检查</strong>
              <span className="badge warn">建议先看</span>
              <span className="spacer" />
              <span className="muted" style={{ fontSize: '0.78rem' }}>只做站内比对，不抓 ManageBac</span>
            </div>

            {driftNote && (
              <div style={{ marginTop: '0.55rem' }}>
                <div className="row tight" style={{ alignItems: 'center' }}>
                  <span className="badge review">口径已变</span>
                  <span style={{ fontSize: '0.88rem' }}>{driftNote}</span>
                </div>
                <div className="muted" style={{ fontSize: '0.8rem', marginTop: '0.2rem' }}>
                  <span>原始分　</span>
                  {regradeHints!.drift.samples.slice(0, 3).map((s) => `${s.name} ${s.from}→${s.to}`).join('，')}
                  {regradeHints!.drift.changed > 3 ? ` 等 ${regradeHints!.drift.changed} 人` : ''}
                </div>
                <div className="muted" style={{ fontSize: '0.78rem', marginTop: '0.2rem' }}>
                  重判只改原始分和订正加分；迟交罚分在交卷时按满分算定，重判不会重算它。
                </div>
              </div>
            )}

            {clusters.length > 0 && (
              <div style={{ marginTop: driftNote ? '0.6rem' : '0.55rem', paddingTop: driftNote ? '0.6rem' : 0, borderTop: driftNote ? '1px dashed var(--border)' : undefined }}>
                <div className="row tight" style={{ alignItems: 'center' }}>
                  <span className="badge review">疑似别名缺口</span>
                  <span style={{ fontSize: '0.88rem' }}>
                    {clusters.length} 处同一错法被多个学生写出，可能是容错规则缺了写法
                  </span>
                </div>
                <ul className="muted" style={{ margin: '0.35rem 0 0', paddingLeft: '1.1rem', fontSize: '0.82rem' }}>
                  {shownClusters.map((c) => (
                    <li key={`${c.itemId}\u0000${c.answer}`}>
                      <strong style={{ color: 'var(--text)' }}>{c.term}</strong>
                      {' · '}
                      {c.users} 人写「{c.answer}」
                      <span>（{c.names.join('、')}{c.users > c.names.length ? ' 等' : ''}）</span>
                    </li>
                  ))}
                  {clusters.length > shownClusters.length && (
                    <li>还有 {clusters.length - shownClusters.length} 处，见「错题分析」</li>
                  )}
                </ul>
                <div className="muted" style={{ fontSize: '0.78rem', marginTop: '0.3rem' }}>
                  这是候选不是结论——也可能是学生都拼错。确认是写法问题时去「词条管理」加别名，再点「重判」。
                </div>
              </div>
            )}
          </div>
        )}

        {error && <div className="card" style={{ marginBottom: '0.8rem', background: 'var(--warn-bg)', borderColor: 'var(--warn)' }}>{error}</div>}
        {msg && <div className="card" style={{ marginBottom: '0.8rem', background: 'var(--ok-bg)', borderColor: 'var(--ok)' }}>{msg}</div>}

        {/* ManageBac 同步：短码 / 班级绑定 / 名单 / task 绑定（设计见《分数同步到ManageBac方案.md》） */}
        <div className="card" style={{ marginBottom: '0.8rem', padding: '0.8rem' }}>
          <div className="row" style={{ alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
            <strong>ManageBac 同步</strong>
            <span className="badge">线上自动同步</span>
            {shortCode && !regenCode ? (
              <>
                <code style={{ fontWeight: 700, fontSize: '1rem' }}>[{shortCode}]</code>
                <button className="ghost" onClick={() => void copyShortCode()}>复制短码</button>
                <button className="ppt-link" onClick={() => setRegenCode(true)}>修正</button>
              </>
            ) : (
              <>
                <select
                  value={mbGrade ?? ''}
                  onChange={(e) => setMbGrade(asGrade(e.target.value))}
                  style={{ width: '5.5rem' }}
                >
                  <option value="" disabled>年级…</option>
                  {GRADE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
                <button className="primary" onClick={() => void genShortCode()} disabled={mbBusy || !mbGrade}>
                  {mbBusy ? '生成中…' : (regenCode ? '按此年级重算' : '生成短码')}
                </button>
                {regenCode && (
                  <button className="ppt-link" onClick={() => setRegenCode(false)}>取消</button>
                )}
              </>
            )}
            <span className="spacer" />
            <span className="muted" style={{ fontSize: '0.8rem' }}>当前班级：{mbClass ? mbClass.name : '未匹配'}</span>
          </div>

          <p className="muted" style={{ margin: '0.45rem 0 0', fontSize: '0.85rem' }}>
            {viewing.papers.length > 0
              ? `年级位由本卷 papers（${viewing.papers.join(' / ')}）推出，可手动改；`
              : '本卷没有 paper 信息，请先在上面选对年级位；'}
            {shortCode
              ? <>把 <code>[{shortCode}]</code> 粘进 ManageBac 的 task 名，再回来绑定。</>
              : '点「生成短码」后把它粘进 ManageBac 的 task 名。'}
          </p>

          <ul className="muted" style={{ margin: '0.45rem 0 0', paddingLeft: '1.1rem', fontSize: '0.85rem' }}>
            <li>
              班级绑定：
              {!mbClass
                ? '未匹配到班级（班级名需含 A1/AS 或 A2）'
                : mbClass.mb_class_id
                  ? `已绑定 ManageBac 班级 ${mbClass.mb_class_id}`
                  : '未绑定 → 去「班级管理」贴一次该班成绩册链接'}
            </li>
            <li>
              名单：
              {mbRosterCount === null
                ? '—'
                : mbRosterCount > 0
                  ? `已导入 ${mbRosterCount} 人`
                  : '未导入 → 去「班级管理」导入 ManageBac 名单 xlsx'}
            </li>
            <li>
              <div className="row" style={{ alignItems: 'center', gap: '0.35rem' }}>
                <span>task 绑定：{!curLink && '未绑定'}</span>
                <span className="spacer" />
                {curLink && (
                  <button className="ppt-link" onClick={() => void unbindTask(curLink.id)}>
                    解绑
                  </button>
                )}
                <button
                  className="primary"
                  style={{ fontSize: '0.8rem', padding: '0.1rem 0.5rem' }}
                  onClick={() => void bindTask()}
                  disabled={mbBusy || !shortCode || !mbClass?.mb_class_id}
                  title={
                    !mbClass?.mb_class_id
                      ? '该班还没绑定 ManageBac 成绩册（去「班级管理」贴链接）'
                      : !shortCode
                        ? '先生成短码'
                        : '按短码在该班 task 列表里精确匹配'
                  }
                >
                  {mbBusy ? '匹配中…' : curLink ? '重新匹配' : '绑定'}
                </button>
              </div>
              {curLink && (
                <div className="muted" style={{ fontSize: '0.76rem', marginTop: '0.15rem' }}>
                  {curLink.mb_task_name ?? curLink.mb_task_id}
                </div>
              )}
            </li>
          </ul>

          {curLink && (
            <div style={{ marginTop: '0.6rem' }}>
              <div className="row" style={{ alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                <strong style={{ fontSize: '0.9rem' }}>同步预览</strong>
                <span className="muted" style={{ fontSize: '0.8rem' }}>
                  （测验/作业写原始分；写入只改 ManageBac 的分数框）
                </span>
                <span className="spacer" />
                {mbPreview && (
                  <button className="ppt-link" onClick={() => setMbPreview(null)}>
                    收起
                  </button>
                )}
                <button className="primary" onClick={() => void previewSync()} disabled={mbBusy}>
                  {mbBusy ? '处理中…' : '读取差异'}
                </button>
              </div>

              {mbPreview && (
                <>
                  <div style={{ overflowX: 'auto' }}>
                    <table className="check-table" style={{ fontSize: '0.82rem', marginTop: '0.4rem' }}>
                      <thead>
                        <tr>
                          <th style={{ width: '2.2rem' }}>写</th>
                          <th>成绩册里的学生</th>
                          <th>MB 当前</th>
                          <th>站内对应</th>
                          <th>最终分</th>
                          <th>原始分</th>
                          <th>结论</th>
                        </tr>
                      </thead>
                      <tbody>
                        {mbPreview.lines.map((l, i) => (
                          <tr key={`${l.mbName}-${i}`}>
                            <td>
                              <input
                                type="checkbox"
                                checked={l.checked}
                                disabled={l.status !== 'diff' && l.status !== 'empty'}
                                onChange={() => toggleLine(l.mbName)}
                                /* 灰掉时必须说明原因，否则会让人以为"点不动就是坏了"（2026-09-21 反馈） */
                                title={
                                  l.status === 'same' ? '与 ManageBac 当前值一致，无需写入'
                                    : l.status === 'noscore' ? '站内还没有这个学生的成绩'
                                      : l.status === 'unlinked' ? '成绩册里找不到对应的站内学生'
                                        : ''
                                }
                              />
                            </td>
                            <td>
                              {l.mbName || <span className="muted">（空）</span>}
                              {l.email && (
                                <span className="muted" style={{ fontSize: '0.72rem' }}> · {maskEmail(l.email)}</span>
                              )}
                            </td>
                            <td>{l.mbScore || '—'}</td>
                            <td>{l.stName ?? <span className="muted">—</span>}</td>
                            <td>{l.finalScore ?? '—'}</td>
                            <td className="muted">
                              {l.rawScore ?? '—'}
                              {l.penalty > 0 ? `（罚 ${l.penalty}）` : ''}
                            </td>
                            <td className={l.status === 'same' ? 'muted' : ''}>{mbStatusText(l.status)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="muted" style={{ margin: '0.35rem 0 0', fontSize: '0.78rem' }}>
                    读取于 {mbPreview.at}
                    {mbPreview.elapsedMs ? ` · 云端用时 ${Math.round(mbPreview.elapsedMs / 1000)} 秒` : ''}
                    {' · '}
                    task：{mbPreview.taskName}
                  </p>
                  <p className="muted" style={{ margin: '0.25rem 0 0', fontSize: '0.78rem' }}>
                    成绩册 {mbPreview.lines.length} 行 · 名单 {mbPreview.rosterCount} 人 · 一致{' '}
                    {mbPreview.lines.filter((l) => l.status === 'same').length}、需更新{' '}
                    {mbPreview.lines.filter((l) => l.status === 'diff').length}、站内未交卷{' '}
                    {mbPreview.lines.filter((l) => l.status === 'noscore').length}、对不上站内{' '}
                    {mbPreview.lines.filter((l) => l.status === 'unlinked').length}
                  </p>
                  {mbPreview.orphans.length > 0 && (
                    <p className="muted" style={{ margin: '0.25rem 0 0', fontSize: '0.78rem' }}>
                      站内已交卷、但成绩册里找不到对应行：
                      {mbPreview.orphans.map((o) => `${o.name}(${o.score})`).join('、')}
                    </p>
                  )}
                  <div className="row" style={{ alignItems: 'center', gap: '0.4rem', marginTop: '0.5rem' }}>
                    <span className="muted" style={{ fontSize: '0.8rem' }}>
                      将写入 {mbPreview.lines.filter((l) => l.checked).length} 行 · 本卷满分 {mbPreview.maxPts}
                    </span>
                    <span className="spacer" />
                    <button
                      onClick={() => void markManualWritten()}
                      disabled={mbBusy}
                      title="用油猴脚本或手工把分数填进 ManageBac 之后点这里，把这一刻记为登分时间点（不改线上成绩册）"
                    >
                      我已手动登分
                    </button>
                    <button
                      className="primary"
                      onClick={() => void writeSync()}
                      disabled={mbBusy || !mbPreview.lines.some((l) => l.checked)}
                    >
                      {mbBusy ? '写入中…' : '写入 ManageBac'}
                    </button>
                  </div>
                  {writeReport.length > 0 && (
                    <div className="muted" style={{ margin: '0.3rem 0 0', fontSize: '0.78rem', color: 'var(--warn, #a07a3a)' }}>
                      <div>以下几行没有确认成功：</div>
                      {writeReport.map((w) => (
                        <div key={w.row} style={{ marginTop: '0.15rem' }}>
                          {w.ok
                            ? `${w.row}：写了 ${w.want}，回读到 ${w.actual || '空'}`
                            : `${w.row}：没能写入${w.reason ? `（${w.reason}）` : ''}`}
                          {/* 写入的每一步：点击拿到焦点 → 清空 → 逐字符键入 → Tab 失焦。
                              卡在哪一环一眼可见，不必再靠猜（原先只有一句"未确认落库"）。 */}
                          {w.steps && w.steps.length > 0 && (
                            <div style={{ paddingLeft: '1rem', opacity: 0.85 }}>{w.steps.join(' → ')}</div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          <hr style={{ border: 'none', borderTop: '1px solid var(--border)', margin: '0.65rem 0 0' }} />

          {/* 兜底通道：保持零凭证、零服务器；按钮与输出格式（邮箱<Tab>分数）为硬约束，不得改动 */}
          <div className="row" style={{ alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem', marginTop: '0.6rem' }}>
            <strong style={{ fontSize: '0.9rem' }}>本地脚本同步</strong>
            <span className="muted" style={{ fontSize: '0.8rem' }}>（兜底 · 零凭证、零服务器）</span>
            <span className="spacer" />
            <button className="ghost" onClick={() => void copyGradesForManageBac()}>
              本地脚本同步
            </button>
          </div>
          <p className="muted" style={{ margin: '0.4rem 0 0', fontSize: '0.8rem' }}>
            复制本次已交卷成绩（每行「邮箱 + 分数」，取最终分），由油猴脚本在 ManageBac 页面粘贴。线上自动同步不可用时的退路。
          </p>
        </div>
        {manualCopy && (
          <div className="card" style={{ marginBottom: '0.8rem', padding: '0.6rem 0.7rem' }}>
            <div className="row" style={{ alignItems: 'center', gap: '0.4rem' }}>
              <strong style={{ fontSize: '0.9rem' }}>手动复制（剪贴板被此环境拒绝）</strong>
              <span className="spacer" />
              <button className="ppt-link" onClick={() => setManualCopy('')}>关闭</button>
            </div>
            <textarea
              readOnly
              value={manualCopy}
              rows={5}
              style={{ width: '100%', marginTop: '0.4rem', fontFamily: 'inherit' }}
              onFocus={(e) => e.currentTarget.select()}
              onClick={(e) => e.currentTarget.select()}
            />
            <p className="muted" style={{ margin: '0.3rem 0 0', fontSize: '0.78rem' }}>
              点一下文本框会全选，再按 Ctrl+C 即可。
            </p>
          </div>
        )}

        {subs.length === 0 ? (
          <div className="card"><div className="empty-state"><p className="muted">暂无学生交卷。</p></div></div>
        ) : (
          <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
            <table className="check-table">
              <thead>
                <tr>
                  <th>姓名</th>
                  <th>邮箱</th>
                  <th>得分</th>
                  <th>订正</th>
                  <th>状态</th>
                  <th>切屏次数</th>
                  <th>离开时长</th>
                  <th>交卷时间</th>
                  <th>答卷</th>
                </tr>
              </thead>
              <tbody>
                {subs.map((s) => {
                  const maxPts = totalPoints(viewing.questions);
                  const finalScore = s.grading?.final_score != null ? s.grading.final_score : s.score;
                  const hasBonus = (s.grading?.bonus ?? 0) > 0;
                  return (
                    <tr key={s.id}>
                      <td>
                        <ScrollText text={s.name || '—'} />
                        {/* 教职工自己试做/自测的答卷不是学生成绩：统计与 ManageBac 同步都已排除，
                            这里仍列出（教师可能想核对），但要标出来源，避免当成学生成绩看。 */}
                        {staffIds.has(s.user_id) && (
                          <span className="badge warn" style={{ fontSize: '0.72rem', marginLeft: '0.35rem' }} title="教职工账号的试做记录，不计入统计与成绩同步">
                            {devIds.has(s.user_id) ? '测试' : '教师'}
                          </span>
                        )}
                      </td>
                      <td className="muted">{s.email ? maskEmail(s.email) : '—'}</td>
                      <td>
                        {s.score} / {maxPts}
                        {s.grading?.penalty != null && s.grading.penalty > 0 && (
                          <span className="muted" style={{ fontSize: '0.75rem', marginLeft: '0.3rem' }} title={`迟交 ${s.grading.late_days ?? 1} 天罚 ${s.grading.penalty} 分`}>
                            → {finalScore}
                          </span>
                        )}
                        {!s.grading?.penalty && hasBonus && (
                          <span className="muted" style={{ fontSize: '0.75rem', marginLeft: '0.3rem' }} title={`订正加分 +${s.grading!.bonus}`}>
                            → {finalScore}
                          </span>
                        )}
                      </td>
                      <td>
                        {s.correction ? (
                          <span className="badge success" style={{ fontSize: '0.8rem' }}>
                            已订正{s.correction.all_correct ? '·全对' : ''}
                          </span>
                        ) : (
                          <span className="muted" style={{ fontSize: '0.8rem' }}>—</span>
                        )}
                      </td>
                      <td>{s.status === 'submitted' ? '已交卷' : '进行中'}</td>
                      <td>{s.leave_count}</td>
                      <td>{s.leave_seconds}s</td>
                      <td className="muted" style={{ fontSize: '0.8rem' }}>{s.submitted_at ? new Date(s.submitted_at).toLocaleString() : '—'}</td>
                      <td>
                        <button onClick={() => setDetailUser(detailUser === s.user_id ? null : s.user_id)}>
                          {detailUser === s.user_id ? '收起' : '查看'}
                        </button>
                        {devIds.has(s.user_id) && (
                          <button className="danger" onClick={() => removeSubmission(s.id)} style={{ marginLeft: '0.4rem' }}>
                            删除
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {detailSubmission && (
          <div className="card" style={{ marginTop: '0.8rem' }}>
            <div className="row" style={{ alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
              <h3 style={{ margin: 0 }}>答卷：{detailSubmission.name || (detailSubmission.email ? maskEmail(detailSubmission.email) : '—')}</h3>
              <span className="spacer" />
              <span className="muted" style={{ fontSize: '0.9rem' }}>
                原始分 {detailSubmission.score} / {totalPoints(viewing.questions)}
                {detailSubmission.grading?.penalty != null && detailSubmission.grading.penalty > 0 && (
                  <span style={{ color: 'var(--warn, #a07a3a)' }}> − 迟交罚 {detailSubmission.grading.penalty}</span>
                )}
                {(detailSubmission.grading?.bonus ?? 0) > 0 && (
                  <span style={{ color: 'var(--success, #2e7d32)' }}> + 订正加分 {detailSubmission.grading!.bonus}</span>
                )}
                {detailSubmission.grading?.final_score != null && detailSubmission.grading.final_score !== detailSubmission.score && (
                  <strong> = 最终 {detailSubmission.grading.final_score}</strong>
                )}
              </span>
            </div>
            {detailSubmission.correction && (
              <div className="card" style={{ marginTop: '0.5rem', padding: '0.5rem 0.7rem', background: 'var(--ok-bg)', borderColor: 'var(--success)' }}>
                <div className="row" style={{ alignItems: 'center' }}>
                  <span style={{ fontSize: '0.9rem' }}>
                    订正记录：{new Date(detailSubmission.correction.submitted_at).toLocaleString()} · 答对 {detailSubmission.correction.score} / {detailSubmission.correction.total}
                    {detailSubmission.correction.all_correct ? ' · 全对' : ''}
                  </span>
                  <span className="spacer" />
                  {detailSubmission.correction.all_correct && (detailSubmission.grading?.bonus ?? 0) > 0 && (
                    <span className="badge success">加分 +{detailSubmission.grading!.bonus}</span>
                  )}
                </div>
                <div style={{ marginTop: '0.4rem', fontSize: '0.85rem', display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
                  {detailSubmission.correction.details.map((d) => {
                    // 词条显示名：优先词库 id；其次题面 term（choice/spelling）、
                    // 匹配块 pairs 或填字块 clues（块型题的 itemId 只是块内第一个词）
                    const term = viewing.questions.flatMap((qq) => {
                      if (qq.type === 'matching' && qq.pairs) return qq.pairs.map((p) => ({ id: p.itemId, label: p.term }));
                      if (qq.type === 'crossword' && qq.crossword) return qq.crossword.clues.map((cl) => ({ id: cl.id, label: cl.term }));
                      return [{ id: qq.itemId, label: qq.term }];
                    }).find((x) => x.id === d.itemId)?.label;
                    return (
                      <div key={d.itemId} style={{ color: d.correct ? 'var(--success)' : 'var(--danger)' }}>
                        {d.correct ? '✓' : '✗'} {term ?? d.itemId}
                        {d.type === 'choice' ? '（选择）' : d.type === 'spelling' ? '（拼写）' : ''}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            {restoredDetail ? (
              <div style={{ marginTop: '0.6rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                <div style={{ border: '1px solid var(--warning, #a6741b)', background: 'var(--warning-bg, #fff7e4)', borderRadius: '0.4rem', padding: '0.5rem 0.7rem', fontSize: '0.85rem' }}>
                  题目快照在交卷之后被重新生成（题型与选项已变），以下按交卷时的逐题记录还原；
                  选择题与匹配题的选项文本没有单独存档，只给出正确答案与对错。
                </div>
                {restoredDetail.map((row, idx) => (
                  <div
                    key={`${row.term}-${idx}`}
                    style={{
                      border: `1px solid ${row.correct ? 'var(--success)' : 'var(--danger)'}`,
                      borderRadius: '0.4rem',
                      padding: '0.5rem 0.7rem',
                      background: row.correct ? 'var(--success-bg)' : 'var(--danger-bg)',
                    }}
                  >
                    <div className="row" style={{ alignItems: 'center', gap: '0.5rem' }}>
                      <span className="muted" style={{ fontSize: '0.8rem' }}>#{idx + 1} · {row.modeLabel}（交卷时）</span>
                      <span className="spacer" />
                      <span style={{ fontWeight: 700, color: row.correct ? 'var(--success)' : 'var(--danger)' }}>
                        {row.correct ? '正确' : '错误'}
                      </span>
                    </div>
                    <div style={{ marginTop: '0.2rem', fontWeight: 600 }}>{row.term || row.prompt}</div>
                    <div style={{ marginTop: '0.3rem', fontSize: '0.85rem' }}>
                      <div>学生作答：<span style={{ color: row.correct ? 'var(--success)' : 'var(--danger)' }}>{row.answer}</span></div>
                      <div>正确答案：<span style={{ color: 'var(--success)' }}>{row.correctText}</span></div>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
            <div style={{ marginTop: '0.6rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              {viewing.questions.map((q, idx) => {
                // 填字块：逐词展示结果（不整块算一题）
                if (q.type === 'crossword' && q.crossword) {
                  const answers = detailSubmission.answers ?? {};
                  const rows = crosswordClueResults(q, answers);
                  const correct = rows.filter((r) => r.correct).length;
                  const allOk = correct === rows.length;
                  return (
                    <div
                      key={q.id}
                      style={{
                        border: `1px solid ${allOk ? 'var(--success)' : 'var(--danger)'}`,
                        borderRadius: '0.4rem',
                        padding: '0.5rem 0.7rem',
                        background: allOk ? 'var(--success-bg)' : 'var(--danger-bg)',
                      }}
                    >
                      <div className="row" style={{ alignItems: 'center', gap: '0.5rem' }}>
                        <span className="muted" style={{ fontSize: '0.8rem' }}>#{idx + 1} · 纵横填字</span>
                        <span className="spacer" />
                        <span style={{ fontWeight: 700, color: allOk ? 'var(--success)' : 'var(--danger)' }}>
                          {correct} / {rows.length} 词正确
                        </span>
                      </div>
                      <CrosswordClueResults q={q} answers={answers} />
                    </div>
                  );
                }
                // 匹配块：按对展示配对结果
                if (q.type === 'matching' && q.pairs) {
                  const answers = detailSubmission.answers ?? {};
                  const correct = matchingCorrectCount(q, answers);
                  const total = q.pairs.length;
                  const allOk = correct === total;
                  return (
                    <div
                      key={q.id}
                      style={{
                        border: `1px solid ${allOk ? 'var(--success)' : 'var(--danger)'}`,
                        borderRadius: '0.4rem',
                        padding: '0.5rem 0.7rem',
                        background: allOk ? 'var(--success-bg)' : 'var(--danger-bg)',
                      }}
                    >
                      <div className="row" style={{ alignItems: 'center', gap: '0.5rem' }}>
                        <span className="muted" style={{ fontSize: '0.8rem' }}>#{idx + 1} · 匹配</span>
                        <span className="spacer" />
                        <span style={{ fontWeight: 700, color: allOk ? 'var(--success)' : 'var(--danger)' }}>
                          {correct} / {total} 对正确
                        </span>
                      </div>
                      <div style={{ marginTop: '0.2rem', fontWeight: 600 }}>{q.prompt}</div>
                      <div style={{ marginTop: '0.3rem', fontSize: '0.85rem', display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
                        {q.pairs.map((p) => {
                          const pairedOk = answers[p.itemId] === p.itemId;
                          return (
                            <div key={p.itemId} style={{ color: pairedOk ? 'var(--success)' : 'var(--danger)' }}>
                              <span style={{ fontWeight: 600 }}>{p.term}</span>
                              <span className="muted" style={{ color: 'inherit' }}> → {p.definition}</span>
                              <span>{pairedOk ? ' ✓' : ' ✗'}</span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                }
                const a = detailSubmission.answers?.[q.itemId];
                const ok = isAnswerCorrect(q, a);
                return (
                  <div
                    key={q.id}
                    style={{
                      border: `1px solid ${ok ? 'var(--success)' : 'var(--danger)'}`,
                      borderRadius: '0.4rem',
                      padding: '0.5rem 0.7rem',
                      background: ok ? 'var(--success-bg)' : 'var(--danger-bg)',
                    }}
                  >
                    <div className="row" style={{ alignItems: 'center', gap: '0.5rem' }}>
                      <span className="muted" style={{ fontSize: '0.8rem' }}>#{idx + 1} · {TYPE_LABELS[q.type]}</span>
                      <span className="spacer" />
                      <span style={{ fontWeight: 700, color: ok ? 'var(--success)' : 'var(--danger)' }}>{ok ? '✓ 正确' : '✗ 错误'}</span>
                    </div>
                    <div style={{ marginTop: '0.2rem', fontWeight: 600 }}>
                      {isStatType(q.type) && q.stat ? q.stat.stem.replace(/\{\{\d+\}\}/g, '______') : q.prompt}
                    </div>
                    {!ok && (
                      <div style={{ marginTop: '0.3rem', fontSize: '0.85rem' }}>
                        <div>学生作答：<span style={{ color: 'var(--danger)' }}>{answerText(q, a) || '（未作答）'}</span></div>
                        <div>正确答案：<span style={{ color: 'var(--success)' }}>{correctAnswerText(q)}</span></div>
                      </div>
                    )}
                    {ok && (
                      <div style={{ marginTop: '0.3rem', fontSize: '0.85rem', color: 'var(--success)' }}>
                        作答：{answerText(q, a) || correctAnswerText(q)}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div>
      <div className="card" style={{ marginBottom: '0.8rem' }}>
        <div className="row" style={{ alignItems: 'center' }}>
          <h3 style={{ margin: 0 }}>随堂测验 / 作业</h3>
          <span className="spacer" />
          <button className="ghost" onClick={() => setAnalysisOpen(true)}>错题分析</button>
          <button className="ghost" onClick={refresh} disabled={loading}>{loading ? '加载中…' : '刷新'}</button>
          <button className="primary" onClick={startCreate}>+ 创建</button>
        </div>
        <p className="muted" style={{ marginTop: '0.4rem', fontSize: '0.85rem' }}>
          生成测验或作业，得到 4 位密码告知学生。学生凭密码进入作答，交卷后此处查看成绩；
          「错题分析」查看跨卷聚合的高频错词条（可按题型/单元切片、下钻到具体学生）。
        </p>
        {error && <div className="card" style={{ marginTop: '0.6rem', background: 'var(--warn-bg)', borderColor: 'var(--warn)' }}>{error}</div>}
        {msg && <div className="card" style={{ marginTop: '0.6rem', background: 'var(--ok-bg)', borderColor: 'var(--ok)' }}>{msg}</div>}
        {/* 列表非空就给筛选条：多 syllabus 之后它是一等维度，藏起来会让人以为列表漏了卷 */}
        {quizzes.length > 0 && (
          <div className="tag-filter" style={{ marginTop: '0.6rem' }}>
            <button
              className={listSyllabus === 'all' ? 'active' : ''}
              onClick={() => setListSyllabus('all')}
            >
              全部（{quizzes.length}）
            </button>
            {SYLLABUS_IDS.map((id) => (
              <button
                key={id}
                className={listSyllabus === id ? 'active' : ''}
                onClick={() => setListSyllabus(id)}
                title={SYLLABUS_LABELS[id] ?? id}
              >
                {id}（{syllabusCounts[id] ?? 0}）
              </button>
            ))}
            {mySyllabi.length === 1 && listSyllabus === mySyllabi[0] && (
              <span className="muted" style={{ fontSize: '0.8rem', alignSelf: 'center' }}>
                按你任教的班默认选中
              </span>
            )}
          </div>
        )}
        {pendingDraft && !draft && (
          <div className="card" style={{ marginTop: '0.6rem', background: 'var(--accent-bg)', borderColor: 'var(--accent)' }}>
            <div className="row" style={{ alignItems: 'center' }}>
              <span>有暂存的测验草稿（保存于 {new Date(pendingDraft.savedAt).toLocaleString()}）</span>
              <span className="spacer" />
              <button className="primary" onClick={restoreDraft}>恢复草稿</button>
              <button onClick={clearDraft}>放弃</button>
            </div>
          </div>
        )}
      </div>

      {draft && (
        <div className="card" style={{ marginBottom: '0.8rem', borderColor: 'var(--accent)' }}>
          <h3>{editingId ? '编辑测验 / 作业' : '创建测验 / 作业'}</h3>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.6rem', marginTop: '0.6rem' }}>
            <label>
              <span className="muted" style={{ fontSize: '0.8rem' }}>类型</span>
              <select
                value={draft.kind}
                onChange={(e) => {
                  const kind = e.target.value as QuizKind;
                  // 切回随堂测验时摘掉纵横填字：它只对作业开放，
                  // 留着会让「题型列表」与实际可出题的范围不一致
                  setDraft({
                    ...draft,
                    kind,
                    questionTypes: kind === 'homework'
                      ? draft.questionTypes
                      : draft.questionTypes.filter((t) => t !== 'crossword'),
                  });
                }}
              >
                <option value="quiz">随堂测验（严格限时）</option>
                <option value="homework">作业（放宽时限，可保存退出）</option>
              </select>
            </label>
            <label>
              <span className="muted" style={{ fontSize: '0.8rem' }}>标题</span>
              <input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} placeholder="如：Unit 1 随堂测验" />
            </label>
            <label>
              <span className="muted" style={{ fontSize: '0.8rem' }}>选题方式</span>
              <select value={draft.selectionMode} onChange={(e) => setDraft({ ...draft, selectionMode: e.target.value as 'random' | 'manual' })}>
                <option value="random">随机抽题（按范围）</option>
                <option value="manual">手动指定词条</option>
              </select>
            </label>
            <label>
              <span className="muted" style={{ fontSize: '0.8rem' }}>限时（分钟）</span>
              <input type="number" min={1} value={draft.durationMinutes} onChange={(e) => setDraft({ ...draft, durationMinutes: Math.max(1, Number(e.target.value)) })} />
            </label>
            <label>
              <span className="muted" style={{ fontSize: '0.8rem' }}>统一开考时间（可空 = 随时可进）</span>
              <input type="datetime-local" value={draft.openAt} onChange={(e) => setDraft({ ...draft, openAt: e.target.value })} />
            </label>
            <label>
              <span className="muted" style={{ fontSize: '0.8rem' }}>
                {draft.kind === 'homework' ? '截止时间 / 结果公布（可空 = 立即可见）' : '结果公布时间（可空 = 交卷后立即可见）'}
              </span>
              <input type="datetime-local" value={draft.dueAt} onChange={(e) => setDraft({ ...draft, dueAt: e.target.value })} />
            </label>
          </div>

          {draft.kind === 'homework' && (
            <div className="card" style={{ marginTop: '0.6rem', padding: '0.6rem 0.8rem' }}>
              <span className="muted" style={{ fontSize: '0.8rem' }}>订正 / 迟交与评分规则（仅作业）</span>
              <div style={{ marginTop: '0.4rem', display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                <label className="row" style={{ alignItems: 'center', gap: '0.4rem' }}>
                  <input
                    type="checkbox"
                    checked={draft.allowCorrection}
                    onChange={(e) => setDraft({ ...draft, allowCorrection: e.target.checked })}
                    style={{ margin: 0, width: '1rem', height: '1rem' }}
                  />
                  <span style={{ fontSize: '0.85rem' }}>
                    允许订正（学生交卷后可对错题做一次重做；订正全对按规则加分。关闭后学生端不显示订正入口）
                  </span>
                </label>
                <label className="row" style={{ alignItems: 'center', gap: '0.4rem' }}>
                  <input
                    type="checkbox"
                    checked={draft.allowLate}
                    onChange={(e) => setDraft({ ...draft, allowLate: e.target.checked })}
                    style={{ margin: 0, width: '1rem', height: '1rem' }}
                  />
                  <span style={{ fontSize: '0.85rem' }}>
                    允许迟交（过了截止仍可交卷，按迟交天数累积百分比罚分；测验不支持）
                  </span>
                </label>
                <label className="row" style={{ alignItems: 'center', gap: '0.4rem' }}>
                  <input
                    type="checkbox"
                    checked={draft.lateEnabled}
                    onChange={(e) => setDraft({ ...draft, lateEnabled: e.target.checked })}
                    style={{ margin: 0, width: '1rem', height: '1rem' }}
                  />
                  <span style={{ fontSize: '0.85rem' }}>启用迟交罚分</span>
                </label>
                <div className="row" style={{ alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <span className="muted" style={{ fontSize: '0.8rem' }}>
                    每迟一天追加的百分比
                  </span>
                  <input
                    type="text"
                    value={draft.latePercents}
                    onChange={(e) => setDraft({ ...draft, latePercents: e.target.value })}
                    placeholder={DEFAULT_LATE_PERCENTS}
                    style={{ maxWidth: '14rem' }}
                  />
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => setDraft({ ...draft, latePercents: DEFAULT_LATE_PERCENTS })}
                  >
                    恢复默认
                  </button>
                </div>
                <p className="muted" style={{ fontSize: '0.75rem' }}>
                  逗号分隔：第 1 天追加第 1 个数、第 2 天追加第 2 个……依此类推；超出部分沿用最后一个数；累积封顶 100%。
                </p>
              </div>
            </div>
          )}

          <div style={{ marginTop: '0.6rem' }}>
            <span className="muted" style={{ fontSize: '0.8rem' }}>题型（未逐条指定的词条按勾选题型随机分配；有数据题的词条优先出数据题）</span>
            <div className="tag-filter" style={{ marginTop: '0.3rem' }}>
              {ALL_TYPES
                .filter((t) => t !== 'crossword' || draft.kind === 'homework')
                .map((t) => (
                  <button key={t} className={draft.questionTypes.includes(t) ? 'active' : ''} onClick={() => toggleType(t)}>{TYPE_LABELS[t]}</button>
                ))}
            </div>
            {draft.kind === 'homework' && (
              <p className="muted" style={{ fontSize: '0.75rem', marginTop: '0.3rem' }}>
                纵横填字是块型题：每 8 个词自动排成一盘（通常 6-8 个词能排进网格，排不下的词自动降级为选择题）。
                每个词 1 分，按词计入打卡与错题本。仅在作业中可选。
              </p>
            )}
            <p className="muted" style={{ fontSize: '0.75rem', marginTop: '0.3rem' }}>
              勾选了数据填空 / 数据选择时，有可用数据题的词条（属于「统计例证 Statistical Examples」unit，或教师在「数据题」页手工录入）
              会自动优先在这两种数据题型中均匀分配，不再轮到常规题型；没有数据题的词条只按勾选的常规题型分配（只勾数据题型时回退选择题）。
              手动指定词条时，鼠标移到词条行上可逐条指定题型（自动 = 按上述规则随机）；原文检测到数据的词条，下拉里都会给出「数据填空 / 数据选择」选项。
            </p>
          </div>

          <div style={{ marginTop: '0.6rem' }}>
            <span className="muted" style={{ fontSize: '0.8rem' }}>范围筛选</span>
            <div className="tag-filter" style={{ marginTop: '0.3rem' }}>
              <span className="muted" style={{ fontSize: '0.85rem', alignSelf: 'center' }}>类型：</span>
              <button className={draft.typeFilter === 'all' ? 'active' : ''} onClick={() => setDraft({ ...draft, typeFilter: 'all' })}>全部</button>
              <button className={draft.typeFilter === 'term' ? 'active' : ''} onClick={() => setDraft({ ...draft, typeFilter: 'term' })}>术语</button>
              {hasScholarItem && (
                <button className={draft.typeFilter === 'scholar' ? 'active' : ''} onClick={() => setDraft({ ...draft, typeFilter: 'scholar' })}>学者</button>
              )}
            </div>
            <div className="tag-filter" style={{ marginTop: '0.3rem' }}>
              <button className={draft.paper === 'all' ? 'active' : ''} onClick={() => setDraft({ ...draft, paper: 'all', cat: 'all', units: [] })}>全部考卷</button>
              {papers.map((p) => (
                <button key={p} className={draft.paper === p ? 'active' : ''} onClick={() => setDraft({ ...draft, paper: p, cat: 'all', units: [] })}>{p}</button>
              ))}
            </div>
            {subLabels.length > 1 && (
              <div className="tag-filter" style={{ marginTop: '0.3rem' }}>
                <button className={draft.cat === 'all' ? 'active' : ''} onClick={() => setDraft({ ...draft, cat: 'all', units: [] })}>全部主题</button>
                {subLabels.map((c) => (
                  <button key={c} className={draft.cat === c ? 'active' : ''} onClick={() => setDraft({ ...draft, cat: c, units: [] })}>{c}</button>
                ))}
              </div>
            )}
            {units.length > 0 && (
              <div className="tag-filter" style={{ marginTop: '0.3rem' }}>
                <span className="muted" style={{ fontSize: '0.85rem', alignSelf: 'center' }}>单元（可多选）：</span>
                <button className={draft.units.length === 0 ? 'active' : ''} onClick={() => setDraft({ ...draft, units: [] })}>全部单元</button>
                {units.map((u) => (
                  <button key={u} className={draft.units.includes(u) ? 'active' : ''} onClick={() => toggleUnit(u)}>{u}</button>
                ))}
              </div>
            )}
          </div>

          {draft.selectionMode === 'random' ? (
            <label style={{ display: 'block', marginTop: '0.6rem' }}>
              <span className="muted" style={{ fontSize: '0.8rem' }}>题量（当前范围共 {paperItems.length} 条）</span>
              <input type="number" min={1} max={paperItems.length} value={draft.questionCount} onChange={(e) => setDraft({ ...draft, questionCount: Math.max(1, Number(e.target.value)) })} style={{ maxWidth: '10rem' }} />
            </label>
          ) : (
            <div style={{ marginTop: '0.6rem' }}>
              <span className="muted" style={{ fontSize: '0.8rem' }}>勾选词条（已选 {draft.manualIds.length} 条）</span>
              <input
                type="text"
                placeholder="检索术语 / 中文 / 释义…"
                value={manualSearch}
                onChange={(e) => setManualSearch(e.target.value)}
                style={{ marginTop: '0.3rem', width: '100%', boxSizing: 'border-box' }}
              />
              <div style={{ maxHeight: '18rem', overflowY: 'auto', marginTop: '0.3rem', border: '1px solid var(--border)', borderRadius: '0.4rem', padding: '0.4rem' }}>
                {manualCandidates.length === 0 ? (
                  <p className="muted" style={{ fontSize: '0.85rem' }}>当前筛选下无词条</p>
                ) : (
                  manualCandidates.map((i) => (
                    <label
                      key={i.id}
                      className="quiz-override-row"
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '0.5rem',
                        padding: '0.3rem 0.5rem',
                        borderRadius: '0.3rem',
                        cursor: 'pointer',
                        lineHeight: 1.4,
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={draft.manualIds.includes(i.id)}
                        onChange={() => toggleManual(i.id)}
                        style={{ margin: 0, flexShrink: 0, width: '1rem', height: '1rem', cursor: 'pointer' }}
                      />
                      <span style={{ fontSize: '0.9rem', fontWeight: 500, flex: 1 }}>{i.term}</span>
                      {draft.itemTypes[i.id] && (
                        <span className="badge" style={{ fontSize: '0.72rem', padding: '0 0.4rem', flexShrink: 0 }}>
                          {TYPE_LABELS[draft.itemTypes[i.id]]}
                        </span>
                      )}
                      <span className="muted" style={{ fontSize: '0.8rem', flexShrink: 0 }}>{i.chinese || i.paper}</span>
                      <span className="quiz-override" onClick={(e) => e.stopPropagation()} style={{ flexShrink: 0 }}>
                        <select
                          value={draft.itemTypes[i.id] ?? ''}
                          onChange={(e) => setDraft((d) => {
                            if (!d) return d;
                            const next = { ...d.itemTypes };
                            if (e.target.value) next[i.id] = e.target.value as QuizQuestionType;
                            else delete next[i.id];
                            return { ...d, itemTypes: next };
                          })}
                          title="逐条指定该词条的题型（自动 = 按勾选题型随机分配）"
                          style={{ fontSize: '0.78rem', padding: '0.1rem 0.3rem' }}
                        >
                          <option value="">自动</option>
                          <option value="spelling">拼写</option>
                          <option value="choice">选择</option>
                          <option value="matching">匹配</option>
                          {canOfferStatType(i) && <option value="stat_fill">数据填空</option>}
                          {canOfferStatType(i) && <option value="stat_choice">数据选择</option>}
                        </select>
                      </span>
                    </label>
                  ))
                )}
              </div>
            </div>
          )}

          <div className="row" style={{ marginTop: '0.8rem' }}>
            <button className="primary" onClick={submit}>{editingId ? '保存' : '生成'}</button>
            <button onClick={saveDraft}>暂存草稿</button>
            <button onClick={() => { setDraft(null); setEditingId(null); setError(''); }}>取消</button>
          </div>
        </div>
      )}

      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        {quizzes.length === 0 ? (
          <div className="empty-state" style={{ padding: '1rem' }}><p className="muted">还没有创建过测验/作业。</p></div>
        ) : visibleQuizzes.length === 0 ? (
          <div className="empty-state" style={{ padding: '1rem' }}>
            <p className="muted">
              还没有属于 {SYLLABUS_LABELS[listSyllabus] ?? listSyllabus} 的测验 / 作业。切到「全部」，或先创建一个属于该大纲的卷。
            </p>
          </div>
        ) : (
          <table className="check-table">
            <thead>
              <tr>
                <th>标题</th>
                <th>类型</th>
                <th>大纲</th>
                <th>密码</th>
                <th>已提交</th>
                <th>题数</th>
                <th>题型</th>
                <th>限时</th>
                <th>开考时间</th>
                <th>创建时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {visibleQuizzes.map((q) => (
                <tr key={q.id}>
                  <td><ScrollText text={q.title} /></td>
                  <td>{KIND_LABELS[q.kind]}</td>
                  <td>
                    {(() => {
                      const s = q.syllabus ?? '9699';
                      return (
                        <span
                          className={s === '9699' ? 'badge' : 'badge warn'}
                          title={`这份卷属于 ${SYLLABUS_LABELS[s] ?? s}；学生只会在该大纲的视图里看到它`}
                        >
                          {s}
                        </span>
                      );
                    })()}
                  </td>
                  <td className="term" style={{ fontWeight: 600 }}>{q.code}</td>
                  <td title={activeCounts[q.id] ? `另有 ${activeCounts[q.id]} 人正在作答` : undefined}>
                    {submissionCounts[q.id] ?? 0}
                    {activeCounts[q.id] ? <span className="muted" style={{ fontSize: '0.78rem' }}>（进行中 {activeCounts[q.id]}）</span> : null}
                  </td>
                  <td>{q.question_count}</td>
                  <td className="muted" style={{ fontSize: '0.8rem' }}>{q.question_types.map((t) => TYPE_LABELS[t as QuizQuestionType]).join('、')}</td>
                  <td>{formatDuration(q.duration_minutes)}</td>
                  <td className="muted" style={{ fontSize: '0.8rem' }}>{q.open_at ? new Date(q.open_at).toLocaleString() : '随时'}</td>
                  <td className="muted" style={{ fontSize: '0.8rem' }}>{new Date(q.created_at).toLocaleString()}</td>
                  <td>
                    <button onClick={() => viewSubmissions(q)}>成绩</button>
                    <button onClick={() => startEdit(q)}>编辑</button>
                    {q.kind === 'homework' && (
                      <button
                        onClick={() => setNoticeQuiz(q)}
                        title="先预览作用范围，再决定是否把这份作业和四位数密码显示在学生首页；不会自动发布"
                      >
                        首页通知
                      </button>
                    )}
                    <button
                      onClick={() => openExport(q)}
                      title="按当前题目快照导出 Word / PDF（默认空白卷；含答案卷在卷末附答案）"
                    >
                      导出
                    </button>
                    <button
                      onClick={() => openDuplicate(q)}
                      title="把这份卷的题目原样复制成一份新的临时卷（新短码），只发给需要补做的学生；原卷与原成绩不受影响"
                    >
                      另存为补交
                    </button>
                    {confirmingDelete === q.id ? (
                      <>
                        <button className="danger" onClick={() => remove(q)}>确认删除</button>
                        <button onClick={() => setConfirmingDelete(null)}>取消</button>
                      </>
                    ) : (
                      <button className="danger" onClick={() => setConfirmingDelete(q.id)}>删除</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* 导出 Word / PDF：只读题目快照 */}
      {exportSource && (
        <div
          className="export-modal__backdrop"
          onClick={() => { if (!exportBusy) setExportSource(null); }}
        >
          <div
            className="card export-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="export-modal-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="export-modal__head">
              <div className="export-modal__heading">
                <div className="export-modal__eyebrow">导出纸质版</div>
                <h3 id="export-modal-title">「{exportSource.title}」</h3>
              </div>
              <button
                type="button"
                className="homework-modal__close"
                onClick={() => setExportSource(null)}
                disabled={exportBusy}
                aria-label="关闭导出弹窗"
              >
                ×
              </button>
            </div>

            <div className="export-modal__body">
              <p className="export-modal__hint">
                按当前题目快照导出，不重新抽题；已有交卷也可导。PDF 走浏览器打印，请在打印窗口里选「另存为 PDF」。
              </p>

              <fieldset className="export-modal__section" disabled={exportBusy}>
                <legend>文件格式</legend>
                <div className="export-choice-grid">
                  <label className={`export-choice ${exportFormat === 'docx' ? 'is-selected' : ''}`}>
                    <input
                      className="export-choice__input"
                      type="radio"
                      name="export-format"
                      checked={exportFormat === 'docx'}
                      onChange={() => setExportFormat('docx')}
                    />
                    <span className="export-choice__indicator" aria-hidden="true" />
                    <span className="export-choice__copy">
                      <strong>Word</strong>
                      <small>.docx 文档</small>
                    </span>
                  </label>
                  <label className={`export-choice ${exportFormat === 'pdf' ? 'is-selected' : ''}`}>
                    <input
                      className="export-choice__input"
                      type="radio"
                      name="export-format"
                      checked={exportFormat === 'pdf'}
                      onChange={() => setExportFormat('pdf')}
                    />
                    <span className="export-choice__indicator" aria-hidden="true" />
                    <span className="export-choice__copy">
                      <strong>PDF</strong>
                      <small>浏览器打印 / 另存为 PDF</small>
                    </span>
                  </label>
                </div>
              </fieldset>

              <fieldset className="export-modal__section" disabled={exportBusy}>
                <legend>试卷版本</legend>
                <div className="export-choice-grid">
                  <label className={`export-choice ${exportBlank ? 'is-selected' : ''}`}>
                    <input
                      className="export-choice__input"
                      type="radio"
                      name="export-blank"
                      checked={exportBlank}
                      onChange={() => setExportBlank(true)}
                    />
                    <span className="export-choice__indicator" aria-hidden="true" />
                    <span className="export-choice__copy">
                      <strong>空白卷</strong>
                      <small>学生用，不含答案</small>
                    </span>
                  </label>
                  <label className={`export-choice ${!exportBlank ? 'is-selected' : ''}`}>
                    <input
                      className="export-choice__input"
                      type="radio"
                      name="export-blank"
                      checked={!exportBlank}
                      onChange={() => setExportBlank(false)}
                    />
                    <span className="export-choice__indicator" aria-hidden="true" />
                    <span className="export-choice__copy">
                      <strong>含答案</strong>
                      <small>卷末附答案与评分标准</small>
                    </span>
                  </label>
                </div>
              </fieldset>

              <div className="export-modal__fields">
                <label className="export-modal__field">
                  <span>页眉左侧（组名）</span>
                  <input
                    value={exportHeaderLeft}
                    onChange={(e) => setExportHeaderLeft(e.target.value)}
                    disabled={exportBusy}
                  />
                </label>
                <label className="export-modal__field">
                  <span>页眉右侧（姓名栏）</span>
                  <input
                    value={exportHeaderRight}
                    onChange={(e) => setExportHeaderRight(e.target.value)}
                    placeholder="留空使用默认：Name: (ENG) … (CHN) …"
                    disabled={exportBusy}
                  />
                  <small>留空时使用默认姓名栏；页眉姓名栏只在首页打印。</small>
                </label>
              </div>

              <label className="export-check">
                <input
                  type="checkbox"
                  checked={exportIncludeContext}
                  onChange={(e) => setExportIncludeContext(e.target.checked)}
                  disabled={exportBusy}
                />
                <span className="export-check__copy">
                  <strong>数据题附完整原文</strong>
                  <small>默认只印含数据的句子</small>
                </span>
              </label>
            </div>

            <div className="export-modal__footer">
              <div className="export-modal__summary">
                共 <strong>{exportSource.questions.length}</strong> 题 · 满分 <strong>{exportSource.question_count}</strong> 分
              </div>
              <div className="export-modal__actions">
                <button type="button" onClick={() => setExportSource(null)} disabled={exportBusy}>取消</button>
                <button type="button" className="primary" onClick={confirmExport} disabled={exportBusy}>
                  {exportBusy ? '导出中…' : (exportFormat === 'docx' ? '导出 Word' : '打开打印窗口')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <HomeworkNoticeDialog quiz={noticeQuiz} onClose={closeNoticeDialog} />

      {/* 另存为补交卷：题目快照原样复制，只换新短码与时间窗口 */}
      {dupSource && (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(15, 20, 27, 0.45)', zIndex: 100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}
          onClick={() => { if (!dupBusy) setDupSource(null); }}
        >
          <div className="card" style={{ maxWidth: 460, width: '100%', padding: '1rem' }} onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginTop: 0 }}>另存为补交卷</h3>
            <p className="muted" style={{ fontSize: '0.85rem', marginTop: 0 }}>
              题目、题型、单元与「{dupSource.title}」完全一致（复制快照，不重新抽题）。会生成一个新短码，原卷与原成绩不受影响。
            </p>
            <label style={{ display: 'block', marginTop: '0.6rem' }}>
              <span className="muted" style={{ fontSize: '0.8rem' }}>标题</span>
              <input value={dupTitle} onChange={(e) => setDupTitle(e.target.value)} style={{ width: '100%' }} disabled={dupBusy} />
            </label>
            {dupSource.kind === 'homework' && (
              <label style={{ display: 'block', marginTop: '0.6rem' }}>
                <span className="muted" style={{ fontSize: '0.8rem' }}>补交截止</span>
                <select
                  value={dupHours == null ? 'none' : String(dupHours)}
                  onChange={(e) => setDupHours(e.target.value === 'none' ? null : Number(e.target.value))}
                  disabled={dupBusy}
                >
                  <option value="24">24 小时后</option>
                  <option value="72">3 天后</option>
                  <option value="168">7 天后</option>
                  <option value="none">不设截止</option>
                </select>
              </label>
            )}
            <p className="muted" style={{ fontSize: '0.8rem', marginBottom: 0 }}>
              补交卷一律允许迟交（否则源卷已过的截止时间会直接拦住学生）。登分后记得删除这份临时卷 —— 删除会连它的答卷一起删，先看分。
            </p>
            <div className="row" style={{ justifyContent: 'flex-end', gap: '0.5rem', marginTop: '0.9rem' }}>
              <button onClick={() => setDupSource(null)} disabled={dupBusy}>取消</button>
              <button className="primary" onClick={confirmDuplicate} disabled={dupBusy}>{dupBusy ? '生成中…' : '生成补交卷'}</button>
            </div>
          </div>
        </div>
      )}

      {dupResult && (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(15, 20, 27, 0.45)', zIndex: 100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}
          onClick={() => setDupResult(null)}
        >
          <div className="card center" style={{ maxWidth: 380, width: '100%', padding: '1rem' }} onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginTop: 0 }}>已生成补交卷</h3>
            <p className="muted" style={{ marginBottom: '0.2rem' }}>{dupResult.title}</p>
            <p style={{ fontSize: '2rem', fontWeight: 700, letterSpacing: '0.3rem', margin: '0.4rem 0' }}>{dupResult.code}</p>
            <div className="row" style={{ justifyContent: 'center', gap: '0.5rem' }}>
              <button
                onClick={async () => {
                  const m = await copyText(dupResult.code);
                  setMsg(m === 'failed' ? '复制失败，请手动抄下密码' : '已复制密码');
                }}
              >
                复制密码
              </button>
              <button className="primary" onClick={() => setDupResult(null)}>知道了</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
