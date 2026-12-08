// Weekly report curation (separate from Industry Relevance Score / Opportunity Score, which are inputs only).
// Picks ~12 articles balancing priority tier, region, article type and duplicates, and records why;
// keeps 5–10 reference candidates with a rejection reason, and a "확인 필요" list (unverified date, out of period, unclear category).
import { projectSignal } from "@/lib/news/signal";
import type { Curation, CurationEntry } from "@/lib/types";
import type { WeeklyRow } from "./view";
import { sameCompetitorStory, storyMatcher } from "./story";

export interface CurateOptions {
  target: number; // final picks (default 12)
  rejectCount: number; // 5–10
  includeUnverified: boolean; // include articles whose publication date could not be confirmed
  previous: { id: string; title: string }[]; // articles selected in the previous 2 weeks
}

const AMOUNT_BIG = /(\d[\d,.]*\s?조|\d{4,}[\d,.]*\s?억|\d{3}[\d,.]*\s?억|\$\s?\d+(\.\d+)?\s?(billion|bn|b)\b|\d+(\.\d+)?\s?billion|€\s?\d+(\.\d+)?\s?(billion|bn))/i;
const FOLLOW_UP = /(입찰|발주|착공|공고|사업자 선정|tender|groundbreaking|breaks ground|RFP)/i;
const INVEST_SUBS = ["투자·확장", "제조물류 투자", "스마트창고 투자", "콜드체인 투자"];
const TECH_SUBS = ["피지컬 AI", "자율물류", "자동화 운영확대", "스마트팩토리", "제조자동화", "R&D·피지컬 AI"];

function amountText(r: WeeklyRow) {
  return `${r.title} ${r.titleKo ?? ""} ${r.summary4.join(" ")}`;
}

const POLICY_REL = /(물류|자동화|로봇|스마트|제조|공장|생산|투자|AI|인공지능|반도체|배터리|항만|공항|공급망|logistics|automation|robot|factory|plant|manufactur)/i;
export const MIN_PICK_SCORE = 60;
export const MIN_CANDIDATE_SCORE = 25; // 이 점수 미만은 '업계 관련성 낮음'으로 실제 제외(사유 기록, 삭제 아님)
export type ExcludeKind = "period" | "duplicate" | "irrelevant" | "ai_exclude" | "previous_week" | "no_access";
export type CandidateKind = "invest" | "competitor" | "tech" | "market" | "policy";
export const CANDIDATE_KIND_LABEL: Record<CandidateKind, string> = { invest: "투자·증설", competitor: "경쟁사", tech: "기술·로봇", market: "시장·고객사", policy: "정책" };
/** 후보 기사의 업계동향 성격 (필터용): 투자·증설 / 경쟁사 / 기술·로봇 / 시장·고객사 / 정책 */
export function candidateKind(r: WeeklyRow): CandidateKind {
  const sub = r.detail?.sub ?? "";
  if (r.detail?.group === "competitor") return "competitor";
  if (sub === "정책·지원" || r.categories.includes("policy")) return "policy";
  if (r.judgment?.isNewProject || /투자|증설|신설|확장|스마트창고|제조물류/.test(sub)) return "invest";
  if (r.categories.includes("tech") || /(로봇|자동화|기술|피지컬|스마트팩토리|자율|AI)/.test(sub)) return "tech";
  return "market";
}
const HARD_LOW = /(에너지|ESG|광고|전시회|행사|수상|실적 발표)/;
const PRIORITY_REGION = /폴란드|헝가리|체코|슬로바키아|루마니아|독일|네덜란드|스페인|이탈리아|영국|프랑스|베트남|인도네시아|태국|말레이시아|싱가포르|필리핀|아랍에미리트|UAE|호주/;

