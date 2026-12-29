import { useCallback, useEffect, useRef, useState } from 'react';
import ImportPanel from './ImportPanel';
import TeacherCheckPanel from './TeacherCheckPanel';
import DefinitionReviewPanel from './DefinitionReviewPanel';
import VocabManager from './VocabManager';
import StatQuestionEditor from './StatQuestionEditor';
import LogicManager from './LogicManager';
import ClassManager from './ClassManager';
import QuizManager from './QuizManager';
import Grouper from './Grouper';
import PaperResults from './PaperResults';
import AiGatePanel from './AiGatePanel';
import OcrMarkPanel from './OcrMarkPanel';
import StudentScorePanel from './StudentScorePanel';
import ScoreConverterPanel from './ScoreConverterPanel';
import ScoreAlertBanner from './ScoreAlertBanner';
import RecommendPanel from './RecommendPanel';
import PracticeRecBanner from './PracticeRecBanner';
import ExtensionManager from './ExtensionManager';

// 教师后台（仅教师版显示）。导航两种形态，按视口宽度自动切换：
//   · 宽屏（≥1100px）：**左侧栏手风琴**（一级分组点击展开/收起，同一时间只展开一组；默认展开当前页所在组）；
//   · 窄屏（<1100px）：顶部**两级药丸**（一级分组 + 二级组内页，均为单行可横滑）。
//   两种形态共用同一份 GROUPS 定义与同一份位置记忆，切换宽度时不会丢当前位置。
// 侧栏会占掉约 190px：内容区从 920 降到 ≈700px，正文/表单没问题，宽表格本来就有横向滚动；
//   「OCR 阅卷」原先的"原图与文字并排"因此改为「查看原图」按钮 + 覆盖层（2026-09-15 教师决定）。
// 位置记忆：localStorage 记住「上次所在的组」与「每组上次所在的页」；记忆失效时回退到该组第一项。

type TabKey =
  | 'check' | 'classes' | 'recommend' | 'scores' | 'quiz' | 'grouper' | 'results' | 'converter' | 'defreview'
  | 'aigate' | 'ocr' | 'vocab' | 'extensions' | 'statq' | 'logic' | 'import';

type GroupKey = 'task' | 'student' | 'content';

interface TabDef { key: TabKey; label: string }
interface GroupDef { key: GroupKey; label: string; tabs: TabDef[] }

const GROUPS: GroupDef[] = [
  {
    key: 'task',
    label: '任务管理',
    tabs: [
      { key: 'quiz', label: '测验/作业' },   // 最高频，放首位
      { key: 'grouper', label: '组卷器' },   // 组卷 → 阅卷 → 登分，保持这个顺序
      { key: 'ocr', label: 'OCR 阅卷' },
      { key: 'defreview', label: '定义题复核' },   // 与 OCR 阅卷同类：看学生真实作答并判定
      { key: 'results', label: '试卷成绩' },
      { key: 'converter', label: '分数换算' },   // 独立小工具：手填满分与分数线，批量换算 + 导出
    ],
  },
  {
    key: 'student',
    label: '学生管理',
    tabs: [
      { key: 'check', label: '打卡核验' },
      { key: 'classes', label: '班级管理' },
      { key: 'recommend', label: '每周推荐' },
      { key: 'scores', label: '成绩查询' },
      { key: 'aigate', label: 'AI 门禁' },
    ],
  },
  {
    key: 'content',
    label: '内容管理',
    tabs: [
      { key: 'vocab', label: '词条管理' },
      { key: 'extensions', label: '延伸材料' },
      { key: 'statq', label: '数据题' },
      { key: 'logic', label: '逻辑管理' },
      { key: 'import', label: '批量导入' },
    ],
  },
];

const DEFAULT_GROUP: GroupKey = 'task';
const STORE_KEY = 'socio_vocab_admin_nav';
const WIDE_QUERY = '(min-width: 1100px)';

