// 주간 보고서 품질검사: 메인 선정 기사를 기사 단위로 검사해 통과한 기사만 메인으로 내보낸다.
// - 오류 기사 한 건 때문에 전체 출력이 막히지 않는다: 자동 선정 기사는 제외하고 다음 검증 후보로 교체한다.
// - 사용자가 직접 선정·승인한 기사(protected)는 자동으로 바꾸지 않고 문제만 표시한다 (검토 필요).
// - 제외·교체 내용은 보고서 선정 상태를 바꾸지 않는다 (적용은 사용자가 'QA 결과 반영'을 눌렀을 때만).
import type { Curation } from "@/lib/types";
import type { WeeklyRow } from "./view";
import { storyMatcher } from "./story";

export type QaCode = "out_of_period" | "date_unverified" | "link_unverified" | "paywall" | "duplicate" | "previous_week_duplicate" | "summary_missing" | "field_missing";
export interface QaIssue { code: QaCode; message: string; blocking: boolean }
export interface QaItem { id: string; title: string; order: number | null; issues: QaIssue[]; protectedItem: boolean }
export interface QaCheck { key: string; label: string; count: number; pass: boolean }
export interface QaResult {
  target: number;
  mainIds: string[]; // 출력할 메인 기사 (보고서 순서, 교체 반영)
  excluded: QaItem[]; // 자동 선정이었으나 검사 실패로 메인에서 제외 (검증 대기/제외 목록)
  flagged: QaItem[]; // 사용자가 직접 선정·승인해 유지했지만 문제가 있는 기사 → 검토 필요
  replacements: { removed: string; added: string; removedTitle: string; addedTitle: string }[];
  checks: QaCheck[];
  shortfall: number; // 메인 기사 수가 목표보다 부족한 만큼
  passed: boolean; // 제외·검토 필요 기사가 없고 목표를 채움
  warnings: string[];
}

const titleOf = (r: WeeklyRow) => r.edits?.titleKo || r.titleKo || r.title;
const hasSummary = (r: WeeklyRow) => Boolean(r.edits?.summary4?.some((l) => l.trim())) || r.summary4.length === 4;

