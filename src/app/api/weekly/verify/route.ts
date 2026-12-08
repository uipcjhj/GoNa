// 원문 검증 진단·초기화. 진단은 저장하지 않는다(읽기 전용): 표본 기사로 URL 복원 → 접속 → 본문 → 게재일 단계별 결과와,
// '접속 환경 제한(DNS·차단)'과 '사이트 문제(삭제·유료)'를 구분한 결론을 돌려준다. 운영(Render)에서 같은 진단을 실행해 비교할 수 있다.
import { NextResponse } from "next/server";
import { periodFromRequest } from "@/lib/weekly/api";
import { loadWeekly } from "@/lib/weekly/view";
import { candidateKind } from "@/lib/weekly/curate";
import { getArticles, saveArticles } from "@/lib/db/repo";
import { readArticleSource, resetFetchPolicy } from "@/lib/report/source";
import { classifyFailure } from "@/lib/report/verify";
import { isVerifiedBasis } from "@/lib/news/dates";
import { requireAdmin } from "@/lib/session";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

const PROBES = ["https://news.google.com/", "https://www.reuters.com/", "https://dart.fss.or.kr/", "https://www.sec.gov/"];

async function probe(url: string) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(8000), headers: { "User-Agent": "GlobalOpportunityRadar/1.0 (diagnostic)" } });
    return { url, ok: true, status: res.status, ms: Date.now() - t0 };
  } catch (e) {
    const c = (e as { cause?: { code?: string } }).cause?.code ?? "";
    return { url, ok: false, status: null as number | null, ms: Date.now() - t0, error: c || (e instanceof Error ? e.name : "error") };
  }
}

export async function POST(req: Request) {
  const deny = await requireAdmin();
  if (deny) return deny;
  const { period, body } = await periodFromRequest(req);
  const action = typeof body.action === "string" ? body.action : "diagnose";

  if (action === "reset") {
    // 실패·날짜 불명 기사의 시도 횟수를 초기화해 다시 검증할 수 있게 한다 (기사·요약·선정·수정 데이터는 그대로)
    const view = await loadWeekly(period);
    const ids = (view.curation.pending ?? []).map((x) => x.articleId);
    const arts = (await getArticles(ids)).filter((a) => a.verify && a.verify.status !== "ok");
    for (const a of arts) a.verify = null;
    await saveArticles(arts);
    return NextResponse.json({ reset: arts.length });
  }

  const view = await loadWeekly(period);
  const rowOf = new Map(view.rows.map((r) => [r.id, r]));
  const sample = (view.curation.pending ?? []).map((x) => rowOf.get(x.articleId)).filter((r): r is NonNullable<typeof r> => Boolean(r))
    .sort((a, b) => Number(candidateKind(b) === "invest") - Number(candidateKind(a) === "invest")).slice(0, 10);
  const arts = await getArticles(sample.map((r) => r.id));
  resetFetchPolicy();
  const network = await Promise.all(PROBES.map(probe));
  const results = [] as { id: string; title: string; google: boolean; stage: string; ok: boolean; cause: string; reason: string; resolvedHost: string | null; httpStatus: number | null; chars: number; dateVerified: boolean }[];
  for (const a0 of arts) {
    const a = structuredClone(a0); // 읽기 전용: 저장하지 않는다
    const google = /news\.google\.com/.test(a.url);
    const r = await readArticleSource(a, { searchAlternatives: false }).catch(() => null);
    const dateVerified = Boolean(a.publishedAt) && isVerifiedBasis(a.publishedAtBasis);
    const f = r ? classifyFailure(r.trace.bodyStatus, r.trace.httpStatus, r.trace.note) : { reason: "확인 중 오류", cause: "environment" as const };
    const ok = r?.trace.bodyStatus === "ok";
    results.push({ id: a.id, title: a.title.slice(0, 70), google, stage: !r ? "오류" : google && !r.trace.resolvedUrl ? "URL 복원 실패" : !ok ? "원문 접속·본문 실패" : dateVerified ? "게재일 확인" : "게재일 메타데이터 없음", ok: ok && dateVerified, cause: ok ? (dateVerified ? "none" : "no_date") : f.cause, reason: ok ? (dateVerified ? "정상" : "원문은 열렸으나 게재일 메타데이터 없음") : f.reason, resolvedHost: r?.trace.resolvedUrl ? new URL(r.trace.resolvedUrl).host : null, httpStatus: r?.trace.httpStatus ?? null, chars: r?.trace.chars ?? 0, dateVerified });
  }
  const n = (c: string) => results.filter((x) => x.cause === c).length;
  const env = n("environment");
  const reachable = network.filter((x) => x.ok).length;
  const verdict = !results.length ? "검증 대기 기사가 없습니다."
    : results.every((x) => x.ok) ? "원문 검증이 정상 동작합니다 — '원문 검증 실행'으로 검증 대기를 해소하세요."
    : env >= Math.ceil(results.length * 0.6) && reachable < network.length ? `이 실행 환경에서 외부 사이트 접속이 제한되어 있습니다 (접속 시험 ${reachable}/${network.length} 성공, 접속 환경 문제 ${env}/${results.length}건) — 같은 진단을 운영(Render) 환경에서 실행하세요.`
    : n("google") >= Math.ceil(results.length * 0.5) ? "Google News 주소 복원 실패가 많습니다 — 잠시 후 재시도하거나 보조 근거 URL을 추가하세요."
    : `원문 접속 환경 문제 ${env}건 · Google 복원 ${n("google")}건 · 사이트 문제 ${n("site")}건 · 날짜 메타데이터 없음 ${n("no_date")}건 · robots ${n("robots")}건 · 정상 ${results.filter((x) => x.ok).length}건`;
  return NextResponse.json({ network, results, verdict, summary: { sampled: results.length, ok: results.filter((x) => x.ok).length, environment: env, google: n("google"), site: n("site"), noDate: n("no_date"), robots: n("robots") } });
}