// 每页一句话说明（宽屏下也保留，放在内容顶部）
const PAGE_HINT: Record<TabKey, string> = {
  quiz: '创建随堂测验/作业，看待答与成绩（ManageBac 同步也在这里）。',
  grouper: '按考卷与考点组一份卷；保存后到「试卷成绩」登记分数。',
  ocr: '上传纸质答卷照片，视觉模型转写并在原文里高亮术语与学者。',
  defreview: '复核学生在定义题练习里的真实作答与模型判分，给出教师判定并统计一致率。',
  results: '回访已保存的试卷、登记卷面分并换算百分制，可同步 ManageBac。',
  converter: '按满分与各等第分数线把原始分换算成百分制（与组卷器同一套口径）；可批量录入或从 Excel 导入学生名单，并导出结果。',
  check: '查看打卡与掌握度统计，可按班级筛选。',
  classes: '建立班级、给学生分班，并绑定 ManageBac 成绩册与导入名单。',
  recommend: '每周给每个班推荐一个细到单元的练习范围（可跨卷）；自然周有效，不延续到下周。学生打开日常练习时自行决定是否采用。',
  scores: '按学生账户查询过往作业、测验与考试的分数记录（只读）。',
  aigate: '暂停或放行学生的 AI 问答（教师与开发者始终放行）。',
  vocab: '维护词条、释义与可接受答案；编辑后需发布才同步给学生。',
  extensions: '给词条附加教师自编的图文、表格或视频延伸材料；保存后需发布才同步给学生，不影响测验与作业。',
  statq: '编辑统计例证的数据题（挖空 / 答案 / 干扰项）；随词库发布生效，不编辑也能用自动候选。',
  logic: '维护词条间的逻辑关系（上下位 / 并列 / 相反）与图谱。',
  import: '批量导入词条 xlsx，并发布新版本到云端。',
};

const groupOf = (t: TabKey): GroupKey =>
  GROUPS.find((g) => g.tabs.some((x) => x.key === t))?.key ?? DEFAULT_GROUP;

interface NavMemory { group: GroupKey; last: Partial<Record<GroupKey, TabKey>> }

function loadMemory(): NavMemory {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const m = JSON.parse(raw) as Partial<NavMemory>;
      const group = GROUPS.some((g) => g.key === m.group) ? (m.group as GroupKey) : DEFAULT_GROUP;
      return { group, last: (m.last ?? {}) as Partial<Record<GroupKey, TabKey>> };
    }
  } catch {
    /* 解析失败/无 localStorage：用默认 */
  }
  return { group: DEFAULT_GROUP, last: {} };
}

function saveMemory(m: NavMemory): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(m));
  } catch {
    /* 忽略 */
  }
}

