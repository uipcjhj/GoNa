// Weekly Market Intelligence: category classification + Industry Relevance Score.
// Separate from the Opportunity Score: a policy change or a competitor contract can be highly
// relevant to the weekly report even when it is not a sales opportunity.
import { isVerifiedBasis } from "@/lib/news/dates";
import { containsAny } from "@/lib/util/text";
import { projectSignal } from "@/lib/news/signal";
import { normalizeNumbers } from "@/lib/report/validate";
import { COMPETITOR_RULES, KW } from "./categories";
import { REVIEW_LABEL, TAXONOMY, labelOf, withV2 } from "./taxonomy";
import type { Article, CompetitorCheck, DateStatus, DetailCategory, Opportunity, RelevanceBreakdown, Settings, WeeklyAnalysis, WeeklyCategory, WeeklyJudgment } from "@/lib/types";

const KO_COUNTRIES: Record<string, string> = {
  미국: "United States", 캐나다: "Canada", 멕시코: "Mexico", 폴란드: "Poland", 헝가리: "Hungary", 체코: "Czech Republic", 슬로바키아: "Slovakia",
  독일: "Germany", 영국: "United Kingdom", 스페인: "Spain", 프랑스: "France", 베트남: "Vietnam", 인도네시아: "Indonesia", 태국: "Thailand",
  말레이시아: "Malaysia", 필리핀: "Philippines", 싱가포르: "Singapore", 인도: "India", 아랍에미리트: "United Arab Emirates", UAE: "United Arab Emirates",
  두바이: "United Arab Emirates", 사우디: "Saudi Arabia", 카타르: "Qatar", 호주: "Australia", 중국: "China", 일본: "Japan", 대만: "Taiwan", 브라질: "Brazil",
};

const lc = (s: string) => s.toLowerCase();
const hits = (text: string, words: string[]) => {
  const t = lc(text);
  return words.filter((w) => t.includes(lc(w)));
};

export function dateStatus(a: Pick<Article, "publishedAt" | "publishedAtBasis">): DateStatus {
  if (!a.publishedAt) return "unknown";
  const b = a.publishedAtBasis || "";
  if (isVerifiedBasis(b)) return "verified";
  return "search";
}

export function isKoreanArticle(a: Pick<Article, "language" | "sourceDomain" | "title">): boolean {
  return a.language === "Korean" || a.sourceDomain.endsWith(".kr") || /[가-힣]/.test(a.title);
}

const STRONG_CONTEXT = ["물류자동화", "물류 자동화", "자동창고", "물류센터 자동화", "스마트물류", "스마트팩토리", "스마트공장", "제조물류", "공정물류", "물류로봇", "물류 로봇", "AMR", "AGV", "WMS", "WCS", "intralogistics", "warehouse automation", "automated warehouse", "material handling", "logistics automation", "AS/RS"];

