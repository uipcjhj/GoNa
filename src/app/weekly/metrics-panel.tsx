"use client";
// 주간 운영 지표 + 원문 검증 진단 (Render 등 운영 환경에서 같은 화면으로 확인). 모든 숫자는 같은 기간·중복 제거 기준.
import { useCallback, useEffect, useState } from "react";
import { Loader2, RefreshCw, Stethoscope } from "lucide-react";
import type { WeeklyMetrics } from "@/lib/weekly/metrics";
import { cn } from "@/lib/utils";
import { postJson, useReadOnly } from "./parts";

interface Resp { period: { startDate: string; endDate: string }; metrics: WeeklyMetrics; excel: { mainSelected: number; mainExportable: number; candidateExportable: number; ifPicksSelected: number; qaPassed: boolean; qaWarnings: string[] }; recommendTarget: number }
interface Diag { network: { url: string; ok: boolean; status: number | null; ms: number; error?: string }[]; results: { id: string; title: string; stage: string; ok: boolean; cause: string; reason: string; resolvedHost: string | null; httpStatus: number | null }[]; verdict: string }
const CAUSE: Record<string, string> = { environment: "접속 환경", site: "사이트", google: "Google 복원", no_date: "날짜 없음", robots: "robots" };

export function MetricsPanel({ pq, rev, onVerify, busy }: { pq: Record<string, string>; rev: string; onVerify: () => void; busy: boolean }) {
  const readOnly = useReadOnly();
  const [d, setD] = useState<Resp | null>(null);
  const [diag, setDiag] = useState<Diag | null>(null);
  const [work, setWork] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const key = JSON.stringify(pq);
  const load = useCallback(() => { postJson("/api/weekly/metrics", JSON.parse(key)).then(setD).catch(() => setD(null)); }, [key]);
  useEffect(() => { if (readOnly) return; const t = setTimeout(load, 0); return () => clearTimeout(t); }, [load, rev, readOnly]);
  if (readOnly) return null;
  const m = d?.metrics;
  const run = async (what: "diagnose" | "reset") => {
    setWork(what); setNote(null);
    try {
      const r = await postJson("/api/weekly/verify", { ...JSON.parse(key), action: what });
      if (what === "diagnose") setDiag(r); else setNote(`실패·날짜 불명 기사 ${r.reset}건의 시도 기록을 초기화했습니다 — '원문 검증 실행'으로 다시 검증하세요.`);
    } catch (e) { setNote(e instanceof Error ? e.message : String(e)); } finally { setWork(null); }
  };
  const cell = (label: string, value: number | string, sub?: string, warn?: boolean) => (
    <div className="rounded-lg bg-slate-50 px-3 py-2"><div className="text-[12px] text-slate-500">{label}</div><div className={cn("text-lg font-bold tabular", warn ? "text-amber-700" : "text-slate-950")}>{value}</div>{sub && <div className="text-[11px] text-slate-500">{sub}</div>}</div>
  );
  return (
    <section className="space-y-3 rounded-2xl border border-line bg-surface/90 px-4 py-3.5" aria-label="주간 운영 지표">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-[15px] font-semibold text-slate-950">주간 운영 지표 <span className="ml-1 text-[13px] font-normal text-slate-500">{d?.period.startDate} ~ {d?.period.endDate} · 중복 제거 기준 동일</span></div>
        <div className="flex flex-wrap gap-2">
          <button onClick={load} className="inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-sm text-slate-700 hover:border-sky-200"><RefreshCw className="h-4 w-4" />새로고침</button>
          <button onClick={() => run("diagnose")} disabled={!!work} className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 px-3 py-1.5 text-sm text-sky-700 hover:bg-sky-50 disabled:opacity-50">{work === "diagnose" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Stethoscope className="h-4 w-4" />}원문 검증 진단</button>
          <button onClick={onVerify} disabled={busy} className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-brand-ink disabled:opacity-50">원문 검증 실행 (투자·증설 우선)</button>
          <button onClick={() => run("reset")} disabled={!!work} className="rounded-lg border border-line px-3 py-1.5 text-sm text-slate-700 hover:border-sky-200 disabled:opacity-50">실패 기사 재검증 초기화</button>
        </div>
      </div>
      {m ? (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-6">
            {cell("수집(기간 내 비중복)", m.collected, `사전 필터 제외 ${m.prefiltered} · 중복 ${m.duplicatesSeparate}(별도)`)}
            {cell("분류 대상", m.classified, `구제 ${m.rescued}건 포함`)}
            {cell("AI 추천", m.recommended, `기본 ${d!.recommendTarget}건`)}
            {cell("유효 후보", m.candidates, "검증 완료·메인 외")}
            {cell("검증 대기", m.pending, `실제 제외 ${m.excluded}건`, m.pending > 0)}
            {cell("Excel 출력 가능", `${d!.excel.mainExportable} / ${d!.excel.candidateExportable}`, `메인 / 후보 · 선정 ${d!.excel.mainSelected}건`)}
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-6">
            {cell("원문 검증 완료", m.verify.done, `모집단 ${m.verify.population}건`)}
            {cell("검증 대기(미시도)", m.verify.waiting, undefined, m.verify.waiting > 0)}
            {cell("검증 실패·날짜 불명", m.verify.failed, Object.entries(m.verify.failedByCause).map(([k, v]) => `${CAUSE[k] ?? k} ${v}`).join(" · ") || undefined, m.verify.failed > 0)}
            {cell("투자·증설", m.invest.total, `완료 ${m.invest.done} · 대기 ${m.invest.waiting} · 실패 ${m.invest.failed}`)}
            {cell("4줄 요약 완료", m.summaries.withSummary, `미완료 ${m.summaries.none} · 불가 ${m.summaries.unavailable} · 실패 ${m.summaries.failed}`)}
            {cell("제외 내역", m.excluded, Object.entries(m.excludedByKind).map(([k, v]) => `${k} ${v}`).join(" · "))}
          </div>
          <p className={cn("text-[12px]", m.identityOk ? "text-slate-500" : "text-red-700")}>{m.identityOk ? `✔ 집계 일치: 분류 ${m.classified} = 추천 ${m.recommended} + 후보 ${m.candidates} + 대기 ${m.pending} + 제외 ${m.excluded} + 기타 ${m.other} · 검증 모집단 ${m.verify.population} = 완료 ${m.verify.done} + 대기 ${m.verify.waiting} + 실패 ${m.verify.failed}` : "✘ 집계가 일치하지 않습니다 — 새로고침 후에도 같으면 알려 주세요."}</p>
        </>
      ) : <p className="text-sm text-slate-500">지표를 불러오는 중…</p>}
      {note && <p role="status" className="text-[13px] text-sky-800">{note}</p>}
      {diag && (
        <div className="space-y-2 rounded-lg border border-line p-3 text-[13px]">
          <p className="font-medium text-slate-900">{diag.verdict}</p>
          <p className="text-slate-500">접속 시험: {diag.network.map((n) => `${new URL(n.url).host} ${n.ok ? `HTTP ${n.status}` : `실패(${n.error})`}`).join(" · ")}</p>
          <ul className="space-y-1">{diag.results.map((r) => <li key={r.id} className={cn("rounded px-2 py-1", r.ok ? "bg-slate-50 text-slate-600" : "bg-amber-50 text-amber-900")}>{r.ok ? "✔" : "✘"} {r.title} — <b>{r.stage}</b>{r.resolvedHost ? ` (${r.resolvedHost}${r.httpStatus ? ` · HTTP ${r.httpStatus}` : ""})` : ""} · {r.reason}</li>)}</ul>
        </div>
      )}
    </section>
  );
}
