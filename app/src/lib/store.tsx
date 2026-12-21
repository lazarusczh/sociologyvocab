import {
  createContext, useContext, useEffect, useState, useCallback, useRef, type ReactNode,
} from 'react';
import type { VocabItem, Progress, ContextPassage, ImportResult, CheckInState, WrongBook, PracticeMode, SurnameOverrides, AuthUser } from './types';
import {
  loadVocab, saveVocab, clearVocab,
  loadProgress, saveProgress, recordAnswer, resetMastery,
  loadContexts, saveContexts, isConfigured, setConfigured,
  loadCheckIn, saveCheckIn, loadWrongBook, saveWrongBook,
  loadSurnameOverrides, saveSurnameOverrides, saveCloudSurnameOverrides, setDataScope,
  migrateVocabStableIds, migrateAllProgressKeys,
  loadVocabVersionFor, saveVocabVersionFor,
  loadActiveSyllabus, saveActiveSyllabus,
} from './storage';
import {
  recordFormalAnswer, addStudySeconds, applyMakeup as applyMakeupCheck,
  applyWrongAnswer, emptyCheckIn, todayKey, isDayChecked,
} from './checkin';
import { parseExcelFiles, migrateVocabItems } from './excelImport';
import { loadUnitOrder, saveUnitOrder } from './unitMapping';
import { vocabSnapshotKey } from './vocabSnapshot';
import { exportBackupJson, performImport } from './backup';
import { supabase } from './supabase';
import { pullCloudData, pushCloudData, mergeStudentData, pullStudentSyllabus, pullVocabOverrides, saveVocabOverride, deleteVocabOverride, listMyClasses, type CloudStudentData, type MyClassRow, getLatestVocabVersion, pullLatestVocab, pullStudentClass, getClassRec, type StudentClassRow, type PracticeRecRow } from './cloud';
import { weekStartKey } from './scope';
import { gradeFromClassName, GRADE_OPTIONS, type Grade } from './mbSync';
import { applyVocabOverrides, type OverrideOp, type VocabOverride } from './vocabOverrides';
import {
  DEFAULT_SYLLABUS, normalizeSyllabus, papersFor, projectItems, SYLLABUS_IDS, type SyllabusId,
} from './syllabus';
// XP 体系（C 档）：事件构造与本地队列。设计与契约见《XP-C档改造方案.md》。
// 这里只做「产出一条事件并入队」，不做任何算分 —— 算分全在服务端，
// 故改分值不必发前端版本，也不会出现新旧客户端口径分叉。
import { buildAnswerEvent, buildChainCompleteEvent, type ChainMode, type ChainKind } from './xp';
import { enqueueXpEvents, requestXpFlush, startXpSync, flushXpQueue } from './xpQueue';
// 打卡判定口径开关与「服务端口径」取数（第④步）。切换后打卡弹窗必须与打卡页同口径，
// 否则会出现「弹窗说打卡成功、打卡页却显示未达标」这种自相矛盾。
import { isServerCheckinEnabled } from './checkinMode';
import { fetchServerCheckIn } from './checkinServer';

const STUDY_TICK_SECONDS = 10;

// 记录「打卡成功」弹窗当天已展示过的日期，避免同一天重复弹出
const CELEBRATED_KEY = 'socio_vocab_celebrated';

const MASTERY_V2_KEY = 'socio_vocab_mastery_v2';

// 掌握度模型 v2 上线后做一次性迁移：把旧版离散档位掌握度重置为 0
function migrateProgressOnce(): Progress {
  if (localStorage.getItem(MASTERY_V2_KEY)) return loadProgress();
  const reset = resetMastery(loadProgress());
  saveProgress(reset);
  localStorage.setItem(MASTERY_V2_KEY, '1');
  return reset;
}

