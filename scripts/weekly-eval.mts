// 예시 보고서 대비 재현 평가 + 주간 품질 지표.
//   npm run weekly:eval -- --start 2026-11-30 --end 2026-12-06 [--ref ./12월_1주차_업계동향리스트.xlsx]
// 격리된 테스트 DB(LOCAL_DB_DIR)에서 실행하세요. 예시 기사를 DB·검색 결과에 넣지 않으며, 수집된 DB와 비교만 합니다.
import fs from "node:fs";
import { listArticles, listJobs } from "@/lib/db/repo";
import { buildDiagnostics, qualityMetrics } from "@/lib/news/diagnostics";
import { isVerifiedBasis } from "@/lib/news/dates";
import { loadWeekly } from "@/lib/weekly/view";
import { runQa } from "@/lib/weekly/qa";
import { CANDIDATE_KIND_LABEL, candidateKind } from "@/lib/weekly/curate";
import { resolvePeriod } from "@/lib/weekly/period";
import { matchReference, readReference, summarizeMatches } from "@/lib/weekly/evaluate";

const arg = (k: string) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : undefined; };
const p = resolvePeriod({ p: "custom", start: arg("--start"), end: arg("--end") });
const arts = await listArticles({ sinceDays: Math.ceil((Date.now() - new Date(p.start).getTime()) / 86400_000) + 14 });
const d = buildDiagnostics(await listJobs(100), arts, p);
const q = qualityMetrics(arts, p);
const view = await loadWeekly(p);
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
// 선정 기준: 12건은 AI 기본 추천일 뿐 — 유효 후보 전체·검증 대기·실제 제외를 모두 집계한다
const cur = view.curation;
const all = [...view.rows, ...view.extraRows];
const byId = new Map(all.map((r) => [r.id, r]));
const kinds = (ids: string[]) => { const m: Record<string, number> = {}; for (const id of ids) { const r = byId.get(id); if (r) { const k = candidateKind(r); m[CANDIDATE_KIND_LABEL[k]] = (m[CANDIDATE_KIND_LABEL[k]] ?? 0) + 1; } } return m; };
const picked = new Set(cur.picks.map((x) => x.articleId));
const asSelected = view.rows.map((r) => (picked.has(r.id) ? { ...r, reportStatus: "selected" as const, recommended: true } : r));
const qaAuto = runQa([...asSelected, ...view.extraRows], cur, [], view.target);
const exKinds: Record<string, number> = {}; for (const x of cur.excluded ?? []) exKinds[x.kind] = (exKinds[x.kind] ?? 0) + 1;
const mt = view.metrics;
console.log("\n[운영 지표 — 화면(주간 운영 지표 패널)과 같은 집계]");
console.log(` 수집 ${mt.collected} = 사전 필터 제외 ${mt.prefiltered} + 분류 대상 ${mt.classified} (구제 ${mt.rescued}) · 중복 ${mt.duplicatesSeparate}(별도)`);
console.log(` 분류 대상 ${mt.classified} = 추천 ${mt.recommended} + 유효 후보 ${mt.candidates} + 검증 대기 ${mt.pending} + 실제 제외 ${mt.excluded} + 기타 ${mt.other}  ${mt.identityOk ? "✔ 일치" : "✘ 불일치"}`);
console.log(` 원문 검증(모집단 ${mt.verify.population}): 완료 ${mt.verify.done} · 대기 ${mt.verify.waiting} · 실패 ${mt.verify.failed} ${JSON.stringify(mt.verify.failedByCause)}`);
console.log(` 투자·증설 ${mt.invest.total}: 완료 ${mt.invest.done} · 대기 ${mt.invest.waiting} · 실패 ${mt.invest.failed}`);
console.log(` 4줄 요약 ${mt.summaries.withSummary}/${mt.summaries.population} (미완료 ${mt.summaries.none}, 불가 ${mt.summaries.unavailable}, 실패 ${mt.summaries.failed})`);
console.log("\n[선정 구조 — 개수 상한 없음]");
console.log(` 전체 수집(비중복·기간 내) ${unique.length}건 = 목록 분류 ${view.rows.length} + 사전 필터 제외 ${view.extraRows.length} (+ 중복 ${view.dupRows.length}건 별도)`);
console.log(` AI 핵심 추천(기본 ${view.target}) ${cur.picks.length}건 · 유효 후보(후보 탈락 리스트) ${cur.rejects.length}건 · 검증 대기 ${cur.pending?.length ?? 0}건 · 실제 제외(분류 대상 중) ${cur.excluded?.length ?? 0}건 ${JSON.stringify(exKinds)}`);
console.log(` 유효 후보 구성: ${JSON.stringify(kinds(cur.rejects.map((x) => x.articleId)))}`);
console.log(` 검증 대기 구성: ${JSON.stringify(kinds((cur.pending ?? []).map((x) => x.articleId)))} (원문 게재일 확인 시 유효 후보로 이동)`);
console.log(` 추천 12건 구성: ${JSON.stringify(kinds(cur.picks.map((x) => x.articleId)))}`);
console.log(` 추천을 모두 선정한다면: 메인 ${qaAuto.mainIds.length}건 출력 가능, 제외 ${qaAuto.excluded.length}, 검토 필요 ${qaAuto.flagged.length}, 부족 ${qaAuto.shortfall}`);
console.log(" 검사:", qaAuto.checks.map((c) => `${c.label} ${c.count}`).join(" · "));
const ref = arg("--ref");
if (!ref) { console.log("\n예시 파일(--ref)이 없어 예시 기사 발견률은 계산하지 않았습니다."); process.exit(0); }
const refs = await readReference(fs.readFileSync(ref));
const m = matchReference(refs, { articles: arts, mainIds: new Set(qaAuto.mainIds), candidateIds: new Set([...view.curation.picks.map((x) => x.articleId), ...(view.curation.ranked ?? []), ...view.curation.rejects.map((x) => x.articleId)]), period: p, verified: (a) => Boolean(a.publishedAt) && isVerifiedBasis(a.publishedAtBasis) });
const s = summarizeMatches(m);
console.log(`\n[예시 메인 ${s.total}건] 수집 발견률 ${s.discoveryRate}% · 최종 메인 포함률 ${s.mainHitRate}%`, JSON.stringify(s.byOutcome));
for (const x of m.filter((x) => x.ref.section === "main")) console.log(` ${String(x.ref.order).padStart(2)}. ${x.outcome.padEnd(22)} ${x.ref.title.slice(0, 50)} → 원인 단계: ${x.stage}${x.note ? ` (${x.note})` : ""}`);
