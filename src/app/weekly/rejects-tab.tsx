"use client";
// 유효 업계동향 후보(엑셀 '후보 탈락 리스트') · 검증 대기 · 실제 제외.
// 후보 탈락은 '가치 없는 기사'가 아니라 메인에는 오르지 않았지만 업계동향 참고 가치가 있는 기사다. 개수 상한 없음, 중요도순, 어떤 기사든 메인으로 승격 가능.
import { useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, ExternalLink, Search, Sparkles } from "lucide-react";
import type { WeeklyRow } from "@/lib/weekly/view";
import type { Curation, ReportStatus } from "@/lib/types";
import { CANDIDATE_KIND_LABEL, candidateKind, type CandidateKind } from "@/lib/weekly/curate";
import { cn } from "@/lib/utils";
import { ArticleCard } from "./rec-tab";
import { useReadOnly } from "./parts";
import { MetricsPanel } from "./metrics-panel";

const PAGE = 25;
type Section = "cand" | "pending" | "excluded";
const KIND_FILTERS: { key: "all" | CandidateKind; label: string }[] = [{ key: "all", label: "전체" }, ...(Object.keys(CANDIDATE_KIND_LABEL) as CandidateKind[]).map((k) => ({ key: k, label: CANDIDATE_KIND_LABEL[k] }))];
const EXCLUDE_LABEL: Record<NonNullable<Curation["excluded"]>[number]["kind"], string> = { period: "기간 외", duplicate: "동일 내용 중복", irrelevant: "관련성 낮음", ai_exclude: "AI 제외", previous_week: "지난주 중복", no_access: "접근 불가" };
const scopeOf = (r: WeeklyRow): "domestic" | "global" => (r.country === "South Korea" || r.detail?.group === "domestic" ? "domestic" : "global");