interface StoreValue {
  vocab: VocabItem[];
  progress: Progress;
  contexts: ContextPassage[];
  categories: string[];
  papers: string[];
  checkin: CheckInState;
  wrongBook: WrongBook;
  surnameOverrides: SurnameOverrides;
  // 词库操作
  importFiles: (files: File[]) => Promise<ImportResult>;
  appendVocab: (items: VocabItem[]) => void;
  replaceVocab: (items: VocabItem[]) => void;
  clearAll: () => void;
  setSurnameOverride: (term: string, surname: string) => void;
  removeSurnameOverride: (term: string) => void;
  replaceSurnameOverrides: (overrides: SurnameOverrides) => void;
  // 词库「有未发布修改」标记：本地编辑后为 true，发布成功后清除
  vocabDirty: boolean;
  markVocabDirty: () => void;
  clearVocabDirty: () => void;
  // 单元分类
  unitOrder: Record<string, string[]>;
  addUnit: (paper: string, sub: string, name: string) => void;
  removeUnit: (paper: string, sub: string, name: string) => void;
  moveUnit: (paper: string, sub: string, name: string, dir: -1 | 1) => void;
  renameUnit: (paper: string, sub: string, oldName: string, newName: string) => void;
  // 进度操作
  recordItem: (
    itemId: string,
    correct: boolean,
    mode: PracticeMode,
    opts?: { score?: number; elapsedMs?: number; sessionId?: string; skipXp?: boolean },
  ) => void;
  // 逻辑接龙「走完整条线」时调用：只发 XP，不记题数（每步的题数/掌握度已由 recordItem 记过）
  recordChainComplete: (p: {
    itemId: string;
    sessionId: string;
    chainMode: ChainMode;
    chainKind: ChainKind;
  }) => void;
  resetProgress: () => void;
  // 打卡
  beginStudy: () => void;
  endStudy: () => void;
  applyMakeup: (dayKey: string) => boolean;
  checkinCelebration: boolean;
  celebrateCheckIn: () => void;
  dismissCelebration: () => void;
  // 范文
  saveContextList: (ctxs: ContextPassage[]) => void;
  // 离线备份
  skipped: boolean; // 本次会话是否跳过了登录（不持久化，刷新后重新弹登录）
  authReady: boolean; // 登录会话是否已判定完成（false 时 UI 显示加载态，而不是登录页）
  skipIdentity: () => void;
  exitSkip: () => void; // 退出离线游客模式，回到登录/注册界面（供顶栏用户菜单「注册/登录」使用）
  exportBackup: () => Promise<string | null>;
  importBackup: (text: string) => Promise<string>;
  // 云端登录与同步
  authUser: AuthUser | null;
  isTeacher: boolean;
  isDeveloper: boolean;
  // 当前大纲：决定卷结构（0495 只有两卷）与可见词条范围
  activeSyllabus: SyllabusId;
  /** 手动切换大纲（教师预览用；学生由班级决定，一般不需要调） */
  setActiveSyllabus: (s: SyllabusId) => void;
  /** 当前大纲下可见的词条（已按 syllabus 过滤） */
  scopedVocab: VocabItem[];
  /**
   * 我任教的班（classes.teacher_id = 我）。由开发者后台在「账户与班级归属」里指定。
   * 学生、未任教任何班的开发者都是空数组。
   */
  myClasses: MyClassRow[];
  /** 学生所属班级（未分班 / 教师 / 游客为 null）。决定「默认练习范围」与「本周推荐」按哪个班查 */
  studentClass: StudentClassRow | null;
  /** 班级信息是否已拉取完成（false 时不要把它当成「未分班」去清推荐快照） */
  studentClassLoaded: boolean;
  /** 学生所在班「本周」的推荐（自然周有效；教师 / 未分班 / 未发布为 null） */
  classRec: PracticeRecRow | null;
  /** 本周推荐是否已拉取完成（至少尝试过一次） */
  classRecLoaded: boolean;
  /** 重新拉一次本班本周推荐（进入练习页时调用，保证周中教师更新能拿到最新版本） */
  refreshClassRec: () => Promise<void>;
  /** 我任教的班覆盖到的大纲（去重、按 SYLLABUS_IDS 顺序）。决定教师后台列表默认筛哪个大纲 */
  mySyllabi: SyllabusId[];
  /** 我任教的班覆盖到的年级（G1/G2/AS→A1/A2，按 GRADE_OPTIONS 顺序去重） */
  myGrades: Grade[];
  /** 当前大纲的覆盖层（0495 教师改过的词条）；9699 恒为空数组 */
  overrides: VocabOverride[];
  /**
   * 在当前大纲下改写一条**继承自 9699** 的词条：只写覆盖层，不动基础词库。
   * 9699 下调用会直接抛错 —— 9699 是基础库，改动就该走正常编辑 + 发布。
   */
  saveOverride: (itemId: string, op: OverrideOp, patch: Partial<VocabItem>) => Promise<void>;
  /** 撤销当前大纲下某条覆盖，回到「复用 9699 原始内容」 */
  clearOverride: (itemId: string) => Promise<void>;
  vocabUpdateBanner: string;
  syncVocabFromCloud: () => void;
  dismissVocabBanner: () => void;
  signIn: (email: string, password: string) => Promise<string>;
  signUp: (email: string, password: string, name: string) => Promise<string>;
  signOut: () => Promise<void>;
  changePassword: (newPassword: string) => Promise<string>;
  // 随堂测验/作业：考试进行中标志（用于锁导航）
  inQuiz: boolean;
  setInQuiz: (v: boolean) => void;
}

const StoreContext = createContext<StoreValue | null>(null);

