import { NextResponse, after } from "next/server";
import { driveJob, startJob } from "@/lib/pipeline/job";
import { periodFromRequest } from "@/lib/weekly/api";
import { requireAdmin } from "@/lib/session";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** 보고서 후보 기사 Gemini 원문 검증 분석 (이미 분석된 기사는 재사용; retryFailed=true면 실패·원문 부족 기사도 재분석). */
export async function POST(req: Request) {
  const deny = await requireAdmin();
  if (deny) return deny;
  const { period, body } = await periodFromRequest(req);
  const { job, created, resumed } = await startJob("manual", "weekly-analyze", { start: period.start, end: period.end, startDate: period.startDate, endDate: period.endDate }, {
    retryFailed: body.retryFailed === true,
    ids: Array.isArray(body.ids) ? (body.ids as unknown[]).filter((x): x is string => typeof x === "string").slice(0, 30) : undefined,
    scope: body.scope === "selected" ? "selected" : body.scope === "auto" ? "auto" : body.scope === "all" ? "all" : body.scope === "verify" ? "verify" : undefined,
    // 전체 기사 AI 요약: 한 번에 처리할 건수 (시험 요약 5건 / 배치 10~20건), 최대 300
    limit: (body.scope === "all" || body.scope === "auto" || body.scope === "verify") && Number(body.limit) > 0 ? Math.min(500, Math.floor(Number(body.limit))) : undefined,
  });
  const origin = new URL(req.url).origin;
  const range = { start: period.start, end: period.end, startDate: period.startDate, endDate: period.endDate };
  if (created || resumed) after(async () => {
    await driveJob(job.id, origin);
    // 원문 검증이 끝나면 검증된 후보의 Gemini 검증·4줄 요약을 이어서 (키가 없거나 한도에 닿으면 알아서 건너뜀·중단)
    if (body.scope === "verify" && body.chain !== false) {
      const next = await startJob("manual", "weekly-analyze", range, { scope: "auto" });
      if (next.created) await driveJob(next.job.id, origin);
    }
  });
  return NextResponse.json({ job, created, resumed, busy: !created && !resumed });
}