export function checkCompetitors(text: string, settings: Settings): CompetitorCheck[] {
  const t = lc(text);
  const context = KW.logisticsContext.some((w) => t.includes(lc(w)));
  const out: CompetitorCheck[] = [];
  for (const c of settings.competitors.filter((x) => x.enabled)) {
    const rule = COMPETITOR_RULES[c.name];
    const koHit = rule?.ko.some((k) => text.includes(k));
    if (rule?.caseSensitive) {
      // e.g. "KNAPP" vs the surname "Knapp": require exact company spelling + logistics context
      const exact = rule.caseSensitive.some((k) => text.includes(k));
      const loose = c.aliases.some((k) => t.includes(lc(k))) || t.includes(lc(c.name));
      if (exact || koHit) out.push({ name: c.name, confirmed: context, note: context ? "회사명 일치 + 물류·자동화 문맥 확인" : "회사명은 일치하나 물류 문맥 없음 — 확인 필요" });
      else if (loose) {
        // "Knapp opens robotics hub" (company, headline case) vs "Sean Knapp's Ascend.io" (person): a capitalised
        // given name right before the word means a person; otherwise logistics/robotics context confirms the company
        const word = c.name.charAt(0) + c.name.slice(1).toLowerCase();
        const person = new RegExp(`\\b[A-Z][a-z]{1,15}\\s+${word}\\b`).test(text.replace(new RegExp(`(^|[.!?]\\s+)${word}\\b`, "g"), "$1"));
        const ok = context && !person;
        out.push({ name: c.name, confirmed: ok, note: ok ? "회사명(대소문자 차이) + 물류·로봇 문맥 확인" : person ? "인명으로 보임 — 경쟁사로 보지 않음" : "유사 명칭(인명·일반어 가능성) — 경쟁사로 보지 않음" });
      }
      continue;
    }
    const hit = koHit || [c.name, ...c.aliases].some((k) => (k.length <= 4 ? new RegExp(`(^|[^A-Za-z0-9])${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9]|$)`).test(text) : t.includes(lc(k))));
    if (!hit) continue;
    if (c.requiresContext) {
      // 국내 SI·물류운영사 등: 회사명이 나왔다는 이유만으로 경쟁사로 보지 않음 — 물류자동화·제조물류 사업 문맥일 때만
      const strong = STRONG_CONTEXT.some((w) => t.includes(lc(w)));
      out.push({ name: c.name, confirmed: strong, note: strong ? "물류자동화·제조물류 사업 문맥 확인 → 유사 경쟁군" : "회사명 등장 — 물류자동화 사업 기사 아님 (경쟁사 아님)" });
      continue;
    }
    out.push({ name: c.name, confirmed: true, note: context ? "회사명 일치 + 물류·자동화 문맥 확인" : "회사명 일치" });
  }
  return out;
}

const US_STATE_RE = /\b(Alabama|Arizona|Arkansas|California|Colorado|Georgia|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Michigan|Minnesota|Mississippi|Missouri|Nevada|New Jersey|New York|North Carolina|Ohio|Oklahoma|Oregon|Pennsylvania|South Carolina|Tennessee|Texas|Utah|Virginia|Wisconsin|Connecticut|Massachusetts|Maryland|Florida)\b/;

// sub-national regions that identify the project country (Andhra Pradesh = India, Indiana = USA …)
const REGION_COUNTRY: [RegExp, string][] = [
  [/\b(Andhra Pradesh|Tamil Nadu|Gujarat|Maharashtra|Karnataka|Telangana|Uttar Pradesh|Haryana|Rajasthan|Odisha|West Bengal|Kerala|Punjab|Madhya Pradesh|Chennai|Bengaluru|Bangalore|Pune|Hyderabad|Noida|Gurugram|Mumbai)\b/, "India"],
  [/\b(Bavaria|Saxony|Baden-Württemberg|North Rhine-Westphalia|Lower Saxony)\b/, "Germany"],
  [/\b(Ontario|Quebec|Alberta|British Columbia|Nova Scotia)\b/, "Canada"],
  [/\b(Nuevo León|Nuevo Leon|Coahuila|Guanajuato|Querétaro|Queretaro|Jalisco|Monterrey)\b/, "Mexico"],
  [/\b(New South Wales|Victoria, Australia|Queensland|Western Australia)\b/, "Australia"],
];

function detectCountry(title: string, body: string, settings: Settings, korean: boolean): string {
  // whole-word matching: "Indiana" is a US state, not India
  for (const [ko, en] of Object.entries(KO_COUNTRIES)) if (title.includes(ko)) return en;
  for (const [re, c] of REGION_COUNTRY) if (re.test(title)) return c;
  for (const c of settings.countries) if (containsAny(title, [c.name, ...c.aliases.filter((x) => x.length > 2)]).length) return c.name;
  if (!korean && US_STATE_RE.test(title)) return "United States";
  if (korean) return "South Korea";
  for (const [ko, en] of Object.entries(KO_COUNTRIES)) if (body.includes(ko)) return en;
  for (const c of settings.countries) if (containsAny(body.slice(0, 1500), [c.name]).length) return c.name;
  if (US_STATE_RE.test(body.slice(0, 1500))) return "United States";
  return "Unknown";
}