export function StoreProvider({ children }: { children: ReactNode }) {
  const [vocab, setVocab] = useState<VocabItem[]>([]);
  const [progress, setProgress] = useState<Progress>({});
  const [contexts, setContexts] = useState<ContextPassage[]>([]);
  const [checkin, setCheckin] = useState<CheckInState>(emptyCheckIn());
  const [wrongBook, setWrongBook] = useState<WrongBook>({});
  const [skipped, setSkipped] = useState(false);
  // 登录会话是否已判定完成。完成前 UI 必须显示加载态而不是登录页——否则"正在恢复登录"
  //（在需要走同源代理回退的设备上会明显变慢）看起来就像被登出了。
  const [authReady, setAuthReady] = useState(false);
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [isTeacher, setIsTeacher] = useState(false);
  const [isDeveloper, setIsDeveloper] = useState(false);
  // 当前生效的大纲（决定卷结构：0495 只有两卷，且 P2 = 家庭 + 教育）
  // 解析顺序：学生所属班级 classes.syllabus → 本地偏好 → 默认 9699
  const [activeSyllabus, setActiveSyllabusState] = useState<SyllabusId>(() =>
    normalizeSyllabus(loadActiveSyllabus()),
  );
  // 0495 教师改过的词条（覆盖层）。9699 始终为空。
  const [overrides, setOverrides] = useState<VocabOverride[]>([]);
  // 我任教的班（开发者后台在「账户与班级归属」里指定 teacher_id）。
  // 教师后台用它决定列表默认筛哪个大纲/年级 —— 教师只该看到自己那几个班的东西。
  const [myClasses, setMyClasses] = useState<MyClassRow[]>([]);
  const [studentClass, setStudentClass] = useState<StudentClassRow | null>(null);
  const [studentClassLoaded, setStudentClassLoaded] = useState(false);
  const [classRec, setClassRec] = useState<PracticeRecRow | null>(null);
  const [classRecLoaded, setClassRecLoaded] = useState(false);
  const [vocabUpdateBanner, setVocabUpdateBanner] = useState('');
  const [surnameOverrides, setSurnameOverrides] = useState<SurnameOverrides>({});
  const [checkinCelebration, setCheckinCelebration] = useState(false);
  const [inQuiz, setInQuiz] = useState(false);
  const [unitOrder, setUnitOrder] = useState<Record<string, string[]>>(() => loadUnitOrder());
  const [vocabDirty, setVocabDirty] = useState(false);
  const activeRef = useRef(0);

  // 登录 / 恢复会话后：拉取云端数据合并到本地，再把合并结果回传云端
  const establishAuth = useCallback(async (u: AuthUser) => {
    // 切换到该用户的独立数据命名空间，避免读到其他账号留在本机的学习数据
    setDataScope(`user:${u.id}`);
    const local: CloudStudentData = {
      name: u.name,
      checkin: loadCheckIn(),
      progress: loadProgress(),
      wrongBook: loadWrongBook(),
    };
    let merged = local;
    try {
      const cloud = await pullCloudData(u.id);
      if (cloud) merged = mergeStudentData(local, cloud);
    } catch {
      // 云端不可达时保留本地数据，仍允许登录
    }
    saveCheckIn(merged.checkin);
    saveProgress(merged.progress);
    saveWrongBook(merged.wrongBook);
    setCheckin(merged.checkin);
    setProgress(merged.progress);
    setWrongBook(merged.wrongBook);
    setAuthUser(u);
    // 解析当前学生该看哪套大纲：班级优先，其次本地偏好，最后默认 9699。
    // 未分班 / 班级没设大纲 → 保持现状，老用户行为零变化。
    (async () => {
      try {
        const fromClass = await pullStudentSyllabus(u.id);
        if (fromClass) {
          setActiveSyllabusState(fromClass);
          saveActiveSyllabus(fromClass);
        }
      } catch {
        // 查不到就不动，沿用本地偏好 / 默认值
      }
    })();
    // 学生所属班级 + 本班本周推荐（决定默认练习范围与「本周推荐」弹窗）。
    // 未分班（含教师账号）→ studentClass=null：学生端不设默认约束、也没有推荐。
    setStudentClassLoaded(false);
    setClassRecLoaded(false);
    (async () => {
      let cls: StudentClassRow | null = null;
      try {
        cls = await pullStudentClass(u.id);
      } catch {
        cls = null;
      }
      setStudentClass(cls);
      setStudentClassLoaded(true);
      if (!cls) {
        setClassRec(null);
        setClassRecLoaded(true);
        return;
      }
      try {
        setClassRec(await getClassRec(cls.id, weekStartKey()));
        setClassRecLoaded(true);
      } catch {
        // 网络失败：不把「没拉到」当成「没有推荐」（否则会清掉学生已采用的推荐快照）
      }
    })();
    // 判断当前用户角色（用于显示教师后台 / 打卡核验）
    (async () => {
      try {
        const { data } = await supabase
          .from('user_roles')
          .select('role')
          .eq('user_id', u.id);
        const roles = ((data ?? []) as { role: string }[]).map((r) => r.role);
        const teacher = roles.includes('teacher');
        setIsTeacher(teacher);
        setIsDeveloper(roles.includes('developer'));
        // 任教班级：决定教师后台的试卷/测验列表默认筛哪个班与大纲。
        // 学生没有任教的班 → 空数组，所有既有调用点都不受影响。
        if (teacher) {
          try {
            const mine = await listMyClasses(u.id);
            setMyClasses(mine);
          } catch {
            setMyClasses([]);
          }
        } else {
          setMyClasses([]);
        }
      } catch {
        setIsTeacher(false);
        setIsDeveloper(false);
        setMyClasses([]);
      }
    })();
    // 回传合并结果，保证云端与本地一致
    pushCloudData(u.id, u.email, merged).catch(() => {});
  }, []);

  useEffect(() => {
    setContexts(loadContexts());
    setCheckin(loadCheckIn());
    setSurnameOverrides(loadSurnameOverrides());

    // 稳定 id 迁移：先把本地词库换成稳定 id，并迁移进度/错题本的旧 id key
    const local = migrateVocabItems(loadVocab());
    const { vocab: stableVocab, idMap } = migrateVocabStableIds(local);
    if (Object.keys(idMap).length > 0) {
      saveVocab(stableVocab);
      migrateAllProgressKeys(idMap);
    }
    setProgress(migrateProgressOnce());
    setWrongBook(loadWrongBook());

    if (stableVocab.length > 0) {
      setVocab(stableVocab);
      saveVocab(stableVocab); // 旧词库可能缺少 paper 字段，迁移后回写
    } else if (!isConfigured()) {
      // 首次使用：加载内置词库（public/vocab-data.json）
      fetch(`${import.meta.env.BASE_URL}vocab-data.json`)
        .then((r) => r.json())
        .then((data: VocabItem[]) => {
          if (data && data.length > 0) {
            const migrated = migrateVocabStableIds(migrateVocabItems(data)).vocab;
            setVocab(migrated);
            saveVocab(migrated);
            setConfigured();
          }
        })
        .catch(() => {
          // 内置词库加载失败时保持空，用户可手动导入
        });
        }
        }, []);

        // XP 补报心跳：启动即试发一次（补上次没发完的），之后在「联网 / 回到前台 / 定时」各试一次。
        // 与登录状态解耦 —— 队列里的事件自带 uid，未登录时原样保留，登录后再发。
        useEffect(() => startXpSync(), []);

        // 恢复已有登录会话（刷新/重开 App 后自动登录并同步）
        useEffect(() => {
    supabase.auth
      .getSession()
      .then(async ({ data }) => {
        const session = data.session;
        if (session?.user) {
          const u: AuthUser = {
            id: session.user.id,
            email: session.user.email ?? '',
            name: (session.user.user_metadata?.name as string) ?? '',
          };
          // ⚠ 必须 await：establishAuth 内部要先 await 云端数据合并，之后才 setAuthUser。
          // 若不等待，authReady 会先翻成 true 而 authUser 仍是 null → Shell 渲染登录页
          //（表现为「从子站回主站时闪出/停留在登录界面」，在需要走同源代理回退的设备上尤其明显）。
          await establishAuth(u);
        }
      })
      // 读取失败也按"已判定"处理（视作未登录），不能把用户永久卡在加载态
      .catch(() => {})
      .finally(() => setAuthReady(true));
  }, [establishAuth]);

  // 登录后：本地打卡/进度/错题本变化时，防抖上传云端
  useEffect(() => {
    if (!authUser) return;
    const timer = setTimeout(() => {
      pushCloudData(authUser.id, authUser.email, {
        name: authUser.name,
        checkin,
        progress,
        wrongBook,
      }).catch(() => {});
    }, 800);
    return () => clearTimeout(timer);
  }, [authUser, checkin, progress, wrongBook]);

  // 学习计时：每 10 秒累计一次，仅在处于正式练习（选择题/拼写/匹配/错题）时计数
  useEffect(() => {
    const id = setInterval(() => {
      if (activeRef.current > 0) {
        setCheckin((prev) => {
          const next = addStudySeconds(prev, STUDY_TICK_SECONDS);
          saveCheckIn(next);
          return next;
        });
      }
    }, STUDY_TICK_SECONDS * 1000);
    return () => clearInterval(id);
  }, []);

  const persistVocab = useCallback((items: VocabItem[]) => {
    saveVocab(items);
    setVocab(items);
  }, []);

  // 手动切换大纲（教师预览 / 无班级用户自选）。写本地偏好，下次启动沿用。
  const setActiveSyllabus = useCallback((s: SyllabusId) => {
    const next = normalizeSyllabus(s);
    setActiveSyllabusState(next);
    saveActiveSyllabus(next);
  }, []);

  // 重新拉一次本班本周推荐（进入练习页时调用；教师周中更新后学生下次进入即可拿到新版）。
  // 班级信息还没拉回来时直接跳过，避免把「尚未加载」误当成「没有推荐」。
  const refreshClassRec = useCallback(async () => {
    if (!studentClassLoaded) return;
    if (!studentClass) {
      setClassRec(null);
      setClassRecLoaded(true);
      return;
    }
    try {
      const rec = await getClassRec(studentClass.id, weekStartKey());
      setClassRec(rec);
      setClassRecLoaded(true);
    } catch {
      // 网络失败保留现状（上一次拿到的推荐），不弹错
    }
  }, [studentClass, studentClassLoaded]);

  // 覆盖层：0495 教师改过的词条。只在非默认 syllabus 下拉取（9699 是基础库，不需要覆盖）。
  // 拉取失败一律降级为空数组 —— 覆盖层是增强，不能因为表未建/网络差把整个词库挂掉。
  useEffect(() => {
    if (activeSyllabus === DEFAULT_SYLLABUS) {
      setOverrides([]);
      return;
    }
    let alive = true;
    void (async () => {
      const list = await pullVocabOverrides(activeSyllabus);
      if (alive) setOverrides(list);
    })();
    return () => {
      alive = false;
    };
  }, [activeSyllabus]);

  // 重新拉取当前大纲的覆盖层（写完之后刷新用）
  const reloadOverrides = useCallback(async (syllabus: SyllabusId) => {
    const list = await pullVocabOverrides(syllabus);
    setOverrides(list);
  }, []);

  // 在当前大纲下改写「继承自 9699」的词条：只写覆盖层，不动基础词库。
  //
  // 为什么不在 9699 下也走覆盖层：9699 是基础库，教师对它的改动本来就该通过
  // 「编辑 + 发布 vocab_releases」进入主流程；给它再叠一层覆盖，会让版本号与内容两处都能变，
  // 排查问题时无法判断学生看到的到底是哪一份。
  const saveOverride = useCallback(
    async (itemId: string, op: OverrideOp, patch: Partial<VocabItem>) => {
      if (activeSyllabus === DEFAULT_SYLLABUS) {
        throw new Error('9699 是基础词库，请直接编辑并发布，不要写覆盖层');
      }
      await saveVocabOverride(activeSyllabus, itemId, op, patch);
      await reloadOverrides(activeSyllabus);
    },
    [activeSyllabus, reloadOverrides],
  );

  const clearOverride = useCallback(
    async (itemId: string) => {
      if (activeSyllabus === DEFAULT_SYLLABUS) return;
      await deleteVocabOverride(activeSyllabus, itemId);
      await reloadOverrides(activeSyllabus);
    },
    [activeSyllabus, reloadOverrides],
  );

  // 从云端同步词库：启动/回首页时调用（登录用户和离线游客都同步），检查最新版本并静默拉取
  //
  // 版本号按 syllabus 分开记：0495 若还没有自己的发布，pullLatestVocab('0495') 会回落
  // 取 9699 的最新版（投影模式）；但版本号仍按 0495 自己的序列记，避免两边互相顶掉。
  const syncVocabFromCloud = useCallback(async () => {
    const syllabus = activeSyllabus;
    try {
      const latestVersion = await getLatestVocabVersion(syllabus);
      if (latestVersion > loadVocabVersionFor(syllabus)) {
        const pulled = await pullLatestVocab(syllabus);
        if (pulled) {
          if (pulled.data.length > 0) {
            // 词库本体始终按 9699 的原生形状存本地：0495 只是视图投影，
            // 这样切回 9699 不用重新拉取，同源词条的 stableId 也不会变。
            const migrated = migrateVocabStableIds(migrateVocabItems(pulled.data)).vocab;
            persistVocab(migrated);
            setVocabUpdateBanner(`词库已更新到 v${pulled.version}（${migrated.length} 条）`);
          }
          // 同步单元分类列表
          if (pulled.unitOrder) {
            setUnitOrder((prev) => {
              const next = { ...prev, ...pulled.unitOrder };
              saveUnitOrder(next);
              return next;
            });
          }
          // 同步「特殊姓氏覆盖」：判定逻辑（answers.ts）直接读本机存储，
          // 所以必须落到本地，学生端才能用上教师指定的覆盖。
          // 历史发布没有该字段（null）时不动本机已有值，避免误清。
          if (pulled.surnameOverrides) saveCloudSurnameOverrides(pulled.surnameOverrides);
          saveVocabVersionFor(syllabus, pulled.version);
        }
      }
    } catch {
      // 离线/失败：用本地缓存，不提示
    }
  }, [persistVocab, activeSyllabus]);

  const dismissVocabBanner = useCallback(() => {
    setVocabUpdateBanner('');
  }, []);

  // 登录后同步词库（启动/登录时 + authUser 变化时）
  useEffect(() => {
    if (authUser) syncVocabFromCloud();
  }, [authUser, syncVocabFromCloud]);

  const importFiles = useCallback(async (files: File[]): Promise<ImportResult> => {
    const result = await parseExcelFiles(files);
    return result;
  }, []);

  const appendVocab = useCallback((items: VocabItem[]) => {
    // 追加导入（按「类型 + 术语名 + 考卷 + 主题」去重，
    // 同名学者在不同单元有不同学术贡献时属于不同条目，不应合并）
    setConfigured();
    const key = (i: VocabItem) =>
      [i.type, i.term.trim().toLowerCase(), i.paper, i.category].join('||');
    const existing = new Set(vocab.map(key));
    const fresh = items.filter((i) => !existing.has(key(i)));
    // 去重后一条都没有 = 内容没变：既不标脏也不写盘。
    //（此前是无条件 setVocabDirty(true)，重复导入同一个 xlsx 会误报「有未发布的修改」）
    if (fresh.length === 0) return;
    markDirty('appendVocab 有新条目');
    persistVocab([...vocab, ...fresh]);
  }, [vocab, persistVocab]);

  const replaceVocab = useCallback((items: VocabItem[]) => {
    setConfigured();
    // 只有内容真的变了才标脏：编辑后原样保存、批量操作没命中任何条目、删除不存在的关系，
    // 都不该报「有未发布的修改」。用内容指纹比对，键顺序差异不影响判断。
    if (vocabSnapshotKey(items) === vocabSnapshotKey(vocab)) return;
    markDirty('replaceVocab 内容有变');
    persistVocab(items);
  }, [vocab, persistVocab]);

  /**
   * 标脏并**记录来源**。
   *
   * 2026-09-21 加：教师报「未对词条作任何调整，却出现『有未发布的修改』提示」，
   * 而代码里有七八处会标脏，光看现象无法判断是哪一处误报。
   * 这里统一走一个入口打一行 console（仅开发者工具可见，不影响普通使用），
   * 复现时一眼就能看出是谁标的 —— 比继续逐个猜快得多。
   */
  const markDirty = useCallback((from: string) => {
    console.warn(`[vocabDirty] 由「${from}」标记为「有未发布的修改」`);
    setVocabDirty(true);
  }, []);
  const markVocabDirty = useCallback(() => markDirty('显式调用 markVocabDirty'), [markDirty]);
  const clearVocabDirty = useCallback(() => setVocabDirty(false), []);

  // 单元分类管理（增删排序；变更存本地，随「发布词库」同步云端）
  // 注意：unitOrder 也是发布内容的一部分（publishVocab 会一起上云），所以**增/删/改名/排序都要标脏**，
  // 否则「加了单元但没发布」时学生端拿不到新单元，却不会收到任何提示。
  const addUnit = useCallback((paper: string, sub: string, name: string) => {
    const key = `${paper}|${sub}`;
    if ((unitOrder[key] ?? []).includes(name)) return; // 已存在：内容没变，不标脏
    setUnitOrder((prev) => {
      const list = prev[key] ?? [];
      if (list.includes(name)) return prev;
      const next = { ...prev, [key]: [...list, name] };
      saveUnitOrder(next);
      return next;
    });
    markDirty('addUnit 新增单元');
  }, [unitOrder]);

  const removeUnit = useCallback((paper: string, sub: string, name: string) => {
    const key = `${paper}|${sub}`;
    // 删除一个本就不存在的单元 = 没有任何变化：不该标脏、也不该写盘。
    // 2026-09-21：与 addUnit / moveUnit 的口径统一 —— 此前这里无条件 setVocabDirty(true)，
    // 是「未做任何调整却报『有未发布的修改』」的来源之一。
    if (!(unitOrder[key] ?? []).includes(name)) return;
    setUnitOrder((prev) => {
      const next = { ...prev, [key]: (prev[key] ?? []).filter((u) => u !== name) };
      saveUnitOrder(next);
      return next;
    });
    markDirty('removeUnit 删除单元');
    // 同步从所有词条上移除该单元；若没有任何词条引用它，就别写盘、也别让上层以为变了
    setVocab((prev) => {
      const next = prev.map((i) => (i.unit?.includes(name) ? { ...i, unit: i.unit.filter((u) => u !== name) } : i));
      if (next.every((it, i) => it === prev[i])) return prev;
      saveVocab(next);
      return next;
    });
  }, [unitOrder]);

  const moveUnit = useCallback((paper: string, sub: string, name: string, dir: -1 | 1) => {
    const key = `${paper}|${sub}`;
    // 先做无副作用的有效性判断：移到边界外 = 没变化，不该标脏
    const list = unitOrder[key] ?? [];
    const idx = list.indexOf(name);
    const target = idx + dir;
    if (idx < 0 || target < 0 || target >= list.length) return;
    setUnitOrder((prev) => {
      const cur = [...(prev[key] ?? [])];
      const i = cur.indexOf(name);
      if (i < 0) return prev;
      const t = i + dir;
      if (t < 0 || t >= cur.length) return prev;
      [cur[i], cur[t]] = [cur[t], cur[i]];
      const next = { ...prev, [key]: cur };
      saveUnitOrder(next);
      return next;
    });
    // 单元顺序会随发布同步给学生，属于真实变更
    markDirty('moveUnit 调整单元顺序');
  }, [unitOrder]);

  // 重命名单元：更新单元列表中的名字，并同步更新所有词条的 unit 引用
  const renameUnit = useCallback((paper: string, sub: string, oldName: string, newName: string) => {
    const key = `${paper}|${sub}`;
    // 改成同名、目标名已存在、或原单元本就不在列表里 —— 都是"没有任何变化"，不该标脏。
    // 2026-09-21：此前无条件 setVocabDirty(true)，点一下"重命名"却没真改也会报「有未发布的修改」。
    const list0 = unitOrder[key] ?? [];
    if (!oldName || !newName || oldName === newName) return;
    if (!list0.includes(oldName) || list0.includes(newName)) return;
    setUnitOrder((prev) => {
      const list = (prev[key] ?? []).map((u) => (u === oldName ? newName : u));
      const next = { ...prev, [key]: list };
      saveUnitOrder(next);
      return next;
    });
    markDirty('renameUnit 重命名单元');
    setVocab((prev) => {
      const next = prev.map((i) =>
        i.unit?.includes(oldName) ? { ...i, unit: i.unit.map((u) => (u === oldName ? newName : u)) } : i,
      );
      if (next.every((it, i) => it === prev[i])) return prev;
      saveVocab(next);
      return next;
    });
  }, [unitOrder]);

  const clearAll = useCallback(() => {
    setConfigured();
    markDirty('clearAll 清空词库');
    clearVocab();
    setVocab([]);
  }, []);

  const setSurnameOverride = useCallback((term: string, surname: string) => {
    const v = surname.trim();
    if ((surnameOverrides[term] ?? '') === v) return; // 值没变：不标脏、也不写盘
    markDirty('setSurnameOverride 改姓氏覆盖');
    setSurnameOverrides((prev) => {
      const next = v
        ? { ...prev, [term]: v }
        : (() => { const { [term]: _drop, ...rest } = prev; return rest; })();
      saveSurnameOverrides(next);
      return next;
    });
  }, [surnameOverrides]);

  const removeSurnameOverride = useCallback((term: string) => {
    if (!(term in surnameOverrides)) return; // 本就没有：什么都不做
    markDirty('removeSurnameOverride 删姓氏覆盖');
    setSurnameOverrides((prev) => {
      const { [term]: _drop, ...rest } = prev;
      saveSurnameOverrides(rest);
      return rest;
    });
  }, [surnameOverrides]);

  // 「从云端恢复」时用云端发布内容整体替换本机覆盖（本机与云端副本一起更新）
  const replaceSurnameOverrides = useCallback((overrides: SurnameOverrides) => {
    saveSurnameOverrides(overrides);
    saveCloudSurnameOverrides(overrides);
    setSurnameOverrides(overrides);
  }, []);

  // 记录一次正式练习结果：同时更新掌握度（按模式权重）、当日打卡题数、错题本。
  // opts.score 支持小数（定义题「部分正确」= 0.5）：计入正确率、掌握度不变、也不进错题本。
  // opts.elapsedMs 为该题用时，会随 XP 事件上报（服务端据此累计打卡时长、并判异常刷分）。
  //   ⚠ 它**不影响本地打卡**：本机时长仍由学习计时器累计（addStudySeconds），
  //     两条链路并行不悖，等切换口径时再合并。
  // opts.sessionId 供接龙使用（一局一个 session，服务端靠它保证「一局只结算一次」）。
  const recordItem = useCallback(
    (
      itemId: string,
      correct: boolean,
      mode: PracticeMode,
      opts?: { score?: number; elapsedMs?: number; sessionId?: string; skipXp?: boolean },
    ) => {
      const score = opts?.score ?? (correct ? 1 : 0);
      setProgress((prev) => {
        const next = recordAnswer(itemId, correct, mode, prev, score);
        saveProgress(next);
        return next;
      });
      setCheckin((prev) => {
        const next = recordFormalAnswer(prev, score);
        saveCheckIn(next);
        return next;
      });
      setWrongBook((prev) => {
        // 半对不进错题本（只是没答全，不算不会）
        const next = applyWrongAnswer(prev, itemId, score >= 0.5);
        saveWrongBook(next);
        return next;
      });

      // XP 事件：入队 + 节流补报。**不 await** —— 练习节奏不能被网络拖慢。
      // 未登录（游客）不入队：XP 按 auth.uid() 归属，服务端会拒绝匿名写入。
      //
      // opts.skipXp 供「逻辑接龙」使用：它每一步都要记（掌握度 / 题数 / 错题本），
      // 但**不能每步发 XP** —— 分值只在走完整条线时结算一次（见方案 §2.1.1）。
      // 凭借这一点，「回退刷分」（undoStep 不撤销已发的分）与「绕远刷分」
      // （无步数上限地走相邻概念）两个漏洞**自动失效**，无需再单独修代码。
      if (authUser && !opts?.skipXp) {
        enqueueXpEvents(
          [
            buildAnswerEvent({
              itemId,
              mode,
              correct,
              score,
              elapsedMs: opts?.elapsedMs,
              sessionId: opts?.sessionId,
            }),
          ],
          authUser.id,
        );
        requestXpFlush();
      }
    },
    [authUser],
  );

  // 逻辑接龙「走完整条线」时调用。**只发 XP，不记题数**：
  // 每一步的题数 / 掌握度 / 错题本已由 recordItem 记过，这里再记一次会重复计数
  // （那会虚增打卡题数、又让掌握度的 loss 翻倍）。
  // 分值由服务端按 chain_mode / chain_kind 查表得出，客户端不指定数值。
  const recordChainComplete = useCallback(
    (p: { itemId: string; sessionId: string; chainMode: ChainMode; chainKind: ChainKind }) => {
      if (!authUser) return;
      enqueueXpEvents([buildChainCompleteEvent(p)], authUser.id);
      requestXpFlush();
    },
    [authUser],
  );

  const resetProgress = useCallback(() => {
    setProgress({});
    saveProgress({});
  }, []);

  const beginStudy = useCallback(() => {
    activeRef.current += 1;
  }, []);

  const endStudy = useCallback(() => {
    activeRef.current = Math.max(0, activeRef.current - 1);
  }, []);

  const applyMakeup = useCallback((dayKey: string): boolean => {
    const next = applyMakeupCheck(checkin, dayKey);
    if (next === checkin) return false;
    setCheckin(next);
    saveCheckIn(next);
    return true;
  }, [checkin]);

  // 完成一组正式练习后调用：若当天已达标且该账号尚未弹过，则触发「打卡成功」弹窗
  //
  // ⚠ 切换口径后必须走服务端 —— 否则会出现「弹窗说打卡成功、打卡页却显示未达标」。
  //   而服务端要靠**事件**才知道今天练了多少 ⇒ 这里**先把队列发出去再查**：
  //   正常节流是 15 秒，学生刚做完的那批题很可能还在队列里，不 flush 就查不到。
  //
  // ⚠ 查失败时**不弹**（直接 return）：宁可不弹，也不可误弹 ——
  //   误弹的代价是学生同时看到「打卡成功」与「未达标」两个界面，比少一次庆祝严重得多。
  const celebrateCheckIn = useCallback(async () => {
    const today = todayKey();
    // 按账号区分「当天已弹」标记：登录用户各自独立，离线游客共用 guest 标记
    const key = authUser ? `${CELEBRATED_KEY}:user:${authUser.id}` : CELEBRATED_KEY;
    if (localStorage.getItem(key) === today) return;

    if (isServerCheckinEnabled()) {
      try {
        await flushXpQueue(); // 先把今天的题送上去
      } catch {
        // 发不出去也继续查：服务端可能已有足够事件（之前几次上报成功过）
      }
      let ok = false;
      try {
        ok = isDayChecked(await fetchServerCheckIn(), today);
      } catch {
        return; // 查不到就不弹（不可误弹）
      }
      if (!ok) return;
    } else {
      if (!isDayChecked(checkin, today)) return;
    }

    localStorage.setItem(key, today); // 确定要弹了才标记，避免查失败时把标记用掉
    setCheckinCelebration(true);
  }, [checkin, authUser]);

  const dismissCelebration = useCallback(() => setCheckinCelebration(false), []);

  const saveContextList = useCallback((ctxs: ContextPassage[]) => {
    saveContexts(ctxs);
    setContexts(ctxs);
  }, []);

  const skipIdentity = useCallback(() => {
    setSkipped(true);
  }, []);

  // 退出离线游客模式：skipped 置回 false 后 Shell 会渲染 IdentityGate（登录/注册界面）
  const exitSkip = useCallback(() => {
    setSkipped(false);
  }, []);

  // 邮箱 + 密码登录；成功返回空串，失败返回错误信息
  const signIn = useCallback(async (email: string, password: string): Promise<string> => {
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) return error.message;
    const user = data.user;
    if (!user) return '登录失败，请重试。';
    const u: AuthUser = {
      id: user.id,
      email: user.email ?? email,
      name: (user.user_metadata?.name as string) ?? '',
    };
    await establishAuth(u);
    return '';
  }, [establishAuth]);

  // 邮箱 + 密码注册（name 存进 user_metadata），成功后即登录
  const signUp = useCallback(async (email: string, password: string, name: string): Promise<string> => {
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: { data: { name } },
    });
    if (error) return error.message;
    const user = data.user;
    if (!user) return '注册失败，请重试。';
    const u: AuthUser = { id: user.id, email: user.email ?? email, name: name.trim() };
    await establishAuth(u);
    return '';
  }, [establishAuth]);

  // 登出：清除云端会话，回到登录界面（本地数据保留、按用户隔离，不互相污染）
  const signOut = useCallback(async (): Promise<void> => {
    await supabase.auth.signOut();
    setAuthUser(null);
    setIsTeacher(false);
    setIsDeveloper(false);
    setMyClasses([]);
    setStudentClass(null);
    setStudentClassLoaded(false);
    setClassRec(null);
    setClassRecLoaded(false);
    setDataScope('guest');
  }, []);

  const exportBackup = useCallback(async (): Promise<string | null> => {
    return exportBackupJson(checkin, progress, wrongBook);
  }, [checkin, progress, wrongBook]);

  const importBackup = useCallback(async (text: string): Promise<string> => {
    const res = await performImport(text);
    if (res.ok) {
      setCheckin(loadCheckIn());
      setProgress(loadProgress());
      setWrongBook(loadWrongBook());
    }
    return res.message;
  }, []);

  // 已登录用户修改自己的密码（用临时密码登录后自设新密码）
  const changePassword = useCallback(async (newPassword: string): Promise<string> => {
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    return error ? error.message : '';
  }, []);

  // 当前大纲下可见的词条：先合并覆盖层（0495 教师改过的内容），再按大纲投影卷结构
  // （0495 里原生 Paper 3 教育词条展示为 Paper 2；只在 Paper 4 出现的词条被剔除）。
  // 9699 走快路径返回同一数组引用，行为与引入 syllabus 之前完全一致。
  const scopedVocab = projectItems(applyVocabOverrides(vocab, overrides), activeSyllabus);
  const categories = [...new Set(scopedVocab.map((i) => i.category).filter(Boolean))].sort();
  // 卷列表按 syllabus 定义给出，再按「实际有词」裁剪：
  // 9699 = 四卷；0495 = 两卷（P1 研究方法/身份/分层、P2 家庭+教育）
  const papers = papersFor(activeSyllabus).filter((p) => scopedVocab.some((v) => v.paper === p));

  // 我任教班覆盖的大纲 / 年级（去重、按各自声明的顺序）。
  // 用途：教师后台的测验与试卷列表默认筛到自己教的那一档，不必每次手动切；
  // 未任教任何班（含开发者、学生）时为空数组，那边保持「全部」的现状。
  const mySyllabi = SYLLABUS_IDS.filter((id) => myClasses.some((c) => (c.syllabus ?? DEFAULT_SYLLABUS) === id));
  const myGrades = GRADE_OPTIONS
    .map((o) => o.value)
    .filter((g) => myClasses.some((c) => gradeFromClassName(c.name) === g));

  const value: StoreValue = {
    vocab,
    progress,
    contexts,
    categories,
    papers,
    activeSyllabus,
    setActiveSyllabus,
    scopedVocab,
    myClasses,
    studentClass,
    studentClassLoaded,
    classRec,
    classRecLoaded,
    refreshClassRec,
    mySyllabi,
    myGrades,
    overrides,
    saveOverride,
    clearOverride,
    checkin,
    wrongBook,
    surnameOverrides,
    importFiles,
    appendVocab,
    replaceVocab,
    clearAll,
    setSurnameOverride,
    removeSurnameOverride,
    replaceSurnameOverrides,
    vocabDirty,
    markVocabDirty,
    clearVocabDirty,
    unitOrder,
    addUnit,
    removeUnit,
    moveUnit,
    renameUnit,
    recordItem,
    recordChainComplete,
    resetProgress,
    beginStudy,
    endStudy,
    applyMakeup,
    checkinCelebration,
    celebrateCheckIn,
    dismissCelebration,
    saveContextList,
    skipped,
    authReady,
    skipIdentity,
    exitSkip,
    exportBackup,
    importBackup,
    authUser,
    isTeacher,
    isDeveloper,
    vocabUpdateBanner,
    syncVocabFromCloud,
    dismissVocabBanner,
    signIn,
    signUp,
    signOut,
    changePassword,
    inQuiz,
    setInQuiz,
  };

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore(): StoreValue {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error('useStore 必须在 StoreProvider 内使用');
  return ctx;
}

