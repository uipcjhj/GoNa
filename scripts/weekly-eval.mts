// 예시 보고서 대비 재현 평가 + 주간 품질 지표.
//   npm run weekly:eval -- --start 2026-11-30 --end 2026-12-06 [--ref ./12월_1주차_업계동향리스트.xlsx]
// 격리된 테스트 DB(LOCAL_DB_DIR)에서 실행하세요. 예시 기사를 DB·검색 결과에 넣지 않으며, 수집된 DB와 비교만 합니다.
import fs from "node:fs";
import { listArticles, listJobs } from "@/lib/db/repo";
import { buildDiagnostics, qualityMetrics } from "@/lib/news/diagnostics";
import { isVerifiedBasis } from "@/lib/news/dates";
import { loadWeekly, qaFor } from "@/lib/weekly/view";
import { resolvePeriod } from "@/lib/weekly/period";
import { matchReference, readReference, summarizeMatches } from "@/lib/weekly/evaluate";

const arg = (k: string) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : undefined; };
const p = resolvePeriod({ p: "custom", start: arg("--start"), end: arg("--end") });
const arts = await listArticles({ sinceDays: Math.ceil((Date.now() - new Date(p.start).getTime()) / 86400_000) + 14 });
const d = buildDiagnostics(await listJobs(100), arts, p);
const q = qualityMetrics(arts, p);
const view = await loadWeekly(p);
const qa = await qaFor(p, view);
const inP = (a: { publishedAt: string | null; discoveredAt: string }) => (a.publishedAt ?? a.discoveredAt) >= p.start && (a.publishedAt ?? a.discoveredAt) < p.end;
const unique = arts.filter((a) => !a.isDemo && inP(a) && a.status !== "duplicate");
const verified = unique.filter((a) => a.publishedAt && isVerifiedBasis(a.publishedAtBasis));
console.log(`\n기간 ${p.startDate} ~ ${p.endDate}`);
console.log("\n[소스별 성공률] 소스 / 요청 / 성공 / 실패·건너뜀 / 결과 / 기간내 / 날짜검증");
for (const s of d.sources) console.log(` ${s.source.slice(0, 40).padEnd(41)} ${s.requests} / ${s.ok} / ${s.failed + s.skipped} / ${s.results ?? 0} / ${s.inPeriod ?? 0} / ${s.dateVerified ?? 0}`);
console.log("\n[건수 정의]");
console.log(` DB 저장 ${d.breakdown.db} → 기간 내 ${d.breakdown.inPeriod} (중복 ${d.breakdown.duplicate} 포함) → 비중복 ${unique.length} = 분석 ${unique.filter((a) => a.status === "analyzed").length} + 대기 ${unique.filter((a) => a.status === "queued").length} + 필터 제외 ${unique.filter((a) => a.status === "filtered").length}`);
console.log(` 게재일 검증률(비중복 기사 전체 기준) ${verified.length}/${unique.length} = ${unique.length ? Math.round((verified.length / unique.length) * 1000) / 10 : 0}%  (분석 완료 기사만: ${q.dateVerifiedRate}%)`);
console.log(` 국내/해외(분석 완료): ${JSON.stringify(q.countries.slice(0, 6))}`);
console.log("\n[추천·품질검사]", `추천 ${view.curation.picks.length}건, 검증 대기 후보(날짜 미확인) ${view.curation.dateCheck?.length ?? 0}건, 메인 출력 ${qa.mainIds.length}/${qa.target}, 제외 ${qa.excluded.length}, 검토 필요 ${qa.flagged.length}, 부족 ${qa.shortfall}`);
console.log(" 검사:", qa.checks.map((c) => `${c.label} ${c.count}`).join(" · "));
const ref = arg("--ref");
if (!ref) { console.log("\n예시 파일(--ref)이 없어 예시 기사 발견률은 계산하지 않았습니다."); process.exit(0); }
const refs = await readReference(fs.readFileSync(ref));
const m = matchReference(refs, { articles: arts, mainIds: new Set(qa.mainIds), candidateIds: new Set([...view.curation.picks.map((x) => x.articleId), ...(view.curation.ranked ?? []), ...view.curation.rejects.map((x) => x.articleId)]), period: p, verified: (a) => Boolean(a.publishedAt) && isVerifiedBasis(a.publishedAtBasis) });
const s = summarizeMatches(m);
console.log(`\n[예시 메인 ${s.total}건] 수집 발견률 ${s.discoveryRate}% · 최종 메인 포함률 ${s.mainHitRate}%`, JSON.stringify(s.byOutcome));
for (const x of m.filter((x) => x.ref.section === "main")) console.log(` ${String(x.ref.order).padStart(2)}. ${x.outcome.padEnd(22)} ${x.ref.title.slice(0, 50)} → 원인 단계: ${x.stage}${x.note ? ` (${x.note})` : ""}`);