/** 宽屏判定（侧栏 / 顶部两级）。用 matchMedia，缩放窗口时两种形态自动切换且不丢位置。 */
function useWideNav(): boolean {
  const [wide, setWide] = useState(() =>
    typeof window === 'undefined' ? false : window.matchMedia(WIDE_QUERY).matches,
  );
  useEffect(() => {
    const mq = window.matchMedia(WIDE_QUERY);
    const onChange = () => setWide(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return wide;
}

export default function AdminPanel() {
  const wide = useWideNav();
  const [nav, setNav] = useState<NavMemory>(() => loadMemory());
  // 宽屏侧栏当前展开的分组（null = 全部收起）。窄屏不使用；初始展开当前页所在组。
  const [openGroup, setOpenGroup] = useState<GroupKey | null>(nav.group);

  const group = GROUPS.find((g) => g.key === nav.group) ?? GROUPS[0];
  const remembered = nav.last[group.key];
  const tab: TabKey = group.tabs.some((t) => t.key === remembered) ? (remembered as TabKey) : group.tabs[0].key;
  const extDirtyRef = useRef(false);
  const tabRef = useRef<TabKey>(tab);
  tabRef.current = tab;
  const handleExtDirty = useCallback((d: boolean) => { extDirtyRef.current = d; }, []);
  const confirmLeaveExtensions = (nextTab: TabKey): boolean => {
    if (tabRef.current !== 'extensions') return true;
    if (nextTab === 'extensions') return true;
    if (!extDirtyRef.current) return true;
    return window.confirm('当前延伸材料有未保存的修改，离开后会丢失。确定要离开吗？');
  };

  // 切页面：同时记住它所在的组
  const goTab = useCallback((next: TabKey) => {
    if (tabRef.current === 'extensions' && next !== 'extensions' && extDirtyRef.current
      && !window.confirm('当前延伸材料有未保存的修改，离开后会丢失。确定要离开吗？')) return;
    const g = groupOf(next);
    setOpenGroup(g);
    setNav((prev) => {
      const m: NavMemory = { group: g, last: { ...prev.last, [g]: next } };
      saveMemory(m);
      return m;
    });
  }, []);

  // 切组：组内页面沿用该组上次所在页（没有则第一项）
  const goGroup = (g: GroupKey) => {
    const destination = g === group.key
      ? tab
      : (nav.last[g] && GROUPS.find((x) => x.key === g)?.tabs.some((t) => t.key === nav.last[g])
        ? nav.last[g] as TabKey
        : GROUPS.find((x) => x.key === g)?.tabs[0]?.key ?? 'quiz');
    if (!confirmLeaveExtensions(destination)) return;
    setOpenGroup(g);
    setNav((prev) => {
      const m: NavMemory = { group: g, last: prev.last };
      saveMemory(m);
      return m;
    });
  };

  const content = (
    <>
      {tab === 'check' && <TeacherCheckPanel />}
      {tab === 'classes' && <ClassManager />}
      {tab === 'recommend' && <RecommendPanel />}
      {tab === 'scores' && <StudentScorePanel />}
      {tab === 'quiz' && <QuizManager />}
      {tab === 'grouper' && <Grouper onOpenResults={() => goTab('results')} />}
      {tab === 'results' && <PaperResults />}
      {tab === 'converter' && <ScoreConverterPanel />}
      {tab === 'aigate' && <AiGatePanel />}
      {tab === 'ocr' && <OcrMarkPanel />}
      {tab === 'defreview' && <DefinitionReviewPanel />}
      {tab === 'vocab' && <VocabManager />}
      {tab === 'extensions' && <ExtensionManager onDirtyChange={handleExtDirty} />}
      {tab === 'statq' && <StatQuestionEditor />}
      {tab === 'logic' && <LogicManager />}
      {tab === 'import' && <ImportPanel />}
    </>
  );

  const hint = (
    <p className="muted" style={{ margin: '0 0 0.9rem', fontSize: '0.85rem', maxWidth: '46rem' }}>
      {PAGE_HINT[tab]}
    </p>
  );

  return (
    <div>
      {/* 标题。不放面包屑（2026-09-15 教师决定）：宽屏由侧栏表明位置；窄屏两级药丸都在屏幕上
          且各自有选中态，面包屑只会是重复信息。 */}
      <h1 style={{ margin: '0 0 0.9rem' }}>教师后台</h1>

      {/* 学生订正 / 用加分卡后的「需更新分数」提醒。放在外壳里，任意后台页都能看到；
          多条提醒只显示一条，确认后自动换下一条。 */}
      <ScoreAlertBanner />
      {/* 本周还有班级没设「练习推荐」：任意后台页顶部提醒；去设置 → 切到「每周推荐」页 */}
      <PracticeRecBanner onGoRecommend={() => goTab('recommend')} />

      {wide ? (
        /* ============ 宽屏：左侧栏（与多数站点后台一致） ============ */
        <div className="admin-shell">
          <aside className="admin-side">
            {GROUPS.map((g) => {
              const expanded = openGroup === g.key;
              const isCurrent = g.key === group.key;
              const pagesId = `admin-side-pages-${g.key}`;
              return (
                <div key={g.key} className="admin-side__section">
                  <button
                    type="button"
                    className={'admin-side__group' + (isCurrent ? ' on' : '') + (expanded ? ' is-open' : '')}
                    aria-expanded={expanded}
                    aria-controls={pagesId}
                    onClick={() => setOpenGroup((prev) => (prev === g.key ? null : g.key))}
                  >
                    <span>{g.label}</span>
                    <span className="admin-side__chevron" aria-hidden="true">▾</span>
                  </button>
                  {/* 0fr ↔ 1fr 的 grid 行高过渡实现高度动画；收起态用 inert + visibility 排除焦点与读屏。
                      内容很少（几项按钮），保持挂载即可，React 不会在这里做多余的重渲染。 */}
                  <div
                    id={pagesId}
                    className={'admin-side__pages' + (expanded ? ' is-open' : '')}
                    inert={!expanded}
                  >
                    <div className="admin-side__pages-inner">
                      {g.tabs.map((t) => (
                        <button
                          type="button"
                          key={t.key}
                          className={'admin-side__page' + (t.key === tab ? ' active' : '')}
                          aria-current={t.key === tab ? 'page' : undefined}
                          onClick={() => goTab(t.key)}
                        >
                          {t.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              );
            })}
          </aside>
          <section className="admin-main">
            {hint}
            {content}
          </section>
        </div>
      ) : (
        /* ============ 窄屏：顶部两级药丸（一级分组 + 二级组内页，单行可横滑） ============ */
        <>
          <div className="tag-filter" style={{ flexWrap: 'nowrap', overflowX: 'auto' }}>
            {GROUPS.map((g) => (
              <button
                key={g.key}
                className={g.key === group.key ? 'active' : ''}
                style={{ fontSize: '0.85rem', fontWeight: 600 }}
                onClick={() => goGroup(g.key)}
              >
                {g.label}
              </button>
            ))}
          </div>

          <div className="admin-nav-divider" />

          <div className="tag-filter admin-subnav" style={{ marginBottom: '0.35rem', flexWrap: 'nowrap', overflowX: 'auto' }}>
            {group.tabs.map((t) => (
              <button key={t.key} className={t.key === tab ? 'active' : ''} onClick={() => goTab(t.key)}>
                {t.label}
              </button>
            ))}
          </div>

          {hint}
          {content}
        </>
      )}
    </div>
  );
}