export function RejectsTab({ rows, curation, onSet, onRefresh, onAnalyzeMore, onVerify, pq, rev, busy }: {
  rows: Map<string, WeeklyRow>; curation: Curation; onSet: (ids: string[], s: ReportStatus) => void; onRefresh: () => void; onAnalyzeMore?: () => void; onVerify?: () => void; pq?: Record<string, string>; rev?: string; busy?: boolean;
}) {
  const readOnly = useReadOnly();
  const [section, setSection] = useState<Section>("cand");
  const [kind, setKind] = useState<"all" | CandidateKind>("all");
  const [scope, setScope] = useState<"all" | "domestic" | "global">("all");
  const [ex, setEx] = useState<string>("all");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(0);

  const cand = useMemo(() => curation.rejects.map((x) => ({ x, r: rows.get(x.articleId) })).filter((v): v is { x: Curation["rejects"][number]; r: WeeklyRow } => Boolean(v.r)), [curation, rows]);
  const pend = useMemo(() => (curation.pending ?? []).map((x) => ({ x, r: rows.get(x.articleId) })).filter((v): v is { x: NonNullable<Curation["pending"]>[number]; r: WeeklyRow } => Boolean(v.r)), [curation, rows]);
  const excl = useMemo(() => (curation.excluded ?? []).map((x) => ({ x, r: rows.get(x.articleId) })).filter((v): v is { x: NonNullable<Curation["excluded"]>[number]; r: WeeklyRow } => Boolean(v.r)), [curation, rows]);

  const match = (r: WeeklyRow, k?: CandidateKind) => {
    const text = `${r.title} ${r.titleKo ?? ""} ${r.sourceName} ${r.detail?.label ?? ""}`.toLowerCase();
    return (kind === "all" || (k ?? candidateKind(r)) === kind) && (scope === "all" || scopeOf(r) === scope) && (!q.trim() || text.includes(q.trim().toLowerCase()));
  };
  const list = section === "cand" ? cand.filter(({ x, r }) => match(r, x.kind)) : section === "pending" ? pend.filter(({ r }) => match(r)) : excl.filter(({ x, r }) => (ex === "all" || x.kind === ex) && match(r));
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  const cur = Math.min(page, pages - 1);
  const shown = list.slice(cur * PAGE, cur * PAGE + PAGE);
  const sections: { key: Section; label: string; n: number; hint: string }[] = [
    { key: "cand", label: "유효 후보", n: cand.length, hint: "메인에 선정되지 않은 검증 완료 적격 기사 전체 — 엑셀 '후보 탈락 리스트'에 모두 출력됩니다. 중요도순, 어떤 기사든 메인으로 올릴 수 있습니다." },
    { key: "pending", label: "검증 대기", n: pend.length, hint: "원문·게재일·링크가 아직 확인되지 않은 기사입니다. 관련성이 높을수록 위에 표시되며, 확인이 끝나면 유효 후보 또는 제외로 이동합니다. 미검증이라는 이유로 숨기지 않습니다." },
    { key: "excluded", label: "실제 제외", n: excl.length, hint: "기간 외·동일 내용 중복·업계 관련성 낮음·AI 제외 기사입니다. 삭제된 것이 아니며 사유와 함께 보관됩니다 — 필요하면 직접 메인에 올릴 수 있습니다." },
  ];
  const go = (n: number) => setPage(Math.max(0, Math.min(pages - 1, n)));
  const active = sections.find((s) => s.key === section)!;

  return (
    <div className="space-y-4">
      {pq && onVerify && <MetricsPanel pq={pq} rev={rev ?? ""} onVerify={onVerify} busy={!!busy} />}
      <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="후보 구분">
        {sections.map((s) => (
          <button key={s.key} role="tab" aria-selected={section === s.key} onClick={() => { setSection(s.key); setPage(0); }} className={cn("rounded-full px-4 py-1.5 text-sm", section === s.key ? "bg-brand font-semibold text-brand-ink" : "bg-slate-100 text-slate-600 hover:text-slate-900")}>{s.label} <span className="tabular opacity-70">{s.n}</span></button>
        ))}
        {!readOnly && onAnalyzeMore && <button onClick={onAnalyzeMore} disabled={busy} className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-sky-200 px-3 py-1.5 text-sm text-sky-700 hover:bg-sky-50 disabled:opacity-50"><Sparkles className="h-4 w-4" />후보 원문 검증·4줄 요약 이어서</button>}
      </div>
      <p className="text-sm text-slate-500">{active.hint}</p>

      <div className="flex flex-wrap items-center gap-2">
        {section !== "excluded" ? (
          <div className="flex flex-wrap gap-1.5">{KIND_FILTERS.map((f) => <button key={f.key} onClick={() => { setKind(f.key); setPage(0); }} className={cn("rounded-full px-3 py-1 text-[13px]", kind === f.key ? "bg-sky-100 font-semibold text-sky-800" : "bg-slate-100 text-slate-600 hover:text-slate-900")}>{f.label}</button>)}</div>
        ) : (
          <select value={ex} onChange={(e) => { setEx(e.target.value); setPage(0); }} className="h-8 rounded-lg border border-slate-300 bg-surface-2 px-2 text-[13px]"><option value="all">제외 사유 전체</option>{Object.entries(EXCLUDE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        )}
        <select value={scope} onChange={(e) => { setScope(e.target.value as typeof scope); setPage(0); }} className="h-8 rounded-lg border border-slate-300 bg-surface-2 px-2 text-[13px]"><option value="all">국내·글로벌</option><option value="domestic">국내</option><option value="global">글로벌</option></select>
        <div className="relative min-w-48 flex-1"><Search className="absolute left-3 top-2 h-4 w-4 text-slate-400" /><input value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} placeholder="제목·언론사 검색" className="h-8 w-full rounded-lg border border-slate-300 bg-surface-2 pl-9 pr-3 text-sm outline-none focus:border-sky-500" /></div>
        <span className="text-[13px] text-slate-500">{list.length}건</span>
      </div>

      <div className="space-y-3">
        {section === "cand" && (shown as typeof cand).map(({ x, r }) => <ArticleCard key={r.id} r={r} priority={x.score} rejectReason={x.reason} monitoring={x.monitoring} reasons={x.detail ? [x.detail] : undefined} onSet={(s) => onSet([r.id], s)} onRefresh={onRefresh} />)}
        {section === "pending" && (shown as typeof pend).map(({ x, r }) => <ArticleCard key={r.id} r={r} priority={x.score} reasonLabel="원문 대조" reasons={r.verify?.facts} rejectReason={r.verify ? `검증 ${r.verify.attempts}회 · ${r.verify.status === "ok" ? "확인" : r.verify.status === "partial" ? "날짜 불명" : "실패"}: ${r.verify.reason}` : `${x.reason} (미검증)`} onSet={(s) => onSet([r.id], s)} onRefresh={onRefresh} />)}
        {section === "excluded" && (shown as typeof excl).map(({ x, r }) => (
          <div key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-line bg-surface/70 px-4 py-2.5 text-sm">
            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-600">{EXCLUDE_LABEL[x.kind]}</span>
            <a href={r.url} target="_blank" rel="noopener noreferrer" className="min-w-0 flex-1 truncate font-medium text-slate-900 hover:text-sky-700">{r.edits?.titleKo || r.titleKo || r.title}</a>
            <span className="text-[13px] text-slate-500">{r.sourceName} · {r.kstDate ?? "날짜 미확인"}</span>
            <span className="w-full text-[13px] text-slate-500 sm:w-auto">{x.reason}</span>
            <a href={r.url} target="_blank" rel="noopener noreferrer" aria-label="원문 열기" className="text-slate-400 hover:text-sky-700"><ExternalLink className="h-4 w-4" /></a>
            {!readOnly && <button onClick={() => onSet([r.id], "selected")} className="rounded-lg border border-sky-200 px-2.5 py-1 text-[13px] text-sky-700 hover:bg-sky-50">메인에 올리기</button>}
          </div>
        ))}
        {!list.length && <p className="rounded-2xl border border-line bg-surface p-6 text-center text-sm text-slate-500">조건에 맞는 기사가 없습니다.</p>}
      </div>

      {list.length > PAGE && (
        <div className="flex items-center justify-between text-sm text-slate-500">
          <span>{list.length}건 중 {cur * PAGE + 1}–{Math.min(list.length, (cur + 1) * PAGE)}</span>
          <div className="flex items-center gap-1">
            <button onClick={() => go(cur - 1)} disabled={cur === 0} aria-label="이전 페이지" className="rounded-lg p-2 hover:bg-slate-100 disabled:opacity-30"><ChevronLeft className="h-4 w-4" /></button>
            <span className="tabular">{cur + 1} / {pages}</span>
            <button onClick={() => go(cur + 1)} disabled={cur >= pages - 1} aria-label="다음 페이지" className="rounded-lg p-2 hover:bg-slate-100 disabled:opacity-30"><ChevronRight className="h-4 w-4" /></button>
          </div>
        </div>
      )}
    </div>
  );
}