function detectIndustry(text: string): string {
  let best = "Unknown";
  let n = 0;
  for (const [name, words] of Object.entries(KW.industry)) {
    const h = hits(text, words).length;
    if (h > n) { n = h; best = name; }
  }
  return best;
}

export function recencyScore(publishedAt: string | null, ref: string, reReport: boolean): { score: number; reason: string } {
  if (!publishedAt) return { score: 6, reason: "발행일 미확인" };
  const days = (new Date(ref).getTime() - new Date(publishedAt).getTime()) / 86400_000;
  let s = days <= 7 ? 20 : days <= 14 ? 14 : days <= 30 ? 8 : 2;
  let reason = days <= 7 ? "최근 7일 이내 기사" : days <= 14 ? "최근 2주 이내" : days <= 30 ? "최근 1개월 이내" : "1개월 이상 경과";
  if (reReport) { s = Math.min(s, 4); reason += " · 과거 발표 재보도"; }
  return { score: s, reason };
}

export function credibilityScore(a: Pick<Article, "sourceType" | "verification" | "viaGoogleNews">): { score: number; reason: string } {
  const base: Record<string, number> = { "Official Company Press Release": 10, "Government Announcement": 10, "Tender / Procurement Notice": 9, "Industry Publication": 8, "Media Report": 6 };
  let s = base[a.sourceType] ?? 6;
  const notes: string[] = [a.sourceType];
  if (a.verification.status === "broken") { s = 0; notes.push("링크 오류"); }
  else if (a.viaGoogleNews) { s -= 2; notes.push("Google News 경유(원문 URL 미확정)"); }
  else if (a.verification.status === "needs_check") { s -= 1; notes.push("링크 확인 필요"); }
  else if (a.verification.status === "verified") notes.push("원문 링크 검증됨");
  return { score: Math.max(0, s), reason: notes.join(" · ") };
}

const sum = (b: RelevanceBreakdown) => b.business.score + b.impact.score + b.recency.score + b.strategic.score + b.credibility.score;

export function pickPrimary(cats: WeeklyCategory[]): WeeklyCategory | null {
  for (const c of ["competitor", "opportunity", "policy", "tech", "domestic", "global"] as WeeklyCategory[]) if (cats.includes(c)) return c;
  return null;
}

/** Paid market-research press releases ("X Market to Hit USD 156 Billion by 2034") — low report value. */
export function isMarketResearchPR(title: string, domain: string, source: string): boolean {
  const spamHost = /openpr|einpresswire|marketsandmarkets|researchandmarkets|precedenceresearch|marketresearch|fortunebusinessinsights|alliedmarketresearch|indexbox|market\.us|coherentmi|imarcgroup|grandviewresearch|mordorintelligence|persistencemarketresearch/i.test(`${domain} ${source}`);
  if (spamHost && /\bmarket\b/i.test(title)) return true;
  return /\bmarket\b.{0,40}\b(to (hit|reach|surpass|witness|grow|boom)|is going to|poised|projected|expected to|size|share|cagr|forecast)\b.*(usd|\$|billion|cagr|20[3-4]\d)/i.test(title) && /cagr|by 20[3-4]\d|to 20[3-4]\d|usd/i.test(title);
}

/** Rule-based weekly analysis (used when no AI key, and for articles analysed before this feature). */
// 물류·제조 자동화 수요와 무관한 시설(발전·데이터센터·주거·의료·교육)은 투자 프로젝트 가점에서 제외
const NOT_LOGISTICS_DEMAND = /(태양광|발전소|발전설비|풍력|수소충전|solar|wind farm|power plant|데이터센터|data ?cent(er|re)|아파트|주택|호텔|병원|학교|housing|hospital)/i;

