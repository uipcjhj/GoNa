"use client";
// 주간 업계동향 — curation workflow: 뉴스 수집 → AI 추천 → 사용자 검토 → 최종 선정 → Excel 출력
import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { CalendarRange, ChevronDown, ChevronLeft, ChevronRight, FileSpreadsheet, Files, Image as ImageIcon, Loader2, MoreHorizontal, Newspaper, Presentation, RefreshCw, Sparkles, Wand2 } from "lucide-react";
import type { Period } from "@/lib/weekly/period";
import type { WeeklyView, WeeklyRow } from "@/lib/weekly/view";
import type { ReportStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import { ReadOnlyContext, postJson } from "./parts";
import { RecommendTab } from "./rec-tab";
import { AllTab } from "./all-tab";
import { RejectsTab } from "./rejects-tab";
import { EditorTab } from "./editor-tab";
import { ExportTab } from "./export-tab";
import { LibraryModal } from "./library-modal";
import { SummaryPanel } from "./summary-panel";
import { revOf } from "@/lib/weekly/effective";

export type Tab = "rec" | "all" | "rejects" | "edit" | "export";

function periodQuery(p: Period): Record<string, string> {
  return p.key === "custom" && p.offset === 0 ? { p: "custom", start: p.startDate, end: p.endDate } : { w: String(p.offset) };
}

export function WeeklyBoard({ period, view, tab: tabIn, readOnly = false }: { period: Period; view: WeeklyView; tab: Tab; readOnly?: boolean }) {
  // tab switching is client-side only (URL kept in sync without a server round trip / full re-render)
  const [tabState, setTabState] = useState<Tab>(tabIn);
  const tab: Tab = readOnly && (tabState === "edit" || tabState === "export") ? "rec" : tabState;
  const [allFilter, setAllFilter] = useState<{ key: string; n: number }>({ key: "all", n: 0 });
  const router = useRouter();
  const pq = periodQuery(period);
  const [overrides, setOverrides] = useState<Record<string, ReportStatus>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [menu, setMenu] = useState<"collect" | "more" | "export" | null>(null);
  const [library, setLibrary] = useState(false);
  const [custom, setCustom] = useState({ open: period.key === "custom", start: period.startDate, end: period.endDate });

  const rows: WeeklyRow[] = useMemo(() => view.rows.map((r) => (overrides[r.id] ? { ...r, reportStatus: overrides[r.id] } : r)), [view.rows, overrides]);
  const withOv = (list: WeeklyRow[]) => list.map((r) => (overrides[r.id] ? { ...r, reportStatus: overrides[r.id] } : r));
  const extraRows = useMemo(() => withOv(view.extraRows), [view.extraRows, overrides]); // eslint-disable-line react-hooks/exhaustive-deps
  const dupRows = useMemo(() => withOv(view.dupRows), [view.dupRows, overrides]); // eslint-disable-line react-hooks/exhaustive-deps
  const byId = useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows]);
  const selected = rows.filter((r) => r.reportStatus === "selected").length;
  const refresh = () => { setOverrides({}); router.refresh(); };

  const go = (params: Record<string, string>) => router.push(`/weekly?${new URLSearchParams({ ...params, tab })}`);
  const setTab = (t: Tab, filter?: string) => {
    setTabState(t);
    if (filter) setAllFilter((f) => ({ key: filter, n: f.n + 1 }));
    window.history.replaceState(null, "", `/weekly?${new URLSearchParams({ ...pq, tab: t })}`);
  };

  async function act(key: string, fn: () => Promise<string | void>) {
    setBusy(key);
    setMsg(null);
    setMenu(null);
    try {
      const m = await fn();
      if (m) setMsg({ text: m });
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : String(e), error: true });
    } finally {
      setBusy(null);
    }
  }
  async function setStatus(ids: string[], s: ReportStatus) {
    setOverrides((o) => ({ ...o, ...Object.fromEntries(ids.map((id) => [id, s])) }));
    try {
      await postJson("/api/weekly/item", { ...pq, ids, status: s });
      if (tab === "edit" || ids.some((id) => extraRows.some((r) => r.id === id) || dupRows.some((r) => r.id === id))) router.refresh(); // 필터 제외·중복 기사를 선정하면 보고서 목록으로 이동
    } catch (e) {
      setMsg({ text: `상태 저장 실패: ${e instanceof Error ? e.message : e}`, error: true });
    }
  }
  const startJob = (key: string, url: string, body: object, label: string) =>
    act(key, async () => {
      const d = await postJson(url, { ...pq, ...body });
      return d.busy ? "이미 실행 중인 작업이 있습니다. 상단 진행 상태에서 확인하세요." : `${label} 작업을 시작했습니다. 완료되면 화면이 자동으로 갱신됩니다.`;
    });
  const regenerate = (includeUnverified = view.curation.includeUnverified, target = view.curation.target) =>
    act("curate", async () => {
      const d = await postJson("/api/weekly/curate", { ...pq, action: "generate", includeUnverified, target });
      router.refresh();
      const base = `AI 추천을 다시 생성했습니다 — 추천 ${d.curation.picks.length}건, 유효 후보 ${d.curation.rejects.length}건, 검증 대기 ${d.curation.pending?.length ?? d.curation.needsCheck.length}건, 제외 ${d.curation.excluded?.length ?? 0}건.`;
      // one button: rank, then let Gemini read the top candidates (summary / category / facts) — completed ones are never re-called
      {
        const a = await postJson("/api/weekly/analyze", { ...pq, scope: "auto" }).catch(() => null);
        if (a && !a.busy) return view.ai ? `${base} 상위 후보의 원문 게재일 확인과 Gemini 검증을 시작했습니다 — 끝나면 요약·분류가 자동으로 채워집니다.` : `${base} 상위 후보의 원문 게재일 확인을 시작했습니다 (Gemini 미연결 — 요약은 만들지 않음).`;
      }
      return base;
    });
  const selectAll = () =>
    act("selectall", async () => {
      const d = await postJson("/api/weekly/curate", { ...pq, action: "select_picks" });
      refresh();
      return `추천 기사 ${d.selected}건을 보고서에 선정했습니다. '보고서 편집'에서 순서와 문구를 확인하세요.`;
    });
  async function download(kind: "excel" | "pptx" | "both" | "analysis") {
    // warn before exporting articles that are not verified (AI analysis, publication date, source, user approval)
    const doc = await postJson("/api/weekly/report-doc", pq).catch(() => null);
    const bad = ((doc?.doc?.items ?? []) as { order: number; title: string; quality: { problems: string[]; approved: boolean } }[]).filter((a) => a.quality.problems.length || !a.quality.approved);
    if (bad.length && !window.confirm(`검증되지 않은 선정 기사 ${bad.length}건이 있습니다.\n\n${bad.slice(0, 8).map((a) => `${a.order}. ${a.title.slice(0, 40)} — ${a.quality.problems[0] ?? "사용자 승인 전"}`).join("\n")}${bad.length > 8 ? `\n… 외 ${bad.length - 8}건` : ""}\n\n그래도 내려받을까요? (요약이 없는 기사는 '[검토 필요]'로 표시됩니다)`)) return;
    await act(kind, async () => {
      const files: ("excel" | "pptx" | "analysis")[] = kind === "both" ? ["excel", "pptx"] : [kind];
      for (const f of files) await downloadReport(f, pq);
      return kind === "both" ? "Excel과 PowerPoint 파일을 내려받았습니다." : undefined;
    });
  }

  // KPI cards double as filters: click → matching list (tab + filter kept in sync)
  const kpis: { label: string; value: number; sub: string; accent?: boolean; warn?: boolean; tab: Tab; filter?: string }[] = [
    // 수집 = 기간 내 저장된 기사(중복 제외). 목록(전체 수집 기사 탭)은 관련성 필터·분석 대기·오류를 뺀 분석 완료 기사
    { label: "수집 기사", value: view.counts.collected, sub: `기간 내 ${view.breakdown.period} − 중복 ${view.breakdown.duplicate} · 요약 완료 ${view.summary.done + view.summary.partial + view.summary.review}/${view.summary.targets}`, tab: "all", filter: "all" },
    { label: "AI 추천", value: view.curation.picks.length, sub: (view.curation.shortfall ?? 0) > 0 ? `기준 ${view.target}건 · ${view.curation.shortfall}건 부족` : `기준 ${view.target}건`, accent: true, tab: "rec" },
    { label: "보고서 선정", value: selected, sub: selected === view.target ? "기준 충족" : `기준 ${view.target}건`, tab: readOnly ? "all" : "edit", filter: readOnly ? "selected" : undefined },
    { label: "유효 후보", value: view.curation.rejects.length, sub: `메인 외 참고 · 검증 대기 ${view.curation.pending?.length ?? 0} · 제외 ${view.curation.excluded?.length ?? 0}`, tab: "rejects" },
    { label: "확인 필요", value: view.curation.needsCheck.length, sub: "발행일·AI 검증·구분", warn: view.curation.needsCheck.length > 0, tab: "all", filter: "review" },
  ];
  const kpiActive = (k: (typeof kpis)[number]) => tab === k.tab && (k.tab !== "all" || (k.filter ?? "all") === allFilter.key);
  const [visited, setVisited] = useState<Set<Tab>>(() => new Set([tab]));
  if (!visited.has(tab)) setVisited(new Set([...visited, tab]));
  const analyze = (body: object, label: string) => startJob("analyze", "/api/weekly/analyze", body, label);
  const tabs: { key: Tab; label: string; n?: number }[] = [
    { key: "rec", label: "AI 추천 기사", n: view.curation.picks.length },
    { key: "all", label: "전체 수집 기사", n: rows.length + view.extraRows.length },
    { key: "rejects", label: "유효 후보·대기·제외", n: view.curation.rejects.length },
    { key: "edit", label: "보고서 편집", n: selected },
    { key: "export", label: "내보내기·PPT 미리보기" },
  ].filter((t) => !readOnly || (t.key !== "edit" && t.key !== "export")) as { key: Tab; label: string; n?: number }[];

  return (
    <ReadOnlyContext.Provider value={readOnly}>
    <div className="mx-auto max-w-[1120px] space-y-6 pb-10">
      {/* header */}
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <p className="text-[13px] font-medium tracking-wide text-sky-700">WEEKLY MARKET INTELLIGENCE</p>
          <h1 className="mt-0.5 flex items-center gap-2 text-[26px] font-bold leading-tight text-slate-950"><CalendarRange className="h-6 w-6 text-brand" />주간 업계동향</h1>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <div className="flex items-center rounded-lg border border-line bg-surface">
              <button className="rounded-l-lg p-2 text-slate-500 hover:bg-slate-100" aria-label="이전 주" onClick={() => go({ w: String(period.offset - 1) })}><ChevronLeft className="h-4 w-4" /></button>
              <span className="px-2 text-sm font-medium tabular text-slate-900">{period.startDate} ~ {period.endDate}</span>
              <button className="rounded-r-lg p-2 text-slate-500 hover:bg-slate-100 disabled:opacity-30" aria-label="다음 주" disabled={period.offset >= 0 || period.key === "custom"} onClick={() => go({ w: String(period.offset + 1) })}><ChevronRight className="h-4 w-4" /></button>
            </div>
            <select value={custom.open ? "custom" : period.key} onChange={(e) => (e.target.value === "custom" ? setCustom({ ...custom, open: true }) : go(e.target.value === "this" ? { w: "0" } : e.target.value === "prev" ? { w: "-2" } : { w: "-1" }))} className="h-9 rounded-lg border border-line bg-surface px-2 text-sm text-slate-800">
              <option value="last">지난주</option><option value="this">이번 주</option><option value="prev">이전 주</option><option value="custom">사용자 지정</option>
            </select>
            {custom.open && (
              <span className="flex flex-wrap items-center gap-1.5">
                <input type="date" value={custom.start} onChange={(e) => setCustom({ ...custom, start: e.target.value })} className="h-9 rounded-lg border border-line bg-surface px-2 text-sm" />
                <span className="text-slate-400">~</span>
                <input type="date" value={custom.end} onChange={(e) => setCustom({ ...custom, end: e.target.value })} className="h-9 rounded-lg border border-line bg-surface px-2 text-sm" />
                <button onClick={() => go({ p: "custom", start: custom.start, end: custom.end })} className="h-9 rounded-lg border border-line px-3 text-sm text-slate-700 hover:border-sky-200">적용</button>
              </span>
            )}
            <span className="text-[13px] text-slate-500">한국시간 월 00:00 ~ 일 23:59 · 기사 발행일 기준</span>
          </div>
        </div>

        {readOnly ? (
          <div className="rounded-lg border border-line bg-surface px-3.5 py-2 text-[13px] text-slate-500">읽기 전용 · 보고서 선정 <b className="text-slate-900">{selected}</b>건</div>
        ) : (
        <div className="relative flex flex-wrap gap-2">
          <div className="relative">
            <button onClick={() => setMenu(menu === "collect" ? null : "collect")} disabled={!!busy} className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-slate-300 bg-surface-2 px-3.5 text-sm text-slate-800 hover:border-sky-200 disabled:opacity-50">
              {busy === "collect" || busy === "this" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Newspaper className="h-4 w-4" />}기사 수집<ChevronDown className="h-3.5 w-3.5" />
            </button>
            {menu === "collect" && (
              <div className="absolute right-0 z-40 mt-1 w-72 rounded-xl border border-line bg-navy-900 p-1.5 shadow-2xl">
                <MenuItem title="선택 기간 다시 검색" desc="이 주간의 국내외 뉴스를 수집 (저장된 기사는 중복 저장 안 함)" onClick={() => startJob("collect", "/api/weekly/collect", {}, "선택 기간 검색")} />
                {view.resume && <MenuItem title={`이어서 수집 (실패 ${view.resume.failed} · 미실행 ${view.resume.pending}건)`} desc={`지난 수집에서 끝내지 못한 검색부터 계속합니다 (완료 ${view.resume.done}건은 건너뜀, 성공한 결과는 이미 저장됨)`} onClick={() => startJob("resume", "/api/weekly/collect", { resume: "continue" }, "이어서 수집")} />}
                {view.resume && view.resume.failed > 0 && <MenuItem title={`실패 소스만 재실행 (${view.resume.failed}건)`} desc="타임아웃·429·연결 실패로 끝난 검색만 다시 시도합니다" onClick={() => startJob("failed", "/api/weekly/collect", { resume: "failed" }, "실패 소스 재실행")} />}
                <MenuItem title="이번 주 기사 수집" desc="이번 주 월요일부터 오늘까지" onClick={() => startJob("this", "/api/weekly/collect", { current: true }, "이번 주 기사 수집")} />
                {view.missingDays.length > 0 && <MenuItem title={`누락 날짜 추가 수집 (${view.missingDays.length}일)`} desc={view.missingDays.join(", ")} onClick={() => startJob("days", "/api/weekly/collect", { days: view.missingDays }, "누락 날짜 수집")} />}
              </div>
            )}
          </div>
          <button onClick={() => regenerate()} disabled={!!busy} className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-slate-300 bg-surface-2 px-3.5 text-sm text-slate-800 hover:border-sky-200 disabled:opacity-50">
            {busy === "curate" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wand2 className="h-4 w-4" />}AI 추천 다시 생성
          </button>
          {/* 보고서 출력: 세 기능을 독립 버튼으로 노출 (좁은 화면에서는 줄바꿈) */}
          <div className="flex flex-wrap gap-2" role="group" aria-label="보고서 출력">
            <button onClick={() => download("excel")} disabled={!!busy || !selected} className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-brand px-3.5 text-sm font-semibold text-brand-ink disabled:opacity-40">
              {busy === "excel" ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileSpreadsheet className="h-4 w-4" />}엑셀 다운로드
            </button>
            <button onClick={() => setLibrary(true)} disabled={!selected} className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-brand/60 bg-surface-2 px-3.5 text-sm font-semibold text-sky-700 hover:bg-sky-50 disabled:opacity-40">
              <ImageIcon className="h-4 w-4" />보고서 이미지 자료실
            </button>
            <button onClick={() => download("pptx")} disabled={!!busy || !selected} className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-brand px-3.5 text-sm font-semibold text-brand-ink disabled:opacity-40">
              {busy === "pptx" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Presentation className="h-4 w-4" />}PPT 내보내기
            </button>
          </div>
          <div className="relative">
            <button onClick={() => setMenu(menu === "more" ? null : "more")} aria-label="더보기" className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-slate-300 bg-surface-2 text-slate-600 hover:border-sky-200"><MoreHorizontal className="h-4 w-4" /></button>
            {menu === "more" && (
              <div className="absolute right-0 z-40 mt-1 w-80 rounded-xl border border-line bg-navy-900 p-1.5 shadow-2xl">
                <MenuItem icon={<Files className="h-4 w-4" />} title="Excel·PPT 두 파일 모두 다운로드" desc="같은 선정 기사·순서·편집 문구로 Excel과 PPT를 함께 생성" onClick={() => { setMenu(null); download("both"); }} />
                <MenuItem icon={<FileSpreadsheet className="h-4 w-4" />} title="분석용 Excel (3시트)" desc="주간 업계동향 · 후보 탈락 · 잠재 수주기회 시트 (기존 형식)" onClick={() => { setMenu(null); download("analysis"); }} />
                <MenuItem title="PPT 미리보기·이미지 확인" desc="표지·목록·본문을 확인하고 이미지·Vol.·날짜를 조정" onClick={() => { setMenu(null); setTab("export"); }} />
                <MenuItem icon={<RefreshCw className="h-4 w-4" />} title="분류 다시 적용 (무료)" desc="새 분류체계·판단 규칙을 저장된 기사에 적용합니다. 원문 링크·발행일·선정 상태는 그대로 유지되며 AI를 호출하지 않습니다." onClick={() => regenerate()} />
                <MenuItem icon={<Sparkles className="h-4 w-4" />} title="추천 후보 Gemini 검증 (자동 선정)" desc="보고서 선정 기사 + 우선순위 상위 후보를 원문 기준으로 분석합니다. 완료된 기사는 다시 호출하지 않습니다." onClick={() => analyze({ scope: "auto" }, "추천 후보 원문 검증")} />
                <MenuItem icon={<Sparkles className="h-4 w-4" />} title="Gemini 원문 검증 분석 (관련도 순)" desc="선정 기사·관련도 상위 후보의 원문을 읽고 사실·근거·4줄 요약을 만듭니다. 이미 분석된 기사는 재사용해 무료 사용량을 아낍니다." onClick={() => startJob("analyze", "/api/weekly/analyze", {}, "Gemini 원문 검증 분석")} />
                <MenuItem icon={<Sparkles className="h-4 w-4" />} title="보고서 선정 기사 전체 분석" desc="보고서에 선정한 기사 중 아직 검증되지 않은 기사만 분석합니다 (완료된 기사는 재호출 안 함)." onClick={() => analyze({ scope: "selected" }, "보고서 선정 기사 원문 검증")} />
                <MenuItem icon={<RefreshCw className="h-4 w-4" />} title="실패·원문 부족 기사만 재분석" desc="AI 분석 실패 또는 원문 부족으로 끝난 기사만 다시 분석합니다." onClick={() => startJob("analyze", "/api/weekly/analyze", { retryFailed: true }, "실패 기사 재분석")} />
              </div>
            )}
          </div>
        </div>
        )}
      </header>

      {msg && <div role="status" className={cn("rounded-lg px-4 py-2.5 text-sm", msg.error ? "bg-red-50 text-red-700" : "bg-sky-50 text-sky-800")}>{msg.text}</div>}
      {!view.ai && !readOnly && <p className="text-[13px] text-amber-700">Gemini 미연결 — 보고서용 4줄 요약을 만들지 않습니다 (키워드 기반 문장은 보고서에 쓰지 않음). .env.local에 GEMINI_API_KEY를 설정한 뒤 ‘Gemini 원문 검증 분석’을 실행하세요.</p>}

      {/* KPIs */}
      <section className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5" aria-label="요약 지표">
        {kpis.map((k) => (
          <button key={k.label} type="button" onClick={() => setTab(k.tab, k.tab === "all" ? k.filter ?? "all" : undefined)} aria-pressed={kpiActive(k)}
            className={cn("rounded-2xl border bg-surface/90 px-4 py-3.5 text-left transition-colors hover:border-sky-200", kpiActive(k) ? "border-brand shadow-[0_0_0_1px_rgba(46,242,196,0.35)]" : "border-line")}>
            <div className="text-[13px] text-slate-500">{k.label}</div>
            <div className={cn("mt-1 text-[28px] font-bold leading-none tabular", k.warn ? "text-amber-700" : k.accent ? "text-sky-700" : "text-slate-950")}>{k.value}</div>
            <div className="mt-1.5 text-xs text-slate-500">{k.sub}</div>
          </button>
        ))}
      </section>

      {library && !readOnly && <LibraryModal pq={pq} onClose={() => setLibrary(false)} />}
      <SummaryPanel view={view} pq={pq} />

      {/* tabs */}
      <nav className="flex gap-1 overflow-x-auto border-b border-line" role="tablist" aria-label="주간 업계동향 단계">
        {tabs.map((t) => (
          <button key={t.key} role="tab" aria-selected={tab === t.key} onClick={() => setTab(t.key)} className={cn("-mb-px shrink-0 border-b-2 px-4 py-3 text-[15px] transition-colors", tab === t.key ? "border-brand font-semibold text-slate-950" : "border-transparent text-slate-500 hover:text-slate-800")}>
            {t.label}{t.n != null && <span className={cn("ml-1.5 text-sm tabular", tab === t.key ? "text-sky-700" : "text-slate-400")}>{t.n}</span>}
          </button>
        ))}
      </nav>

      {/* visited tabs stay mounted (hidden) so switching back is instant and keeps filters / pages / loaded data */}
      {visited.has("rec") && <div hidden={tab !== "rec"}><RecommendTab rows={byId} curation={view.curation} target={view.target} busy={!!busy} onSet={setStatus} onSelectAll={selectAll} onRegenerate={(inc, t) => regenerate(inc, t)} onRefresh={refresh} /></div>}
      {visited.has("all") && <div hidden={tab !== "all"}><AllTab key={allFilter.n} initialFilter={allFilter.key} rows={rows} extraRows={extraRows} dupRows={dupRows} curation={view.curation} onSet={setStatus} onRefresh={refresh} onAnalyze={(ids) => analyze({ ids }, `선택 기사 ${ids.length}건 원문 검증`)} /></div>}
      {visited.has("rejects") && <div hidden={tab !== "rejects"}><RejectsTab rows={byId} curation={view.curation} onSet={setStatus} onRefresh={refresh} pq={pq} rev={`${view.metrics.candidates}:${view.metrics.pending}:${view.metrics.verify.failed}:${view.metrics.summaries.withSummary}`} onVerify={() => analyze({ scope: "verify", limit: 300 }, "검증 대기 원문 검증")} busy={!!busy} onAnalyzeMore={() => analyze({ scope: "auto", limit: 200 }, "후보 원문 검증·4줄 요약")} /></div>}
      {visited.has("edit") && !readOnly && <div hidden={tab !== "edit"}><EditorTab rows={rows} target={view.target} pq={pq} onSet={setStatus} onRefresh={refresh} onAnalyzeSelected={() => analyze({ scope: "selected" }, "보고서 선정 기사 원문 검증")} /></div>}
      {visited.has("export") && !readOnly && <div hidden={tab !== "export"}><ExportTab pq={pq} selected={selected} rev={revOf(rows)} onDownload={download} busy={busy} /></div>}
    </div>
    </ReadOnlyContext.Provider>
  );
}

/** POST → file download (Excel / PowerPoint). */
export async function downloadReport(kind: "excel" | "pptx" | "analysis", pq: Record<string, string>) {
  const url = kind === "pptx" ? "/api/weekly/pptx" : "/api/weekly/excel";
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(kind === "analysis" ? { ...pq, format: "analysis" } : pq) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? "다운로드 실패");
  const blob = await r.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = decodeURIComponent((r.headers.get("Content-Disposition") ?? "").split("''")[1] ?? (kind === "pptx" ? "주간업계동향.pptx" : "주간업계동향.xlsx"));
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function MenuItem({ title, desc, onClick, icon }: { title: string; desc: string; onClick: () => void; icon?: React.ReactNode }) {
  return (
    <button onClick={onClick} className="flex w-full items-start gap-2.5 rounded-lg p-2.5 text-left hover:bg-sky-50">
      {icon && <span className="mt-0.5 text-slate-500">{icon}</span>}
      <span>
        <span className="block text-sm font-medium text-slate-900">{title}</span>
        <span className="block text-[13px] leading-snug text-slate-500">{desc}</span>
      </span>
    </button>
  );
}
