"use client";
// 주간 품질검사 패널: 메인 기사 기간·원문·중복·누락 검사 결과, 제외·교체·검토 필요 기사, 실패 기사 재검증.
import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, Loader2, RefreshCw, ShieldAlert } from "lucide-react";
import type { QaResult } from "@/lib/weekly/qa";
import { cn } from "@/lib/utils";
import { postJson } from "./parts";

interface Resp { qa: QaResult; structureErrors?: string[]; mainCount?: number; rejectCount?: number }

export function QaPanel({ pq, rev, onChanged }: { pq: Record<string, string>; rev: string; onChanged?: () => void }) {
  const [d, setD] = useState<Resp | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const key = JSON.stringify(pq);

  const run = useCallback(async (action: "check" | "recheck" | "apply") => {
    setBusy(action); setMsg(null);
    try {
      const r = await postJson("/api/weekly/qa", { ...JSON.parse(key), action });
      setD((prev) => ({ ...(prev ?? {}), ...r, qa: r.qa }));
      if (action === "recheck") setMsg(`${r.rechecked?.length ?? 0}건의 원문·게재일을 다시 확인했습니다.`);
      if (action === "apply") { setMsg(`${r.applied}건을 보고서에 반영했습니다 (제외는 '보류', 교체 기사는 같은 순서로 선정).`); onChanged?.(); }
    } catch (e) { setMsg(e instanceof Error ? e.message : String(e)); } finally { setBusy(null); }
  }, [key, onChanged]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { const t = setTimeout(() => void run("check"), 0); return () => clearTimeout(t); }, [rev, key]);

  const qa = d?.qa;
  const problems = qa ? qa.excluded.length + qa.flagged.filter((f) => f.issues.some((i) => i.blocking)).length : 0;
  return (
    <section className="space-y-3 rounded-2xl border border-line bg-surface/90 px-4 py-3.5" aria-label="주간 품질검사">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[15px] font-semibold text-slate-950">
          {qa?.passed ? <CheckCircle2 className="h-5 w-5 text-brand" /> : <ShieldAlert className="h-5 w-5 text-amber-600" />}주간 품질검사
          <span className="text-[13px] font-normal text-slate-500">{qa ? `메인 ${qa.mainIds.length}/${qa.target}건 출력` : "검사 중…"}</span>
        </div>
        <div className="flex gap-2">
          <button onClick={() => run("check")} disabled={!!busy} className="inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-sm text-slate-700 hover:border-sky-200 disabled:opacity-50">{busy === "check" ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}다시 검사</button>
          <button onClick={() => run("recheck")} disabled={!!busy || !problems} className="rounded-lg border border-sky-200 px-3 py-1.5 text-sm text-sky-700 hover:bg-sky-50 disabled:opacity-40">{busy === "recheck" ? "재검증 중…" : "실패 기사만 원문 재검증"}</button>
          <button onClick={() => window.confirm("검사에서 제외된 자동 선정 기사를 '보류'로 바꾸고 교체 기사를 선정합니다. 직접 선정·승인한 기사는 바뀌지 않습니다. 진행할까요?") && run("apply")} disabled={!!busy || !qa?.excluded.length} className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-brand-ink disabled:opacity-40">검사 결과 반영</button>
        </div>
      </div>
      {qa && (
        <ul className="grid gap-1.5 text-[13px] sm:grid-cols-2 lg:grid-cols-3">
          {qa.checks.map((c) => <li key={c.key} className={cn("rounded-lg px-2.5 py-1.5", c.pass ? "bg-slate-50 text-slate-600" : "bg-amber-50 text-amber-800")}>{c.pass ? "✔" : "✘"} {c.label} <b className="tabular">{c.count}</b>건</li>)}
          <li className={cn("rounded-lg px-2.5 py-1.5", d?.structureErrors?.length ? "bg-red-50 text-red-700" : "bg-slate-50 text-slate-600")}>{d?.structureErrors?.length ? "✘" : "✔"} 엑셀 양식 구조 {d?.structureErrors?.length ?? 0}건 오류</li>
        </ul>
      )}
      {d?.structureErrors?.map((e) => <p key={e} className="text-[13px] text-red-700">양식 오류: {e}</p>)}
      {qa?.warnings.map((w) => <p key={w} className="text-[13px] text-amber-700">{w}</p>)}
      {qa && (qa.excluded.length > 0 || qa.flagged.length > 0) && (
        <div className="space-y-2 text-[13px]">
          {qa.replacements.map((r) => <p key={r.removed} className="text-slate-700">교체 예정: <s className="text-slate-400">{r.removedTitle.slice(0, 40)}</s> → <b>{r.addedTitle.slice(0, 40)}</b></p>)}
          <ul className="space-y-1">
            {qa.excluded.map((x) => <li key={x.id} className="rounded-lg bg-slate-50 px-2.5 py-1.5"><b>제외·검증 대기</b> {x.title.slice(0, 60)} — {x.issues.filter((i) => i.blocking).map((i) => i.message).join(" · ")}</li>)}
            {qa.flagged.map((x) => <li key={x.id} className="rounded-lg bg-amber-50 px-2.5 py-1.5 text-amber-900"><b>검토 필요{x.protectedItem ? " (직접 선정·승인 — 자동 교체 안 함)" : ""}</b> {x.title.slice(0, 60)} — {x.issues.map((i) => i.message).join(" · ")}</li>)}
          </ul>
        </div>
      )}
      {msg && <p role="status" className="text-[13px] text-sky-800">{msg}</p>}
    </section>
  );
}