export function weeklyRules(a: Article, settings: Settings, opp: Opportunity | null, bodyText?: string | null): WeeklyAnalysis {
  const body = normalizeNumbers(`${a.excerpt ?? ""}\n${bodyText ?? ""}`);
  const text = normalizeNumbers(`${a.title}\n${body}`);
  const korean = isKoreanArticle(a);
  // AI-extracted country is kept; rule-extracted ones are recomputed (older stored values had the India/Indiana bug)
  const detected = detectCountry(a.title, body, settings, korean);
  const country = a.analysis?.mode === "ai" && a.analysis.country !== "Unknown" && !korean ? a.analysis.country : detected !== "Unknown" ? detected : a.analysis && a.analysis.mode !== "rules" && a.analysis.country !== "Unknown" ? a.analysis.country : detected;
  const scope: "domestic" | "global" = country === "South Korea" || (korean && country === "Unknown") ? "domestic" : "global";
  const industry = detectIndustry(text) !== "Unknown" ? detectIndustry(text) : a.analysis?.industry ?? "Unknown";
  const comps = checkCompetitors(text, settings);
  const confirmed = comps.filter((c) => c.confirmed);

  const bizTitle = hits(a.title, KW.business);
  const bizBody = hits(body, KW.business);
  const invest = hits(a.title, KW.facilityInvest);
  const policyT = hits(a.title, KW.policy);
  const policyB = hits(body, KW.policy);
  const policyInd = hits(text, KW.policyIndustry);
  const techT = hits(a.title, KW.tech);
  const techB = hits(body, KW.tech);
  const noise = hits(a.title, KW.noise).length > 0;
  const promo = hits(a.title, KW.promo).length > 0;
  const amount = /(\d[\d,.]*\s?(조|억)\s?원|\$\s?[\d.,]+\s?(billion|million|bn|m)\b|[\d.,]+\s?(billion|million)\s?(dollars|euros|usd|eur)?|€\s?[\d.,]+\s?(billion|million|bn|m)?)/i.exec(text);
  const big = /(\d+\s?조\s?원|billion|\bbn\b)/i.test(amount?.[0] ?? "");
  const contract = /(수주|공급 계약|계약 체결|낙찰|선정|contract|wins|selects|order|awarded|partnership|제휴|협약|MOU)/i.test(a.title);

  const cats = new Set<WeeklyCategory>();
  if (confirmed.length) cats.add("competitor");
  // weekly "잠재 수주기회": linked project scoring ≥ 45 (dashboard HOT/WATCH thresholds are unchanged)
  if ((opp && (opp.priority !== "GENERAL" || opp.score >= 45)) || (a.analysis?.category === "opportunity" && (a.analysis.score ?? 0) >= 45)) cats.add("opportunity");
  if (!noise && policyInd.length && (policyT.length >= 1 || policyB.length >= 3)) cats.add("policy");
  if (!noise && (techT.length >= 1 || (techB.length >= 2 && bizBody.length >= 1))) cats.add("tech");
  const industryHit = industry !== "Unknown";
  if (!noise && (bizTitle.length || bizBody.length >= 2 || (invest.length && industryHit) || cats.size)) cats.add(scope);

  // 신규 공장·물류센터 신설·증설 같은 투자 프로젝트는 기사에 '물류자동화' 단어가 없어도 향후 자동화 수요 후보다 (P1): 사업 키워드가 없다는 이유로 '확인 필요'로 떨어지지 않게 한다.
  const sig = projectSignal(a.title, body);
  const projectBoost = !noise && !promo && sig.project && sig.score >= 4 && !NOT_LOGISTICS_DEMAND.test(a.title);
  if (projectBoost) cats.add(scope);

  // --- Industry Relevance Score
  let business = bizTitle.length ? Math.min(30, 18 + 4 * (bizTitle.length - 1) + 2 * bizBody.length) : bizBody.length ? Math.min(22, 8 + 3 * bizBody.length) : industryHit ? 6 : 0;
  if (confirmed.length) business = Math.max(business, 20);
  if (projectBoost) business = Math.max(business, Math.min(24, 14 + sig.score * 2));
  if (cats.has("policy") && hits(text, ["물류", "로봇", "자동화", "스마트공장", "logistics", "robot", "automation"]).length) business = Math.max(business, 14);
  let impact = 0;
  const impactNotes: string[] = [];
  if (amount) { impact += big ? 15 : 10; impactNotes.push(`투자·금액 명시 (${amount[0].trim()})`); }
  if (contract && confirmed.length) { impact += 12; impactNotes.push("경쟁사 수주·계약"); }
  else if (contract) { impact += 6; impactNotes.push("계약·제휴"); }
  if (cats.has("policy") && /(예산|시행|발표|확정|budget|enact|announce)/i.test(text)) { impact += 8; impactNotes.push("정책 시행·발표"); }
  if (opp && opp.score >= 60) { impact += 8; impactNotes.push(`수주기회 ${opp.priority}`); }
  if (techT.length && /(시장|market|forecast|전망)/i.test(a.title)) { impact += 6; impactNotes.push("시장 동향"); }
  if (invest.length && industryHit) { impact += 5; impactNotes.push("시설 투자 신호"); }
  if (promo && !amount && !contract) { impact = Math.min(impact, 6); impactNotes.push("제품 홍보성 기사"); }
  if (projectBoost) { impact = Math.max(impact, 8); impactNotes.push("신설·증설 투자 프로젝트 (자동화 수요 후보)"); }
  impact = Math.min(25, impact);
  const strategicCountry = country === "South Korea" || settings.countries.find((c) => c.name === country)?.priority;
  const strategic = Math.min(15, (strategicCountry ? 8 : country !== "Unknown" ? 3 : 1) + (industryHit ? 7 : 0));
  const ref = new Date().toISOString();
  const rec = recencyScore(a.publishedAt, ref, Boolean(a.analysis?.flags.reReport));
  const cred = credibilityScore(a);

  const breakdown: RelevanceBreakdown = {
    business: { score: business, reason: bizTitle.length || bizBody.length ? `사업 키워드: ${[...new Set([...bizTitle, ...bizBody])].slice(0, 4).join(", ")}` : confirmed.length ? "경쟁사 관련" : "직접 연관 키워드 없음" },
    impact: { score: impact, reason: impactNotes.join(" · ") || "파급력 근거 부족" },
    recency: rec,
    strategic: { score: strategic, reason: `${country === "Unknown" ? "국가 미확인" : country}${industryHit ? ` · ${industry}` : ""}` },
    credibility: cred,
  };
  let relevance = sum(breakdown);
  if (noise) relevance = Math.min(relevance, 15);
  if (isMarketResearchPR(a.title, a.sourceDomain, a.sourceName)) {
    relevance = Math.min(relevance, 30);
    breakdown.impact = { score: Math.min(breakdown.impact.score, 4), reason: "시장조사 보도자료(홍보성) — 중요도 낮게 평가" };
  }
  if (!cats.size) relevance = Math.min(relevance, 25);

  // summary: no AI -> only quote the article's own sentences (clearly labelled as excerpt)
  const src = (a.excerpt || bodyText || "").replace(/\s+/g, " ").trim();
  const sentences = src.split(/(?<=[.!?。]|다\.)\s+/).map((x) => x.trim()).filter((x) => x.length > 15).slice(0, 3);
  const cats2 = [...cats];
  const out: WeeklyAnalysis = {
    mode: "rules",
    analyzedAt: ref,
    categories: cats2,
    primaryCategory: pickPrimary(cats2),
    scope,
    country,
    industry,
    titleKo: korean ? a.title : null,
    summaryLines: sentences.map((x) => (x.length > 90 ? x.slice(0, 88) + "…" : x)),
    summaryIsExcerpt: true,
    relevance: Math.round(relevance),
    relevanceBreakdown: breakdown,
    competitorChecks: comps,
    policy: cats.has("policy") ? { kind: /(법|시행령|개정|act|bill|law)/i.test(a.title) ? "law" : /(시행|enforce|effective)/i.test(a.title) ? "enforcement" : "government_announcement", effectiveDate: null, note: "규칙 기반 판별 — 시행일은 원문 확인 필요" } : null,
    eventDate: a.analysis?.eventDate ?? null,
  };
  return withV2(a, out, opp); // + 실무 분류체계 · 내부 판단 · 4줄 요약 (규칙 기반)
}