// 用于正式练习组件的学习计时：开始做题（active=true）计时，停止/卸载结束。
// 练习组件在「筛选/准备」阶段（active=false）不计数，进入题目后才开始。
export function useStudySession(active = true): void {
  const { beginStudy, endStudy } = useStore();
  useEffect(() => {
    if (!active) return;
    beginStudy();
    return () => endStudy();
  }, [active, beginStudy, endStudy]);
}

// 练习组件在「完成一组」时调用：finished 由 false→true 的边沿触发一次打卡庆祝检查
// ⚠ 切换口径后 `celebrateCheckIn` 是异步的（要先 flush 队列、再查服务端），
//   这里 fire-and-forget 即可 —— 弹窗由 state 驱动，调用方不需要等它。
export function useCelebrateCheckIn(finished: boolean): void {
  const { celebrateCheckIn } = useStore();
  const prev = useRef(false);
  useEffect(() => {
    if (finished && !prev.current) void celebrateCheckIn();
    prev.current = finished;
  }, [finished, celebrateCheckIn]);
}

// 每题用时计时器。设计成 hook 而不是让 8 个练习组件各自记时间戳，是因为
// 「下一题时重置」这一步极容易漏 —— 一旦漏掉，后面每一题都会把前面几题的时间
// 累计进去，服务端就会看到几十秒的异常用时。
//
// 三个方法，对应两种用法：
//   · `lap()`  —— **结算并重置**。绝大多数题型用这个（做完一题就取一次）。
//   · `peek()` —— 只读不重置。
//   · `reset()` —— 归零。
//
// 为什么要拆出 peek/reset 两种语义（而不是只有 lap）：**定义题**的用时必须在
// 「点击提交」那一刻取（`peek`），因为判分等待是服务端响应时间、不该算学生投入；
// 但此时还不能重置 —— 万一判分失败、学生要重答，那段重答时间得继续累加
// （约定：累计本题所有 answering 段，判分失败是系统问题，不该让学生损失时长）。
// 只有等上报真的成功了才 `reset()`。
export function useElapsedTimer(): {
  lap: () => number;
  peek: () => number;
  reset: () => void;
} {
  const t0 = useRef(Date.now());

  // ★ 离开页面期间**不计时**（2026-09-24 实测发现的真问题 + 当日晚些时候按教师判断扩展）
  //
  // 计时从「题目呈现」起算，学生若在题目呈现后离开，**离开的那段时间会被算进该题**。
  // 实测两条真实记录：6,938,167ms（115.6 分）与 8,820,004ms（147 分），
  // 与它们各自**前一题的 `answered_at` 间隔逐毫秒吻合** —— 正是「离开页面」的时长。
  // 后果：打卡时长**虚高** ⇒ 未达标被算成达标。
  //
  // ── 判据用「离开多久」而不是「是否离开」（教师 2026-09-24 的判断，成立）──
  //   切走查个词是**秒级**，真的走开是**小时级** ⇒ 用一个较大的阈值就能精准区分，
  //   而且**不会把"查词那 30 秒"也从学习时间里扣掉**（那也是在学）。
  //   若改成"一失焦就不计"，等于惩罚正常的分屏/查词，反而**低估**学生投入。
  //
  // ── 覆盖范围：`hidden` 与 `blur` 合并为同一件事 ──
  //   · `document.hidden`  —— 切标签 / 最小化 / 锁屏
  //   · `window` 失焦       —— **切到别的窗口 / 分屏**（此时 hidden 仍为 false！）
  //     后者是原先只监听 `visibilitychange` 时漏掉的一半，也是那个 42 倍 bug 的可能来源；
  //     APK（Capacitor WebView）内切到别的 App 时是否置 `hidden` 依实现而定，`blur` 更可靠。
  //   两者用**同一个状态**判断（`hidden || !hasFocus()`），避免出现
  //   「切标签立刻扣、切窗口反而不扣」这种难以向学生解释的行为。
  //
  // ── 实现：**不在离开时决定，而在回来时按阈值追认** ──
  //   离开刚开始时**无法预知会持续多久**，所以离开时只记时刻；回来时算出总时长再判断：
  //     away >  阈值  ⇒ 把这段**补回 `t0`**（等价"时钟停摆"，该段不计入）
  //     away ≤  阈值  ⇒ 不动（照常计入 —— 短暂离开属于学习过程的一部分）
  //   ⇒ 无需任何"实时暂停"机制，与原先的 hidden 逻辑同构，只是多了阈值。
  //   ⚠ `< 1 秒的瞬时失焦`天然落在阈值内、会被忽略 —— 这条很必要：
  //     移动端软键盘收起会误触发 `window.blur`（`QuizTaker` 早先已踩过这个坑）。
  //
  // 服务端另有 30 分钟上限兜底（防旧版客户端与其它异常来源），两者互补：
  // 这里让数据**本来就准**，服务端那道防的是**漏网的**。
  const awayAt = useRef(0);
  useEffect(() => {
    /** 阈值：10 分钟。取大不取小的理由 —— 误扣是**伤信任**的方向
     *  （学生以为练了半小时、系统只记两分钟），而"离开数小时"远超此值，照样拦得住。 */
    const AWAY_THRESHOLD_MS = 10 * 60 * 1000;
    const isAway = () => document.hidden || !document.hasFocus();

    /** 结算一段离开：只有**超过阈值**的部分才补回起点（等于不计） */
    const settle = () => {
      if (!awayAt.current) return;
      const away = Date.now() - awayAt.current;
      awayAt.current = 0;
      if (away > AWAY_THRESHOLD_MS) t0.current += away;
    };

    const check = () => {
      if (isAway()) {
        if (!awayAt.current) awayAt.current = Date.now();
      } else {
        settle();
      }
    };

    document.addEventListener('visibilitychange', check);
    window.addEventListener('blur', check);
    window.addEventListener('focus', check);
    return () => {
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('blur', check);
      window.removeEventListener('focus', check);
      settle(); // 卸载时结算，避免残值影响下一次挂载
    };
  }, []);

  // 用 ref 存这套方法，保证返回的引用**永远稳定**（否则每个渲染都是新对象，
  // 依赖它的 useCallback 会全部失效）。
  const api = useRef({
    lap: () => {
      const now = Date.now();
      const ms = now - t0.current;
      t0.current = now;
      return ms;
    },
    peek: () => Date.now() - t0.current,
    reset: () => {
      t0.current = Date.now();
    },
  });
  return api.current;
}