/** Priority tier (spec 1–6) + adjustments; returns score and human-readable reasons. */
export function curationPriority(r: WeeklyRow): { score: number; reasons: string[]; side: "global" | "domestic" } {
  const j = r.judgment;
  const d = r.detail;
  const reasons: string[] = [];
  let base = 35;
  if (d && j) {
    const sig = projectSignal(r.titleKo ?? r.title, r.summary4.join(" ") || r.excerpt);
    // 규칙 기반 high 는 이제 제목의 '신설·증설 프로젝트' 근거가 있을 때만 나온다. AI 검증 결과(r.ai)는 AI 판정을 따른다
    if (d.group !== "competitor" && j.winPotential === "high") { base = r.ai || sig.project ? 100 : 66; reasons.push(sig.project ? `신규 투자 프로젝트 · 제목 근거(${sig.flags.slice(0, 2).join("·")})` : "신규 투자 프로젝트 · 자동화 발주 여지"); }
    else if (d.group === "global" && INVEST_SUBS.includes(d.sub) && j.isNewProject) { base = AMOUNT_BIG.test(amountText(r)) ? 88 : 80; reasons.push(AMOUNT_BIG.test(amountText(r)) ? "대형 글로벌 시설 신설·증설" : "글로벌 시설 투자"); }
    else if (d.group === "domestic" && (INVEST_SUBS.includes(d.sub) || ["스마트팩토리", "제조자동화"].includes(d.sub)) && j.isNewProject) { base = AMOUNT_BIG.test(amountText(r)) ? 84 : 76; reasons.push("국내 물류·제조 자동화 투자"); }
    else if (d.group === "competitor") { base = j.competitorValue === "high" ? 74 : j.competitorValue === "medium" ? 60 : 46; reasons.push(`경쟁사 ${d.sub}`); }
    else if (TECH_SUBS.includes(d.sub)) { base = 62; reasons.push("핵심 기술 변화"); }
    else if (d.sub === "정책·지원") { base = POLICY_REL.test(r.titleKo ?? r.title) ? 56 : 38; reasons.push(base === 56 ? "정책·지원 동향" : "정책 (물류·제조 자동화 연관 낮음)"); }
    else if (j.winPotential === "medium") { base = 58; reasons.push("투자 신호 (단계·규모 확인 필요)"); }
    else { base = (r.relevance ?? 0) < 40 ? 24 : 30; reasons.push("산업 동향"); } // 일반 산업 동향만으로는 메인 최소 점수(60)에 닿지 않음
    if (j.completed && d.group !== "competitor") { base -= 30; reasons.push("이미 준공·가동 (감점)"); }
    if (j.supplierStatus === "decided" && d.group !== "competitor") { base -= 15; reasons.push("공급사 확정 (영업기회 감점)"); }
    if (j.lowValueType && !(d.group === "competitor" && j.lowValueType === "제품 출시 중심")) { base -= 25; reasons.push(`${j.lowValueType} (감점)`); }
    if (j.lowValueType && HARD_LOW.test(j.lowValueType)) base = Math.min(base, 30); // 에너지 설비·ESG 평가·광고·행사는 메인 후보가 될 수 없음
    if (j.basis === "title_only") base -= 4;
  }
  // 미국 편중 방지: 유럽(폴란드·헝가리 등), 동남아, UAE, 호주의 실제 투자 기사는 가산 (감점 항목이 붙은 기사는 제외)
  if (d?.group === "global" && PRIORITY_REGION.test(d.country ?? "") && base >= 56 && !j?.completed && !j?.lowValueType) { base += 4; reasons.push(`우선 검토 지역 (${d.country})`); }
  const rel = r.relevance ?? 0;
  const score = Math.round(base + rel * 0.25 + (r.oppScore && d?.group !== "competitor" ? r.oppScore * 0.05 : 0));
  if (rel) reasons.push(`관련도 ${rel}`);
  return { score, reasons, side: d?.group === "global" ? "global" : "domestic" };
}

function rejectReason(r: WeeklyRow, why: "duplicate" | "balance" | "rank"): string {
  const j = r.judgment;
  if (why === "duplicate") return "기존 기사와 중복";
  if (j?.completed) return "이미 준공·가동";
  if (j?.supplierStatus === "decided" && r.detail?.group !== "competitor") return "자동화 공급사 확정";
  if (j?.lowValueType === "제품 출시 중심") return "제품 공개 중심";
  if (j?.lowValueType && j.lowValueType !== "시장 전망·통계") return j.lowValueType;
  if (j?.lowValueType === "시장 전망·통계" || r.detail?.sub === "Industry") return "시장동향 중심";
  if (j?.lowValueType) return j.lowValueType;
  if (j?.directRelevance === "low") return "직접적인 물류자동화 연관성 낮음";
  if (j?.winPotential === "low" && r.detail?.group !== "competitor") return "수주 가능성 낮음";
  if (why === "balance") return "지역·유형 균형으로 후순위";
  return "우선순위 차순위";
}