/** 사전 필터에서 제외됐지만 시설(공장·물류센터·공항·항만)과 자동화·투자 행동이 함께 나온 기사는 후보 풀로 구제한다 (시장조사 홍보 제외). */
const RESCUE_FAC = /(공장|물류센터|물류 ?허브|물류단지|창고|풀필먼트|플랜트|공항|항만|\bport\b|airport|warehouse|logistics (?:centre|center|hub|park)|distribution (?:centre|center)|fulfil?lment|factory|\bplant\b|gigafactory)/i;
const RESCUE_ACT = /(자동화|로봇|무인|자율|AGV|AMR|automat|robot|autonomous|launch|opens|expan|invest|신설|증설|착공|구축|가동|확대|build)/i;
export function rescueFiltered(a: Pick<Article, "title" | "sourceDomain" | "sourceName">): boolean {
  return RESCUE_FAC.test(a.title) && RESCUE_ACT.test(a.title) && !isMarketResearchPR(a.title, a.sourceDomain, a.sourceName) && !/(시장 (규모|전망)|market (size|to reach|report)|forecast|CAGR|20\d\d년 전망)/i.test(a.title);
}

/** Weekly pre-filter score (category-aware), so policy/tech/competitor news is not dropped by the opportunity filter. */
export function weeklyPreScore(title: string, desc: string | null): number {
  const text = `${title} ${desc ?? ""}`;
  if (hits(title, KW.noise).length) return -5;
  let s = 0;
  s += 2 * hits(title, KW.business).length + hits(desc ?? "", KW.business).length;
  if (hits(title, KW.policy).length && hits(text, KW.policyIndustry).length) s += 2;
  s += hits(title, KW.tech).length;
  if (hits(title, KW.facilityInvest).length && detectIndustry(text) !== "Unknown") s += 2;
  if (Object.values(COMPETITOR_RULES).some((r) => r.ko.some((k) => title.includes(k)))) s += 3;
  s += projectSignal(title, desc).score;
  if (RESCUE_FAC.test(title) && RESCUE_ACT.test(title)) s += 2; // 시설 + 자동화·투자 행동이 함께 나오면 필터를 통과
  return s;
}

