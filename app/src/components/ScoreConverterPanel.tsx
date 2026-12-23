// 教师后台「任务管理 → 分数换算」独立页
//
// 与组卷器的「分数线换算」同一套口径（lib/score.ts 的 buildRows + bandLinear + gradeOf），
// 区别只在于：阈值不再来自题库 / gt 模板，而是教师手填的满分 + A*～E 六个原始分下限（U 恒为 0）。
// 支持批量：学生名单可手动填写或从 Excel 导入（只读姓名；原始分由教师批卷后手输），结果可导出 xlsx。
//
// Excel 名单识别：规则优先（表头关键词 / 整列内容形状）；规则拿不准时调用站内 AI
// （lib/ai.ts → POST /app-api/ai/complete，与定义题判分同一条通路，auto 档：免费模型优先）。
// 发给 AI 的只有栏目类文字与单元格类型形状，不含真实姓名（见 lib/scoreRoster.ts）。
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import * as XLSX from 'xlsx';
import { bandLinear, buildRows, gradeOf, type ThresholdRows } from '../lib/score';
import {
  ROSTER_AI_SYSTEM, buildResultAoa, buildRosterAiPrompt, buildStandardAoa, cellText, detectRoster,
  extractNames, parseRosterSpec, type Cell, type ExportRow, type Matrix, type RosterConfidence,
} from '../lib/scoreRoster';
import { callComplete } from '../lib/ai';

const GRADES = ['A*', 'A', 'B', 'C', 'D', 'E'] as const;
type Grade = (typeof GRADES)[number];
const ANCHOR: Record<Grade | 'U', number> = { 'A*': 90, A: 80, B: 70, C: 60, D: 50, E: 40, U: 0 };
const DRAFT_KEY = 'socio_vocab_score_converter_v1';

interface StudentRow { id: number; name: string; raw: string; }
interface ImportSheet { name: string; matrix: Matrix; }
interface ImportState {
  fileName: string;
  sheets: ImportSheet[];
  sheetIdx: number;
  headerRow: number | null;
  nameCol: number;
  dataStartRow: number;
  source: 'rule' | 'ai' | 'manual';
  note: string;
  aiModel: string;
  aiBusy: boolean;
  aiError: string;
}
interface Draft { fullRaw: string; thr: Record<Grade, string>; rows: { name: string; raw: string }[]; }

const emptyThr = (): Record<Grade, string> => ({ 'A*': '', A: '', B: '', C: '', D: '', E: '' });

function loadDraft(): Draft {
  const base: Draft = { fullRaw: '', thr: emptyThr(), rows: [] };
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return base;
    const d = JSON.parse(raw) as Partial<Draft>;
    if (typeof d.fullRaw === 'string') base.fullRaw = d.fullRaw.slice(0, 12);
    if (d.thr && typeof d.thr === 'object') {
      for (const g of GRADES) {
        const v = (d.thr as unknown as Record<string, unknown>)[g];
        if (typeof v === 'string') base.thr[g] = v.slice(0, 12);
      }
    }
    if (Array.isArray(d.rows)) {
      base.rows = d.rows.slice(0, 500).map((r) => ({
        name: String((r as { name?: unknown })?.name ?? '').slice(0, 60),
        raw: String((r as { raw?: unknown })?.raw ?? '').slice(0, 12),
      }));
    }
  } catch {
    /* 草稿损坏 / 本机存储不可用：当作空草稿 */
  }
  return base;
}

/** 非负整数解析：只接受纯数字（不接受小数、负号、科学计数法） */
const parseNonNegInt = (s: string): number | null => {
  const t = s.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
};

const colLetter = (i: number): string => {
  let s = '';
  let n = i;
  do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } while (n >= 0);
  return s;
};

type Std = { ok: true; errors: string[]; full: number; aStar: number; t: ThresholdRows; table: ReturnType<typeof buildRows> }
  | { ok: false; errors: string[] };

type RowEval = { state: 'empty' } | { state: 'invalid'; reason: string } | { state: 'ok'; pct: number; grade: string };

