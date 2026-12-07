// 예시 보고서(과거 업계동향리스트) 대비 레이더 재현 평가: 예시 메인 기사를 읽어, 레이더 DB·추천·품질검사 결과와 기사 단위로 비교하고
// 못 찾은/탈락한 원인을 단계(검색·날짜 판정·필터·AI 평가·검증)별로 분류한다. 예시 기사를 검색 결과에 넣거나 코드에 하드코딩하지 않는다.
import ExcelJS from "exceljs";
import type { Article } from "@/lib/types";
import { normalizeUrl } from "@/lib/util/url";
import { storyMatcher } from "./story";

export interface RefItem { order: number; label: string; date: string; title: string; media: string; url: string; summary: string; section: "main" | "reject" }

/** 업계동향리스트 양식: 머리글 행(순서·구분·일자·제목·언론사·내용요약·링크) 아래 메인, '■ 후보 탈락 리스트' 아래 후보. */
export async function readReference(buf: Buffer): Promise<RefItem[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const ws = wb.worksheets[0];
  const out: RefItem[] = [];
  let section: "main" | "reject" | null = null;
  const txt = (v: ExcelJS.CellValue): string => (v == null ? "" : typeof v === "object" ? ("text" in v ? String((v as { text: unknown }).text) : "hyperlink" in v ? String((v as { hyperlink: unknown }).hyperlink) : "richText" in v ? (v as { richText: { text: string }[] }).richText.map((r) => r.text).join("") : v instanceof Date ? v.toISOString().slice(0, 10) : String(v)) : String(v));
  ws.eachRow((row) => {
    const c = (i: number) => txt(row.getCell(i).value).trim();
    if (c(2) === "순서") { section = "main"; return; }
    if (c(2).includes("후보 탈락")) { section = "reject"; return; }
    if (!section || !/^\d+$/.test(c(2)) || !c(5)) return;
    const link = row.getCell(8).value;
    const url = typeof link === "object" && link && "hyperlink" in link ? String((link as { hyperlink: string }).hyperlink) : c(8);
    out.push({ order: Number(c(2)), label: c(3), date: c(4), title: c(5), media: c(6), summary: c(7), url, section });
  });
  return out;
}

export type RefOutcome = "found_main" | "found_candidate" | "found_pending_date" | "found_excluded_period" | "found_filtered" | "found_not_eligible" | "not_found";
export interface RefMatch { ref: RefItem; outcome: RefOutcome; articleId: string | null; title: string | null; stage: string; note: string }

export interface EvalContext { articles: Article[]; mainIds: Set<string>; candidateIds: Set<string>; period: { start: string; end: string }; verified: (a: Article) => boolean }

const STAGE: Record<RefOutcome, string> = {
  found_main: "—", found_candidate: "AI 평가·점수 (후보로 남음)", found_pending_date: "날짜 판정 (원문 게재일 미확인 → 검증 대기)",
  found_excluded_period: "날짜 판정 (기간 밖)", found_filtered: "사전 필터", found_not_eligible: "AI 평가·점수 (후보 기준 미달)", not_found: "검색 (소스·검색어)",
};

export function matchReference(refs: RefItem[], ctx: EvalContext): RefMatch[] {
  const live = ctx.articles.filter((a) => !a.isDemo);
  const same = storyMatcher([...refs.map((r) => r.title), ...live.map((a) => a.title)]);
  const byUrl = new Map(live.map((a) => [normalizeUrl(a.url), a]));
  return refs.map((ref) => {
    const hit = byUrl.get(normalizeUrl(ref.url)) ?? live.find((a) => same(ref.title, a.title) || (a.weekly?.titleKo && same(ref.title, a.weekly.titleKo)));
    if (!hit) return { ref, outcome: "not_found", articleId: null, title: null, stage: STAGE.not_found, note: "레이더가 수집한 기사 중 같은 기사·프로젝트가 없음" };
    const when = hit.publishedAt ?? hit.discoveredAt;
    let outcome: RefOutcome;
    let note = "";
    if (ctx.mainIds.has(hit.id)) outcome = "found_main";
    else if (when < ctx.period.start || when >= ctx.period.end) { outcome = "found_excluded_period"; note = `게재일 ${when.slice(0, 10)} — 조사 기간 밖`; }
    else if (hit.status === "filtered") { outcome = "found_filtered"; note = hit.statusNote ?? ""; }
    else if (!ctx.verified(hit)) { outcome = "found_pending_date"; note = `게재일 근거: ${hit.publishedAtBasis}`; }
    else if (ctx.candidateIds.has(hit.id)) outcome = "found_candidate";
    else outcome = "found_not_eligible";
    return { ref, outcome, articleId: hit.id, title: hit.title, stage: STAGE[outcome], note };
  });
}

export function summarizeMatches(m: RefMatch[], section: "main" | "reject" = "main") {
  const rows = m.filter((x) => x.ref.section === section);
  const n = (o: RefOutcome) => rows.filter((x) => x.outcome === o).length;
  const found = rows.filter((x) => x.outcome !== "not_found").length;
  return {
    total: rows.length,
    discoveryRate: rows.length ? Math.round((found / rows.length) * 1000) / 10 : 0, // 수집된 비율
    mainHitRate: rows.length ? Math.round((n("found_main") / rows.length) * 1000) / 10 : 0, // 최종 메인에 들어온 비율
    byOutcome: Object.fromEntries((Object.keys(STAGE) as RefOutcome[]).map((o) => [o, n(o)])) as Record<RefOutcome, number>,
  };
}
