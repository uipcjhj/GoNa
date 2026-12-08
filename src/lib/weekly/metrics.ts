// 주간 운영 지표: 한 주의 같은 기간·같은 중복 제거 기준으로 집계해 모든 숫자가 서로 맞물린다.
//   수집(기간 내 비중복) = 사전 필터 제외 + 분류 대상
//   분류 대상 = AI 추천 + 유효 후보 + 검증 대기 + 실제 제외 + 기타(사용자 제외·분류 불가)
//   원문 검증 모집단 = AI 추천 + 유효 후보 + 검증 대기 → 검증 완료 + 대기(미시도) + 실패(시도했으나 확인 못함)
import type { Curation } from "@/lib/types";
import type { WeeklyRow } from "./view";
import { candidateKind, CANDIDATE_KIND_LABEL, type CandidateKind } from "./curate";

export interface WeeklyMetrics {
  collected: number; prefiltered: number; rescued: number; classified: number; duplicatesSeparate: number;
  recommended: number; candidates: number; pending: number; excluded: number; other: number;
  excludedByKind: Record<string, number>;
  verify: { population: number; done: number; waiting: number; failed: number; failedByCause: Record<string, number> };
  invest: { total: number; done: number; waiting: number; failed: number };
  kinds: Record<string, { done: number; pending: number }>;
  summaries: { population: number; withSummary: number; done: number; partial: number; review: number; unavailable: number; failed: number; none: number };
  identityOk: boolean;
}

export function weeklyMetrics(rows: WeeklyRow[], extraRows: WeeklyRow[], dupRows: WeeklyRow[], c: Curation): WeeklyMetrics {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const pickIds = c.picks.map((p) => p.articleId);
  const candIds = c.rejects.map((x) => x.articleId);
  const pendIds = (c.pending ?? []).map((x) => x.articleId);
  const exclIds = (c.excluded ?? []).map((x) => x.articleId);
  const used = new Set([...pickIds, ...candIds, ...pendIds, ...exclIds]);
  const get = (ids: string[]) => ids.map((id) => byId.get(id)).filter((r): r is WeeklyRow => Boolean(r));
  const picks = get(pickIds), cands = get(candIds), pend = get(pendIds);
  const attempted = (r: WeeklyRow) => Boolean(r.verify && r.verify.status !== "ok");
  const failedPend = pend.filter(attempted);
  const waitingPend = pend.filter((r) => !attempted(r));
  const population = [...picks, ...cands, ...pend];
  const inv = (r: WeeklyRow) => candidateKind(r) === "invest";
  const failedByCause: Record<string, number> = {};
  for (const r of failedPend) failedByCause[r.verify!.cause] = (failedByCause[r.verify!.cause] ?? 0) + 1;
  const kinds: WeeklyMetrics["kinds"] = {};
  for (const k of Object.keys(CANDIDATE_KIND_LABEL) as CandidateKind[]) kinds[CANDIDATE_KIND_LABEL[k]] = { done: [...picks, ...cands].filter((r) => candidateKind(r) === k).length, pending: pend.filter((r) => candidateKind(r) === k).length };
  const excludedByKind: Record<string, number> = {};
  for (const x of c.excluded ?? []) excludedByKind[x.kind] = (excludedByKind[x.kind] ?? 0) + 1;
  const sum = (s: WeeklyRow["summaryState"]) => population.filter((r) => r.summaryState === s).length;
  const withSummary = sum("done") + sum("partial") + sum("review");
  const classified = rows.length;
  const other = rows.filter((r) => !used.has(r.id)).length;
  const m: WeeklyMetrics = {
    collected: rows.length + extraRows.length, prefiltered: extraRows.length, rescued: rows.filter((r) => r.rescued).length, classified, duplicatesSeparate: dupRows.length,
    recommended: picks.length, candidates: cands.length, pending: pend.length, excluded: exclIds.length, other, excludedByKind,
    verify: { population: population.length, done: picks.length + cands.length, waiting: waitingPend.length, failed: failedPend.length, failedByCause },
    invest: { total: population.filter(inv).length, done: [...picks, ...cands].filter(inv).length, waiting: waitingPend.filter(inv).length, failed: failedPend.filter(inv).length },
    kinds,
    summaries: { population: population.length, withSummary, done: sum("done"), partial: sum("partial"), review: sum("review"), unavailable: sum("unavailable"), failed: sum("failed"), none: sum("none") + sum("outdated") },
    identityOk: false,
  };
  m.identityOk = m.classified === m.recommended + m.candidates + m.pending + m.excluded + m.other && m.verify.population === m.verify.done + m.verify.waiting + m.verify.failed && m.summaries.population === m.summaries.withSummary + m.summaries.unavailable + m.summaries.failed + m.summaries.none;
  return m;
}