const WCATS: WeeklyCategory[] = ["domestic", "global", "competitor", "policy", "tech", "opportunity"];

/** Build the weekly analysis from the AI output; final relevance is computed here (recency server-side). */
export function weeklyFromAI(a: Article, raw: import("@/lib/pipeline/analyze").WeeklyAIRaw, settings: Settings, opp: Opportunity | null): WeeklyAnalysis {
  const base = weeklyRules(a, settings, opp); // country/scope/industry fallbacks + recency/credibility
  const prSpam = isMarketResearchPR(a.title, a.sourceDomain, a.sourceName);
  const clamp = (v: number, m: number) => Math.max(0, Math.min(m, Math.round(v)));
  const cats = [...new Set(raw.weekly_categories.map((c) => c.trim().toLowerCase()).filter((c): c is WeeklyCategory => (WCATS as string[]).includes(c)))];
  if (opp && (opp.priority !== "GENERAL" || opp.score >= 45) && !cats.includes("opportunity")) cats.push("opportunity");
  const prim = raw.weekly_primary_category.trim().toLowerCase();
  const breakdown: RelevanceBreakdown = {
    business: { score: clamp(raw.rel_business.score, 30), reason: raw.rel_business.reason },
    impact: { score: clamp(raw.rel_impact.score, 25), reason: raw.rel_impact.reason },
    recency: base.relevanceBreakdown.recency,
    strategic: { score: clamp(raw.rel_strategic.score, 15), reason: raw.rel_strategic.reason },
    credibility: { score: Math.min(clamp(raw.rel_credibility.score, 10), base.relevanceBreakdown.credibility.score + 2), reason: raw.rel_credibility.reason },
  };
  const policyKinds = ["law", "government_announcement", "enforcement", "other"] as const;
  const pk = policyKinds.find((k) => k === raw.policy_kind.trim().toLowerCase());
  const res: WeeklyAnalysis = {
    ...base,
    mode: "ai",
    categories: cats,
    primaryCategory: (WCATS as string[]).includes(prim) && cats.includes(prim as WeeklyCategory) ? (prim as WeeklyCategory) : pickPrimary(cats),
    titleKo: raw.title_ko?.trim() || base.titleKo,
    summaryLines: raw.weekly_summary.map((x) => x.trim()).filter(Boolean).slice(0, 5),
    summaryIsExcerpt: false,
    relevance: Math.round(prSpam ? Math.min(30, sum(breakdown)) : sum(breakdown)),
    relevanceBreakdown: breakdown,
    competitorChecks: raw.competitor_checks.map((c) => ({ name: c.name, confirmed: c.is_actual_competitor, note: c.note })),
    policy: pk ? { kind: pk, effectiveDate: /^\d{4}-\d{2}-\d{2}$/.test(raw.policy_effective_date.trim()) ? raw.policy_effective_date.trim() : null, note: "AI 분석" } : null,
  };
  return applyAiV2(a, res, raw, opp);
}