export default function ScoreConverterPanel() {
  const [init] = useState<Draft>(loadDraft);
  const nextId = useRef(init.rows.length + 1);
  const [fullRaw, setFullRaw] = useState(init.fullRaw);
  const [thr, setThr] = useState<Record<Grade, string>>(init.thr);
  const [rows, setRows] = useState<StudentRow[]>(() => init.rows.map((r, i) => ({ id: i + 1, name: r.name, raw: r.raw })));
  const [imp, setImp] = useState<ImportState | null>(null);
  const [msg, setMsg] = useState('');
  const fileRef = useRef<HTMLInputElement | null>(null);
  const aiSeq = useRef(0);

  // 草稿自动暂存在本机浏览器（不写数据库、不上云）：切去别的后台页再回来，名单和已填分数还在
  useEffect(() => {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify({ fullRaw, thr, rows: rows.map(({ name, raw }) => ({ name, raw })) }));
    } catch {
      /* 本机存储不可用就算了 */
    }
  }, [fullRaw, thr, rows]);

  // ---------- 换算标准校验 ----------
  const std: Std = useMemo(() => {
    const errors: string[] = [];
    const full = parseNonNegInt(fullRaw);
    if (full == null || full <= 0) errors.push('满分：请填写正整数');
    const vals = {} as Record<Grade, number>;
    for (const g of GRADES) {
      const v = parseNonNegInt(thr[g]);
      if (v == null) errors.push(`${g} 分数线：请填写非负整数（A*～E 全部必填）`);
      else vals[g] = v;
    }
    if (full != null && full > 0 && errors.length === 0) {
      if (full < vals['A*']) errors.push('分数线顺序：满分须 ≥ A*');
      if (!(vals['A*'] > vals.A && vals.A > vals.B && vals.B > vals.C && vals.C > vals.D && vals.D > vals.E && vals.E >= 1)) {
        errors.push('分数线须满足 满分 ≥ A* > A > B > C > D > E ≥ 1（每个等第的原始分下限应严格递减）');
      }
    }
    if (errors.length > 0 || full == null) return { ok: false, errors };
    const t: ThresholdRows = { A: vals.A, B: vals.B, C: vals.C, D: vals.D, E: vals.E };
    const aStar = vals['A*'];
    return { ok: true, errors, full, aStar, t, table: buildRows(t, full, aStar) };
  }, [fullRaw, thr]);

  const evalRow = (raw: string): RowEval => {
    const s = raw.trim();
    if (s === '') return { state: 'empty' };
    const n = parseNonNegInt(s);
    if (n == null) return { state: 'invalid', reason: '原始分请填非负整数' };
    if (!std.ok) return { state: 'empty' };
    if (n > std.full) return { state: 'invalid', reason: `不能超过满分 ${std.full}` };
    const pct = bandLinear(n, std.full, std.table);
    if (pct == null) return { state: 'invalid', reason: '无法换算' };
    return { state: 'ok', pct, grade: gradeOf(n, std.t, std.aStar) };
  };

  // ---------- 名单表格操作 ----------
  const addRow = () => {
    setRows((prev) => [...prev, { id: nextId.current++, name: '', raw: '' }]);
    setMsg('');
  };
  const updateRow = (id: number, patch: Partial<Pick<StudentRow, 'name' | 'raw'>>) => {
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
    setMsg('');
  };
  const removeRow = (id: number) => setRows((prev) => prev.filter((r) => r.id !== id));
  const clearRows = () => {
    if (rows.length === 0) return;
    if (!window.confirm(`清空名单里的 ${rows.length} 行（含已填的姓名与原始分）？`)) return;
    setRows([]);
    setImp(null);
    setMsg('');
  };

  // ---------- Excel 名单导入 ----------
  const impMatrix: Matrix = imp ? imp.sheets[imp.sheetIdx]?.matrix ?? [] : [];
  const impNCols = impMatrix.reduce((m, r) => Math.max(m, r?.length ?? 0), 0);
  const impNames = imp ? extractNames(impMatrix, imp.nameCol, imp.dataStartRow) : [];

  const runAi = async (sheetName: string, matrix: Matrix, idx: number, fileName: string) => {
    const seq = ++aiSeq.current;
    setImp((cur) => (cur && cur.fileName === fileName && cur.sheetIdx === idx ? { ...cur, aiBusy: true, aiError: '' } : cur));
    try {
      const nCols = matrix.reduce((m, r) => Math.max(m, r?.length ?? 0), 0);
      const prompt = buildRosterAiPrompt(sheetName, matrix);
      const res = await callComplete(prompt, { system: ROSTER_AI_SYSTEM, maxTokens: 600, temperature: 0 });
      if (seq !== aiSeq.current) return; // 期间换了工作表 / 手动改了设置 / 取消：丢弃这次结果
      const spec = parseRosterSpec(res.text, matrix.length, nCols);
      if (!spec) {
        setImp((cur) => (cur && cur.fileName === fileName && cur.sheetIdx === idx ? { ...cur, aiBusy: false, aiError: 'AI 返回的内容无法解析，请手动指定列/行' } : cur));
        return;
      }
      const names = extractNames(matrix, spec.nameCol, spec.dataStartRow);
      if (names.length === 0) {
        setImp((cur) => (cur && cur.fileName === fileName && cur.sheetIdx === idx ? { ...cur, aiBusy: false, aiError: 'AI 给出的列没有读到姓名，请手动指定列/行' } : cur));
        return;
      }
      setImp((cur) => (cur && cur.fileName === fileName && cur.sheetIdx === idx
        ? { ...cur, headerRow: spec.headerRow, nameCol: spec.nameCol, dataStartRow: spec.dataStartRow, source: 'ai', aiModel: res.model || res.tier || '', aiBusy: false, aiError: '' }
        : cur));
    } catch (e) {
      if (seq !== aiSeq.current) return;
      setImp((cur) => (cur && cur.fileName === fileName && cur.sheetIdx === idx
        ? { ...cur, aiBusy: false, aiError: `AI 识别失败：${e instanceof Error ? e.message : String(e)}（可手动指定列/行）` }
        : cur));
    }
  };

  const openSheet = (state: ImportState, idx: number) => {
    const sh = state.sheets[idx];
    if (!sh) return;
    aiSeq.current += 1; // 作废上一张表还在路上的 AI 请求
    const guess = detectRoster(sh.matrix);
    const base: ImportState = {
      ...state,
      sheetIdx: idx,
      headerRow: guess.headerRow,
      nameCol: guess.nameCol >= 0 ? guess.nameCol : 0,
      dataStartRow: guess.dataStartRow,
      source: 'rule',
      note: guess.note,
      aiModel: '',
      aiBusy: false,
      aiError: '',
    };
    setImp(base);
    // 规则拿不准（没找到 / 表头有歧义）才请 AI；纯内容形状推断（无表头）规则已给出合理结果，不再花钱调模型
    const needAi = guess.source === 'none' || (guess.source === 'header' && (guess.confidence as RosterConfidence) !== 'high');
    if (needAi) void runAi(sh.name, sh.matrix, idx, base.fileName);
  };

  const onFilePicked = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // 同一个文件改完可以再选一次
    if (!file) return;
    setMsg('');
    try {
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: 'array' });
      const sheets: ImportSheet[] = [];
      for (const name of wb.SheetNames) {
        const ws = wb.Sheets[name];
        if (!ws) continue;
        const matrix = XLSX.utils.sheet_to_json<Cell[]>(ws, { header: 1, defval: '', raw: false }) as Cell[][];
        if (!matrix.some((r) => r.some((c) => cellText(c) !== ''))) continue;
        sheets.push({ name, matrix });
      }
      if (sheets.length === 0) {
        setImp(null);
        setMsg('这个文件里没有可读取的表格内容');
        return;
      }
      const state: ImportState = {
        fileName: file.name, sheets, sheetIdx: 0, headerRow: null, nameCol: 0, dataStartRow: 0,
        source: 'rule', note: '', aiModel: '', aiBusy: false, aiError: '',
      };
      openSheet(state, 0);
    } catch (err) {
      setImp(null);
      setMsg(`读取 Excel 失败：${err instanceof Error ? err.message : String(err)}（请确认是 .xlsx / .xls / .csv 文件）`);
    }
  };

  const switchSheet = (idx: number) => {
    if (!imp) return;
    openSheet({ ...imp, aiBusy: false, aiError: '', aiModel: '' }, idx);
  };

  const manualOverride = (patch: Partial<Pick<ImportState, 'headerRow' | 'nameCol' | 'dataStartRow'>>) => {
    aiSeq.current += 1; // 手动改了就不让还在路上的 AI 结果覆盖
    setImp((cur) => (cur ? { ...cur, ...patch, source: 'manual', aiBusy: false, aiError: '', aiModel: '' } : cur));
  };

  const applyImport = () => {
    if (!imp) return;
    if (impNames.length === 0) return;
    if (rows.length > 0 && !window.confirm(`用这份名单（${impNames.length} 人）替换当前名单（${rows.length} 行）？已填的原始分会丢失。`)) return;
    setRows(impNames.map((name) => ({ id: nextId.current++, name, raw: '' })));
    setImp(null);
    setMsg(`已导入 ${impNames.length} 人，请在表格里填写原始分`);
  };

  // ---------- 导出 ----------
  const doExport = () => {
    if (!std.ok) return;
    const out: ExportRow[] = [];
    for (const r of rows) {
      const name = r.name.trim();
      if (!name) continue;
      const res = evalRow(r.raw);
      if (res.state !== 'ok') continue;
      out.push({ name, raw: Number(r.raw.trim()), pct: Number(res.pct.toFixed(1)), grade: res.grade });
    }
    if (out.length === 0) {
      setMsg('还没有可导出的成绩：请至少填写一位学生的姓名和有效的原始分');
      return;
    }
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet(buildResultAoa(out));
    ws['!cols'] = [{ wch: 6 }, { wch: 16 }, { wch: 10 }, { wch: 18 }, { wch: 8 }];
    XLSX.utils.book_append_sheet(wb, ws, '分数换算');
    const ws2 = XLSX.utils.aoa_to_sheet(buildStandardAoa(std.full, std.t, std.aStar));
    ws2['!cols'] = [{ wch: 10 }, { wch: 14 }, { wch: 22 }];
    XLSX.utils.book_append_sheet(wb, ws2, '换算标准');
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const fname = `分数换算_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}.xlsx`;
    XLSX.writeFile(wb, fname);
    const skipped = rows.length - out.length;
    setMsg(`已导出 ${out.length} 人` + (skipped > 0 ? `（另有 ${skipped} 行未填姓名或原始分无效，未导出）` : ''));
  };

  // ---------- 渲染 ----------
  const resultCount = rows.reduce((n, r) => n + (evalRow(r.raw).state === 'ok' ? 1 : 0), 0);

  return (
    <div className="scv">
      {/* ===== 换算标准 ===== */}
      <div className="card">
        <h3 style={{ marginTop: 0, marginBottom: '0.3rem' }}>换算标准</h3>
        <p className="muted" style={{ fontSize: '0.85rem', margin: '0 0 0.6rem' }}>
          与组卷器的「分数线换算」同一套口径：按各等第的原始分下限做档内线性插值（A*=90、A=80、B=70、C=60、D=50、E=40、U=0，满分为 100）。
          这里不读取题库或分数线模板，满分与 A*～E 六个分数线全部由教师手填；U 恒为 0，不用填。
        </p>
        <div className="row" style={{ gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap', marginBottom: '0.5rem' }}>
          <span className="muted" style={{ fontSize: '0.85rem' }}>满分</span>
          <input
            className="grp-input scv-full"
            inputMode="numeric"
            value={fullRaw}
            onChange={(e) => { setFullRaw(e.target.value); setMsg(''); }}
            placeholder="如 60"
            aria-label="满分"
          />
          <span className="muted" style={{ fontSize: '0.78rem' }}>原始分只收整数（小数暂不支持）</span>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table className="grp-score-table scv-std-table">
            <thead>
              <tr><th>等级</th><th>原始分下限（教师填）</th><th>换算（100 分制）锚点</th></tr>
            </thead>
            <tbody>
              {GRADES.map((g) => (
                <tr key={g}>
                  <td><strong>{g}</strong></td>
                  <td>
                    <input
                      className="grp-input"
                      inputMode="numeric"
                      value={thr[g]}
                      onChange={(e) => { setThr((p) => ({ ...p, [g]: e.target.value })); setMsg(''); }}
                      placeholder={`${g} 下限`}
                      aria-label={`${g} 分数线`}
                    />
                  </td>
                  <td>{ANCHOR[g]}</td>
                </tr>
              ))}
              <tr>
                <td><strong>U</strong></td>
                <td className="muted">恒为 0（不用填）</td>
                <td>{ANCHOR.U}</td>
              </tr>
            </tbody>
          </table>
        </div>
        {std.errors.length > 0 && (
          <div className="scv-errors" role="alert">
            {std.errors.map((er, i) => <div key={i}>{er}</div>)}
          </div>
        )}
      </div>

      {/* ===== 学生名单与成绩 ===== */}
      <div className="card" style={{ marginTop: '0.8rem' }}>
        <div className="row" style={{ alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
          <h3 style={{ margin: 0 }}>学生名单与成绩</h3>
          <span className="muted" style={{ fontSize: '0.8rem' }}>Excel 只读姓名；原始分由教师批卷后手填</span>
          <span className="spacer" />
          <button className="grp-go" onClick={() => fileRef.current?.click()}>导入 Excel 名单</button>
          <button className="grp-btn" onClick={addRow}>添加一行</button>
          <button className="grp-btn" onClick={doExport} disabled={!std.ok || rows.length === 0 || resultCount === 0} title="导出 姓名 / 原始分 / 换算分 / 等第，以及本次的换算标准">导出结果 Excel</button>
          <button className="grp-btn" onClick={clearRows} disabled={rows.length === 0}>清空名单</button>
          <input
            ref={fileRef}
            type="file"
            accept=".xlsx,.xls,.csv"
            style={{ display: 'none' }}
            onChange={(e) => void onFilePicked(e)}
          />
        </div>
        <p className="muted" style={{ fontSize: '0.78rem', margin: '0.35rem 0 0' }}>
          名单与换算标准会自动暂存在本机浏览器（不上云）；换电脑 / 清浏览器数据后需重新输入。
        </p>
        {msg && <p className="scv-msg" role="status">{msg}</p>}

        {imp && (
          <div className="scv-import">
            <div className="row" style={{ alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
              <strong style={{ fontSize: '0.9rem' }}>导入名单：{imp.fileName}</strong>
              {imp.sheets.length > 1 && (
                <label className="muted scv-mini">工作表
                  <select className="grp-input" value={imp.sheetIdx} onChange={(e) => switchSheet(Number(e.target.value))}>
                    {imp.sheets.map((s, i) => <option key={i} value={i}>{s.name}</option>)}
                  </select>
                </label>
              )}
              <span className="spacer" />
              <button className="grp-btn" onClick={() => { aiSeq.current += 1; setImp(null); }}>取消导入</button>
            </div>
            <p className="scv-import-line">
              识别方式：<strong>{imp.aiBusy ? '正在用 AI 识别…' : imp.source === 'ai' ? `AI 辅助识别${imp.aiModel ? `（${imp.aiModel}）` : ''}` : imp.source === 'manual' ? '手动指定' : '规则识别'}</strong>
              {' · '}表头：{imp.headerRow == null ? '无' : `第 ${imp.headerRow + 1} 行`}
              {' · '}姓名列：{impNCols > 0 ? `第 ${imp.nameCol + 1} 列（${colLetter(imp.nameCol)}）` : '—'}
              {' · '}数据从第 {imp.dataStartRow + 1} 行开始
              {' · '}共 <strong>{impNames.length}</strong> 人
            </p>
            {imp.source === 'rule' && imp.note && <p className="muted scv-import-sub">规则识别：{imp.note}</p>}
            {imp.aiBusy && (
              <p className="muted scv-import-sub">正在请站内 AI 判断哪一列是姓名、从哪一行开始读（只发送栏目文字与单元格类型形状，不发送真实姓名）…</p>
            )}
            {imp.aiError && <p className="scv-err-text scv-import-sub">{imp.aiError}</p>}
            <details className="scv-manual">
              <summary>手动指定表头行 / 姓名列 / 起始行（识别不准时用）</summary>
              <div className="row" style={{ gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center', marginTop: '0.45rem' }}>
                <label className="muted scv-mini">表头行
                  <select
                    className="grp-input"
                    value={imp.headerRow == null ? '' : String(imp.headerRow)}
                    onChange={(e) => manualOverride({ headerRow: e.target.value === '' ? null : Number(e.target.value) })}
                  >
                    <option value="">无表头</option>
                    {Array.from({ length: Math.min(impMatrix.length, 30) }, (_, i) => <option key={i} value={i}>第 {i + 1} 行</option>)}
                  </select>
                </label>
                <label className="muted scv-mini">姓名列
                  <select className="grp-input" value={String(imp.nameCol)} onChange={(e) => manualOverride({ nameCol: Number(e.target.value) })}>
                    {Array.from({ length: impNCols }, (_, i) => <option key={i} value={i}>第 {i + 1} 列（{colLetter(i)}）</option>)}
                  </select>
                </label>
                <label className="muted scv-mini">数据起始行
                  <select className="grp-input" value={String(imp.dataStartRow)} onChange={(e) => manualOverride({ dataStartRow: Number(e.target.value) })}>
                    {Array.from({ length: Math.min(impMatrix.length, 80) }, (_, i) => <option key={i} value={i}>第 {i + 1} 行</option>)}
                  </select>
                </label>
                <button className="grp-btn" disabled={imp.aiBusy} onClick={() => { const sh = imp.sheets[imp.sheetIdx]; if (sh) void runAi(sh.name, sh.matrix, imp.sheetIdx, imp.fileName); }}>让 AI 重新识别</button>
              </div>
            </details>
            <div className="scv-preview">
              {impNames.length === 0 ? (
                <span className="scv-err-text">当前设置下没有读到姓名，请调整列 / 行。</span>
              ) : (
                <>
                  <span className="muted" style={{ fontSize: '0.8rem' }}>姓名预览：</span>
                  {impNames.slice(0, 12).map((n, i) => <span className="badge" key={i}>{n}</span>)}
                  {impNames.length > 12 && <span className="muted" style={{ fontSize: '0.8rem' }}>…等 {impNames.length} 人</span>}
                </>
              )}
            </div>
            <div className="row" style={{ gap: '0.4rem', marginTop: '0.55rem', flexWrap: 'wrap' }}>
              <button className="grp-go" disabled={impNames.length === 0 || imp.aiBusy} onClick={applyImport}>
                用这份名单替换当前名单（{impNames.length} 人）
              </button>
              <span className="muted" style={{ fontSize: '0.78rem', alignSelf: 'center' }}>导入只带姓名；原始分导入后由教师逐行手填</span>
            </div>
          </div>
        )}

        {rows.length === 0 ? (
          <p className="muted scv-empty">还没有名单：点「导入 Excel 名单」读取学生姓名，或点「添加一行」手动填写。</p>
        ) : (
          <div className="scv-table-wrap">
            <table className="grp-score-table scv-table">
              <thead>
                <tr><th>#</th><th>学生姓名</th><th>原始分</th><th>换算分（100 分制）</th><th>等第</th><th></th></tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const res = evalRow(r.raw);
                  return (
                    <tr key={r.id}>
                      <td className="muted">{i + 1}</td>
                      <td>
                        <input
                          className="grp-input scv-name"
                          value={r.name}
                          onChange={(e) => updateRow(r.id, { name: e.target.value })}
                          placeholder="学生姓名"
                          aria-label={`第 ${i + 1} 行学生姓名`}
                        />
                      </td>
                      <td>
                        <input
                          className={`grp-input scv-raw ${res.state === 'invalid' ? 'scv-invalid' : ''}`}
                          inputMode="numeric"
                          value={r.raw}
                          onChange={(e) => updateRow(r.id, { raw: e.target.value })}
                          placeholder="原始分"
                          aria-label={`第 ${i + 1} 行原始分`}
                        />
                      </td>
                      <td>
                        {res.state === 'ok'
                          ? <strong className="scv-pct">{res.pct.toFixed(1)}</strong>
                          : res.state === 'invalid'
                            ? <span className="scv-err-text">{res.reason}</span>
                            : <span className="muted">—</span>}
                      </td>
                      <td>{res.state === 'ok' ? <span className="badge">{res.grade}</span> : <span className="muted">—</span>}</td>
                      <td>
                        <button className="grp-btn scv-del" onClick={() => removeRow(r.id)} aria-label={`删除第 ${i + 1} 行`}>删除</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {rows.length > 0 && (
          <p className="muted" style={{ fontSize: '0.8rem', margin: '0.5rem 0 0' }}>
            共 {rows.length} 人，已算出 {resultCount} 人{std.ok ? '' : '（换算标准填好后才会出结果）'}。
          </p>
        )}
      </div>
    </div>
  );
}
