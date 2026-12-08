// 운영 지표(수집·원문 검증·유효 후보·투자·증설·Gemini 요약·AI 추천·Excel 출력 가능 수) — 화면과 같은 기간·중복 제거 기준.
import { NextResponse } from "next/server";
import { periodFromRequest } from "@/lib/weekly/api";
import { loadWeekly, qaFor } from "@/lib/weekly/view";
import { buildExport } from "@/lib/weekly/export";
import { runQa } from "@/lib/weekly/qa";
import { requireAdmin } from "@/lib/session";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request) {
  const deny = await requireAdmin();
  if (deny) return deny;
  const { period } = await periodFromRequest(req);
  const view = await loadWeekly(period);
  const qa = await qaFor(period, view);
  const out = buildExport(view.rows, view.curation, qa.mainIds);
  // 추천을 모두 선정한다고 가정했을 때 출력 가능한 메인 수 (사용자가 아직 선정하지 않은 상태에서도 참고)
  const picked = new Set(view.curation.picks.map((p) => p.articleId));
  const auto = runQa(view.rows.map((r) => (picked.has(r.id) ? { ...r, reportStatus: "selected" as const, recommended: true } : r)), view.curation, [], view.target);
  return NextResponse.json({
    period: { startDate: period.startDate, endDate: period.endDate },
    metrics: view.metrics,
    excel: { mainSelected: view.rows.filter((r) => r.reportStatus === "selected").length, mainExportable: out.report.length, candidateExportable: out.rejects.length, ifPicksSelected: auto.mainIds.length, qaPassed: qa.passed, qaWarnings: qa.warnings },
    recommendTarget: view.target,
  });
}