/** v4: candidates are ranked even before Gemini verification (flagged 검증 전); verified ones rank first. Export / approval still warn. */
export const CURATION_VERSION = "c7";

export function curate(rows: WeeklyRow[], o: CurateOptions): Curation {
  const same = storyMatcher([...rows.map((r) => r.titleKo ?? r.title), ...o.previous.map((p) => p.title)]);
  const titleOf = (r: WeeklyRow) => r.titleKo ?? r.title;
  // 검증 대기(원문·날짜 미확인, 관련성은 있음)와 실제 제외(기간 외·중복·무관·AI 제외) — 숨기지 않고 사유와 함께 모두 기록한다 (수량 상한 없음)
  const pending: NonNullable<Curation["pending"]> = [];
  const excluded: NonNullable<Curation["excluded"]> = [];
  const exclude = (r: WeeklyRow, kind: ExcludeKind, reason: string, score?: number) => excluded.push({ articleId: r.id, kind, reason, ...(score != null ? { score } : {}) });
  const dateCheck: { id: string; score: number }[] = [];
  let excludedPrevious = 0;
  let pendingAI = 0;

  const pool = rows.filter((r) => !r.isDemo && r.detail && r.reportStatus !== "excluded"); // 분석 대기 기사도 규칙 분류가 있으면 후보 (검증 전 표시)
  const eligible: (WeeklyRow & { _p: ReturnType<typeof curationPriority> })[] = [];
  for (const r of pool) {
    const p = curationPriority(r);
    if (r.detail!.group === "review") {
      if ((r.relevance ?? 0) >= 40) pending.push({ articleId: r.id, reason: "구분 확인 필요 (카테고리 자동 판단 불가)", score: p.score });
      else exclude(r, "irrelevant", `업계 관련성 낮음 (관련도 ${r.relevance ?? 0}, 구분 불가)`, p.score);
      continue;
    }
    if (r.publishedAt && !r.inPeriod) { exclude(r, "period", "조사 기간 밖에 발행된 기사", p.score); continue; }
    if (r.dateStatus !== "verified" && !o.includeUnverified) {
      // 원문 게재일 미확인: 관련성이 있으면 숨기지 않고 '검증 대기'로 보여 준다 (검증 후 유효 후보 또는 제외로 이동)
      if (p.score >= MIN_CANDIDATE_SCORE) {
        pending.push({ articleId: r.id, reason: r.viaGoogleNews ? "발행일 미확인 (Google News 검색일만 있음 — 원문 확인 필요)" : "발행일 미확인 — 원문 확인 필요", score: p.score });
        if (p.score >= 50 && (r.inPeriod || !r.publishedAt)) dateCheck.push({ id: r.id, score: p.score });
      } else exclude(r, "irrelevant", `업계 관련성 낮음 (점수 ${p.score}, 게재일 미확인)`, p.score);
      continue;
    }
    // not yet verified by Gemini: still a candidate (ranked lower, flagged) — the list is never left empty just because analysis has not run
    if (!r.gate.aiDone) {
      pendingAI++;
      p.score -= r.aiStatus === "failed" || r.aiStatus === "insufficient_source" ? 12 : r.aiStatus === "needs_review" ? 4 : 6;
      p.reasons.push(r.aiStatus === "failed" ? "AI 분석 실패 — 재분석 필요" : r.aiStatus === "insufficient_source" ? "원문 부족 — 원문 복원·본문 입력 필요" : r.aiStatus === "needs_review" ? "사용자 검토 필요" : "Gemini 원문 검증 전 (키워드 예비 분류)");
    } else p.score += 6; // verified: facts, 4-line summary and category come from the article body
    if (r.ai?.reportType === "exclude") {
      exclude(r, "ai_exclude", `보고 제외 (AI 판단): ${r.ai.excludeReason || "광고·홍보·관련성 낮음"}`, p.score);
      continue;
    }
    // previously reported story: only a real follow-up (tender / groundbreaking) may be selected again
    const prev = o.previous.find((x) => x.id === r.id || same(titleOf(r), x.title));
    if (prev) {
      const followUp = FOLLOW_UP.test(titleOf(r)) && !FOLLOW_UP.test(prev.title);
      if (!followUp) { excludedPrevious++; exclude(r, "previous_week", `지난 보고서와 같은 기사·프로젝트 (${prev.title.slice(0, 30)})`, p.score); continue; }
      p.reasons.unshift("지난 보고 프로젝트의 실질적 후속 업데이트 (입찰·착공 등)");
    }
    eligible.push({ ...r, _p: p });
  }
  eligible.sort((a, b) => b._p.score - a._p.score || (b.relevance ?? 0) - (a.relevance ?? 0));

  const picks: (typeof eligible)[number][] = [];
  const skipped = new Map<string, "duplicate" | "balance">();
  const half = Math.ceil(o.target / 2);
  // transitive: anything matching a pick OR an article already skipped as that pick's duplicate (A≈B≈C → one story)
  const covered: WeeklyRow[] = [];
  const isDup = (r: WeeklyRow) => [...picks, ...covered].some((p) => (r.dupGroup && p.dupGroup === r.dupGroup) || (r.opportunityId && p.opportunityId === r.opportunityId) || same(titleOf(r), titleOf(p)) || sameCompetitorStory(r, p));
  const fits = (r: (typeof eligible)[number], strict: boolean) => {
    const sideCount = picks.filter((p) => p._p.side === r._p.side).length;
    if (strict && sideCount >= half) return false;
    if (r.detail!.group === "global" && r.detail!.country && picks.filter((p) => p.detail!.country === r.detail!.country).length >= (strict ? 2 : 3)) return false;
    if (picks.filter((p) => p.detail!.sub === r.detail!.sub && p.detail!.group === r.detail!.group).length >= (strict ? 3 : 4)) return false;
    if (r.detail!.group === "competitor" && picks.filter((p) => p.detail!.group === "competitor").length >= (strict ? 3 : 4)) return false;
    return true;
  };
  for (const strict of [true, false]) {
    for (const r of eligible) {
      if (picks.length >= o.target) break;
      if (picks.includes(r)) continue;
      if (isDup(r)) { skipped.set(r.id, "duplicate"); if (!covered.includes(r)) covered.push(r); continue; }
      if (r._p.score < MIN_PICK_SCORE) continue; // 중요도가 낮은 기사로 12건을 억지로 채우지 않는다 (부족하면 부족 사유로 보고)
      if (!fits(r, strict)) { skipped.set(r.id, "balance"); continue; }
      picks.push(r);
      skipped.delete(r.id);
    }
  }

  const pickEntries: CurationEntry[] = picks.map((r, i) => {
    const group = rows.filter((x) => x.id !== r.id && ((r.dupGroup && x.dupGroup === r.dupGroup) || same(titleOf(r), titleOf(x)))).length;
    const reasons = [...r._p.reasons];
    if (r.detail?.country) reasons.splice(1, 0, r.detail.country);
    if (group) reasons.push(`대표 기사 (동일 프로젝트 기사 ${group + 1}건 중)`);
    return { articleId: r.id, rank: i + 1, reasons, priority: r._p.score };
  });

  // 유효 업계동향 후보(= 엑셀 '후보 탈락 리스트'): 메인에 오르지 않은 검증 완료 적격 기사 전체. 개수 상한 없음, 중요도순.
  // 같은 이야기의 중복 기사는 대표 1건만 후보로 두고 나머지는 '실제 제외(중복)'로 기록한다.
  const monitoring = (r: WeeklyRow) => r.detail?.group === "competitor" || r.detail?.sub === "정책·지원";
  const chosen: typeof eligible = [];
  const sorted = [...eligible].filter((r) => !picks.includes(r) && !excluded.some((x) => x.articleId === r.id)).sort((a, b) => b._p.score - a._p.score);
  for (const r of sorted) {
    if (r._p.score < MIN_CANDIDATE_SCORE) { exclude(r, "irrelevant", `업계 관련성 낮음 (점수 ${r._p.score})`, r._p.score); continue; }
    if (r.judgment?.lowValueType && /^(광고·홍보|에너지)/.test(r.judgment.lowValueType) && r.detail?.group !== "competitor") { exclude(r, "irrelevant", `업계 관련성 낮음 (${r.judgment.lowValueType})`, r._p.score); continue; }
    const dupOf = [...picks, ...chosen].find((c) => (r.dupGroup && c.dupGroup === r.dupGroup) || (r.opportunityId && c.opportunityId === r.opportunityId) || same(titleOf(r), titleOf(c)) || sameCompetitorStory(r, c));
    if (dupOf) { exclude(r, "duplicate", `동일 내용 중복 (대표: ${titleOf(dupOf).slice(0, 36)})`, r._p.score); continue; }
    chosen.push(r);
  }
  // 검증 대기 목록도 같은 이야기는 대표 1건만 남기고 나머지는 '실제 제외(중복)'으로 기록 (검증 대기가 같은 기사로 부풀지 않도록)
  const poolById = new Map(pool.map((r) => [r.id, r]));
  const keptPending: typeof pending = [];
  for (const x of [...pending].sort((a, b) => b.score - a.score)) {
    const r = poolById.get(x.articleId)!;
    const rep = keptPending.find((k) => { const c = poolById.get(k.articleId)!; return (r.dupGroup && c.dupGroup === r.dupGroup) || (r.opportunityId && c.opportunityId === r.opportunityId) || same(titleOf(r), titleOf(c)) || sameCompetitorStory(r, c); });
    if (rep) exclude(r, "duplicate", `동일 내용 중복 (대표: ${titleOf(poolById.get(rep.articleId)!).slice(0, 36)})`, x.score);
    else keptPending.push(x);
  }
  pending.length = 0;
  pending.push(...keptPending);
  const rejects: Curation["rejects"] = chosen.map((r) => ({
    articleId: r.id,
    reason: rejectReason(r, skipped.get(r.id) ?? "rank"),
    detail: r._p.reasons.slice(0, 3).join(" · "),
    monitoring: monitoring(r),
    score: r._p.score,
    kind: candidateKind(r),
  }));
  // one article per story (representative = highest priority): analysing duplicates would only waste the free API quota
  const rankedRows: typeof eligible = [];
  for (const r of [...eligible].filter((x) => !excluded.some((e) => e.articleId === x.id)).sort((a, b) => b._p.score - a._p.score)) {
    if (rankedRows.some((p) => (r.dupGroup && p.dupGroup === r.dupGroup) || (r.opportunityId && p.opportunityId === r.opportunityId) || same(titleOf(r), titleOf(p)) || sameCompetitorStory(r, p))) continue;
    rankedRows.push(r);
  }
  const rankedIds = rankedRows.map((r) => r.id);
  dateCheck.sort((a, b) => b.score - a.score);
  const typeOf = (r: (typeof picks)[number]) => r.ai?.reportType ?? (r.detail?.group === "competitor" ? "competitor" : "trend");
  return {
    ranked: rankedIds,
    dateCheck: dateCheck.slice(0, 300).map((x) => x.id),
    version: CURATION_VERSION,
    shortfall: Math.max(0, o.target - picks.length),
    pendingAI,
    types: { opportunity: picks.filter((r) => typeOf(r) === "opportunity").length, competitor: picks.filter((r) => typeOf(r) === "competitor").length, trend: picks.filter((r) => typeOf(r) === "trend").length },
    generatedAt: new Date().toISOString(),
    target: o.target,
    includeUnverified: o.includeUnverified,
    picks: pickEntries,
    rejects,
    needsCheck: pending.map((x) => ({ articleId: x.articleId, reason: x.reason })),
    pending: pending.sort((a, b) => b.score - a.score),
    excluded,
    counts: { candidates: rejects.length, pending: pending.length, excluded: excluded.length },
    excludedPrevious,
    balance: {
      global: picks.filter((p) => p.detail!.group === "global").length,
      domestic: picks.filter((p) => p.detail!.group === "domestic").length,
      competitor: picks.filter((p) => p.detail!.group === "competitor").length,
    },
  };
}