const LV = ["high", "medium", "low"] as const;
const lv = <T extends string>(v: string | undefined, allowed: readonly T[]): T | undefined => allowed.find((x) => x === (v ?? "").trim().toLowerCase());
const cleanLine = (l: string) => l.replace(/^\s*([§⇒•\-*·]|\d{1,2}[.)](?!\d)|①|②|③|④)\s*/u, "").trim();

/** Map the AI's v2 fields (taxonomy, judgment, 4-line report summary) onto the analysis; invalid/missing parts fall back to rules. */
function applyAiV2(a: Article, w: WeeklyAnalysis, raw: import("@/lib/pipeline/analyze").WeeklyAIRaw, opp: Opportunity | null): WeeklyAnalysis {
  let detail: DetailCategory | undefined;
  const g = (raw.detail_group ?? "").trim().toLowerCase();
  if (g === "review") detail = { group: "review", country: null, sub: REVIEW_LABEL, label: REVIEW_LABEL };
  else if (g === "global" || g === "domestic" || g === "competitor") {
    const subs = TAXONOMY[g].subs as readonly string[];
    const sub = subs.find((x) => x === (raw.detail_sub ?? "").trim());
    if (sub) {
      const country = g === "global" && sub !== "Industry" ? (raw.detail_country ?? "").trim() || null : null;
      detail = { group: g, country, sub, label: labelOf({ group: g, country, sub }) };
    }
  }
  const withRules = withV2(a, { ...w, detail }, opp); // fills anything the AI left out
  const j = withRules.judgment!;
  const judgment: WeeklyJudgment = {
    ...j,
    winPotential: lv(raw.win_potential, LV) ?? j.winPotential,
    isNewProject: typeof raw.is_new_project === "boolean" ? raw.is_new_project : j.isNewProject,
    completed: typeof raw.completed_or_operating === "boolean" ? raw.completed_or_operating : j.completed,
    supplierStatus: lv(raw.supplier_status, ["undecided", "decided", "unknown", "order_unconfirmed"] as const) ?? j.supplierStatus,
    supplierNote: raw.supplier_note?.trim() || j.supplierNote,
    orderRoom: lv(raw.order_room, ["yes", "no", "unknown"] as const) ?? j.orderRoom,
    directRelevance: lv(raw.direct_relevance, LV) ?? j.directRelevance,
    competitorValue: lv(raw.competitor_value, ["high", "medium", "low", "none"] as const) ?? j.competitorValue,
    lowValueType: raw.low_value_type?.trim() || j.lowValueType,
    basis: a.excerpt && a.excerpt.length > 120 ? "body" : j.basis,
  };
  const lines = (raw.report_summary ?? []).map(cleanLine).filter(Boolean);
  const aiSummary = lines.length >= 4 ? lines.slice(0, 4) : null;
  return { ...withRules, judgment, ...(aiSummary ? { summary4: aiSummary, summary4Basis: "ai" as const } : {}) };
}
