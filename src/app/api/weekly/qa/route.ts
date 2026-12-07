// 주간 보고서 품질검사: 검사 결과 조회 / 검사 결과를 보고서에 반영 / 실패 기사만 원문 재검증.
// 기사·요약·사용자 수정·승인 데이터는 삭제하지 않는다 (재검증은 원문 URL·게재일·본문 상태만 갱신).
import { NextResponse } from "next/server";
import { periodFromRequest } from "@/lib/weekly/api";
import { loadWeekly, qaFor } from "@/lib/weekly/view";
import { getReport, saveReport } from "@/lib/weekly/report";
import { buildReportDoc } from "@/lib/report/data";
import { buildTemplateWorkbook, checkWorkbookStructure } from "@/lib/report/xlsx-template";
import { getArticles, saveArticles } from "@/lib/db/repo";
import { readArticleSource, resetFetchPolicy } from "@/lib/report/source";
import { requireAdmin } from "@/lib/session";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function POST(req: Request) {
  const deny = await requireAdmin();
  if (deny) return deny;
  const { period, body } = await periodFromRequest(req);
  const action = typeof body.action === "string" ? body.action : "check";

  if (action === "recheck") {
    const view0 = await loadWeekly(period);
    const qa0 = await qaFor(period, view0);
    const ids = [...qa0.excluded, ...qa0.flagged].filter((x) => x.issues.some((i) => i.blocking)).map((x) => x.id).slice(0, 12);
    const arts = await getArticles(ids);
    resetFetchPolicy();
    const results: { id: string; status: string }[] = [];
    for (const a of arts) {
      const r = await readArticleSource(a, { searchAlternatives: true }).catch(() => null);
      results.push({ id: a.id, status: r?.trace.bodyStatus ?? "error" });
    }
    await saveArticles(arts);
    const view = await loadWeekly(period);
    return NextResponse.json({ rechecked: results, qa: await qaFor(period, view) });
  }

  const view = await loadWeekly(period);
  const qa = await qaFor(period, view);

  if (action === "apply") {
    // 사용자가 누른 경우에만: 검사 실패 자동 선정 기사는 '보류'로, 교체 기사는 같은 순서로 선정 (직접 선정·승인 기사는 건드리지 않음)
    const report = await getReport(period);
    const now = new Date().toISOString();
    for (const rep of qa.replacements) {
      const old = report.items[rep.removed];
      if (!old) continue;
      report.items[rep.removed] = { ...old, status: "hold", recommended: false, updatedAt: now };
      const cur = report.items[rep.added] ?? { status: "unreviewed", category: null, recommended: true, updatedAt: now };
      report.items[rep.added] = { ...cur, status: "selected", recommended: true, order: old.order, updatedAt: now };
    }
    for (const ex of qa.excluded) {
      const it = report.items[ex.id];
      if (it && it.status === "selected" && !qa.replacements.some((r) => r.removed === ex.id)) report.items[ex.id] = { ...it, status: "hold", recommended: false, updatedAt: now };
    }
    await saveReport(report);
    return NextResponse.json({ applied: qa.replacements.length + qa.excluded.length, qa: await qaFor(period, await loadWeekly(period)) });
  }

  const doc = await buildReportDoc(period, view, await getReport(period));
  const structure = doc.items.length ? await checkWorkbookStructure(await buildTemplateWorkbook(doc)).catch((e) => [String(e)]) : [];
  return NextResponse.json({ qa, structureErrors: structure, mainCount: doc.items.length, rejectCount: doc.rejects.length });
}