/** 기사 한 건의 검사 항목 (중복 검사는 목록 단위라 runQa 에서 추가). */
export function rowIssues(r: WeeklyRow): QaIssue[] {
  const out: QaIssue[] = [];
  if (r.publishedAt && !r.inPeriod) out.push({ code: "out_of_period", message: "조사 기간 밖에 발행된 기사", blocking: true });
  if (r.dateStatus !== "verified") out.push({ code: "date_unverified", message: r.viaGoogleNews ? "게재일 미확인 (Google News 검색 결과 날짜뿐 — 원문 확인 필요)" : "게재일 미확인", blocking: true });
  if (r.viaGoogleNews || /news\.google\.com/.test(r.url) || !/^https?:\/\//.test(r.url)) out.push({ code: "link_unverified", message: "발행 매체 원문 링크 미확인 (Google News 경유·링크 없음)", blocking: true });
  if (r.access === "paywall") out.push({ code: "paywall", message: "유료·로그인 필요 기사 (본문 접근 불가)", blocking: true });
  if (!hasSummary(r)) out.push({ code: "summary_missing", message: "4줄 요약 없음 (AI 분석 필요)", blocking: false });
  if (!titleOf(r).trim() || !r.sourceName.trim() || !r.detail?.label) out.push({ code: "field_missing", message: "제목·언론사·구분 중 누락", blocking: false });
  return out;
}

export function runQa(rows: WeeklyRow[], curation: Curation | null, previous: { id: string; title: string }[], target: number): QaResult {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const selected = rows.filter((r) => r.reportStatus === "selected").sort((a, b) => (a.order ?? 9999) - (b.order ?? 9999) || (b.relevance ?? 0) - (a.relevance ?? 0));
  const same = storyMatcher([...rows.filter((r) => r.reportStatus === "selected" || curation?.ranked?.includes(r.id)).map(titleOf), ...previous.map((p) => p.title)]);
  const prevHit = (r: WeeklyRow) => previous.some((p) => p.id === r.id || same(titleOf(r), p.title));
  const issuesFor = (r: WeeklyRow, kept: WeeklyRow[]) => {
    const iss = rowIssues(r);
    if (kept.some((k) => k.id === r.id || same(titleOf(r), titleOf(k)))) iss.push({ code: "duplicate", message: "메인의 다른 기사와 같은 기업·프로젝트·발표", blocking: true });
    if (prevHit(r)) iss.push({ code: "previous_week_duplicate", message: "지난주 보고서와 같은 기사·프로젝트", blocking: true });
    return iss;
  };
  const protectedOf = (r: WeeklyRow) => r.gate.approved || !r.recommended; // 사용자가 승인했거나 직접 선정한 기사

  const main: WeeklyRow[] = [];
  const excluded: QaItem[] = [];
  const flagged: QaItem[] = [];
  const replacements: QaResult["replacements"] = [];
  const used = new Set(selected.map((r) => r.id));
  const pool = (curation?.ranked ?? []).map((id) => byId.get(id)).filter((r): r is WeeklyRow => Boolean(r) && !used.has(r!.id) && r!.reportStatus !== "excluded" && r!.reportStatus !== "hold");
  const allIssues = new Map<string, QaIssue[]>();

  for (const r of selected) {
    const iss = issuesFor(r, main);
    allIssues.set(r.id, iss);
    const blocking = iss.some((x) => x.blocking);
    const item: QaItem = { id: r.id, title: titleOf(r), order: r.order, issues: iss, protectedItem: protectedOf(r) };
    if (!blocking) { main.push(r); if (iss.length) flagged.push({ ...item, issues: iss }); continue; }
    if (item.protectedItem) { main.push(r); flagged.push(item); continue; } // 사용자가 정한 기사: 자동 교체하지 않고 표시
    excluded.push(item);
    const idx = pool.findIndex((c) => !issuesFor(c, main).some((x) => x.blocking));
    if (idx >= 0) {
      const [c] = pool.splice(idx, 1);
      main.push(c);
      replacements.push({ removed: r.id, added: c.id, removedTitle: titleOf(r), addedTitle: titleOf(c) });
    }
  }

  const count = (code: QaCode, ids = selected) => ids.filter((r) => allIssues.get(r.id)?.some((x) => x.code === code)).length;
  const checks: QaCheck[] = [
    { key: "period", label: "기간 외 기사", count: count("out_of_period"), pass: false },
    { key: "date", label: "게재일 미확인 기사", count: count("date_unverified"), pass: false },
    { key: "link", label: "원문 링크 미확인·유료 기사", count: selected.filter((r) => allIssues.get(r.id)?.some((x) => x.code === "link_unverified" || x.code === "paywall")).length, pass: false },
    { key: "dup", label: "메인 내 중복", count: count("duplicate"), pass: false },
    { key: "prev", label: "지난주와 같은 기사·프로젝트", count: count("previous_week_duplicate"), pass: false },
    { key: "fields", label: "요약·필수 항목 누락", count: selected.filter((r) => allIssues.get(r.id)?.some((x) => x.code === "summary_missing" || x.code === "field_missing")).length, pass: false },
  ].map((c) => ({ ...c, pass: c.count === 0 }));

  const shortfall = Math.max(0, target - main.length);
  const warnings: string[] = [];
  if (shortfall) warnings.push(`검증된 적격 기사가 목표(${target}건)보다 ${shortfall}건 부족합니다 — 사실을 꾸며 채우지 않았습니다. 검증 대기 후보의 원문 확인을 진행하세요.`);
  if (excluded.length) warnings.push(`검사 실패로 메인에서 제외한 자동 선정 기사 ${excluded.length}건 (검증 대기 목록으로 이동, 교체 ${replacements.length}건).`);
  if (flagged.some((f) => f.issues.some((i) => i.blocking))) warnings.push("직접 선정·승인한 기사에 검증 문제가 있습니다 — 자동으로 바꾸지 않았으니 검토하세요.");
  return { target, mainIds: main.map((r) => r.id), excluded, flagged, replacements, checks, shortfall, passed: checks.every((c) => c.pass) && shortfall === 0, warnings };
}
