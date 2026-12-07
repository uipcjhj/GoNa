// 주간 품질검사·선정 로직: 기사 단위 제외/교체, 직접 선정·승인 기사 보호, 중복(메인·지난주), 부족 보고, 양식 구조 검사, 추천 점수의 근거 요구.
import fs from "node:fs/promises";
import path from "node:path";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { row } from "./helpers";
import { runQa } from "@/lib/weekly/qa";
import { curate, curationPriority } from "@/lib/weekly/curate";
import { judgmentByRules } from "@/lib/weekly/taxonomy";
import { checkWorkbookStructure } from "@/lib/report/xlsx-template";
import { article } from "./helpers";
import type { Curation } from "@/lib/types";

const sel = (id: string, title: string, p: Partial<Parameters<typeof row>[0]> = {}) => row({ id, title, reportStatus: "selected", recommended: true, order: Number(id.replace(/\D/g, "")) || 1, url: `https://news.example.com/${id}`, ...p });
const cur = (ranked: string[]): Curation => ({ picks: [], rejects: [], needsCheck: [], ranked, dateCheck: [], target: 3 } as unknown as Curation);

describe("품질검사", () => {
  test("자동 선정 기사의 오류는 그 기사만 제외하고 검증된 후보로 교체 — 나머지는 정상 출력", () => {
    const rows = [
      sel("a1", "Alpha Corp plans new battery plant in Poland"),
      sel("a2", "Beta Foods builds distribution centre in Vietnam", { dateStatus: "search", gate: { ...row({ id: "x", title: "x" }).gate, dateVerified: false } }),
      sel("a3", "Gamma Motors expands Hungary factory", { inPeriod: false, publishedAt: "2026-11-20T00:00:00Z" }),
      row({ id: "c1", title: "Delta Chemicals starts new petrochemical complex in UAE", reportStatus: "unreviewed" }),
      row({ id: "c2", title: "Epsilon Retail opens fulfilment hub in Australia", reportStatus: "unreviewed" }),
    ];
    const qa = runQa(rows, cur(["c1", "c2"]), [], 3);
    assert.deepEqual(qa.excluded.map((x) => x.id).sort(), ["a2", "a3"]);
    assert.equal(qa.replacements.length, 2);
    assert.equal(qa.mainIds.length, 3);
    assert.ok(qa.mainIds.includes("a1") && qa.mainIds.includes("c1") && qa.mainIds.includes("c2"));
    assert.equal(qa.shortfall, 0);
    assert.ok(qa.checks.find((c) => c.key === "date")!.count >= 1 && qa.checks.find((c) => c.key === "period")!.count >= 1);
  });
  test("직접 선정·승인한 기사는 자동 교체하지 않고 '검토 필요'로 표시", () => {
    const rows = [
      sel("a1", "Alpha Corp plans new plant", { recommended: false, dateStatus: "search", gate: { ...row({ id: "x", title: "x" }).gate, dateVerified: false } }),
      sel("a2", "Beta approved story", { gate: { ...row({ id: "x", title: "x" }).gate, approved: true }, viaGoogleNews: true }),
      row({ id: "c1", title: "Delta Chemicals new complex", reportStatus: "unreviewed" }),
    ];
    const qa = runQa(rows, cur(["c1"]), [], 2);
    assert.equal(qa.excluded.length, 0, "보호 기사는 제외하지 않음");
    assert.deepEqual(qa.flagged.map((f) => f.id).sort(), ["a1", "a2"]);
    assert.deepEqual(qa.mainIds, ["a1", "a2"]);
    assert.ok(qa.warnings.some((w) => w.includes("직접 선정")));
  });
  test("지난주와 같은 기사·메인 내 중복은 제외, 후보가 없으면 부족 상태로 보고 (채우지 않음)", () => {
    const rows = [sel("a1", "Hyundai Glovis opens Incheon airport logistics center"), sel("a2", "Hyundai Glovis opens Incheon airport logistics centre"), sel("a3", "Zeta Batteries builds Indonesian plant")];
    const qa = runQa(rows, cur([]), [{ id: "p9", title: "Zeta Batteries builds Indonesian plant" }], 3);
    assert.deepEqual(qa.mainIds, ["a1"]);
    assert.equal(qa.shortfall, 2);
    assert.equal(qa.passed, false);
    assert.ok(qa.warnings.some((w) => w.includes("부족")));
    assert.ok(qa.excluded.some((x) => x.issues.some((i) => i.code === "previous_week_duplicate")) && qa.excluded.some((x) => x.issues.some((i) => i.code === "duplicate")));
  });
  test("모든 검사를 통과하면 passed", () => {
    const qa = runQa([sel("a1", "Alpha Corp plans new plant in Poland"), sel("a2", "Beta Foods builds centre in Vietnam")], cur([]), [], 2);
    assert.equal(qa.passed, true);
    assert.ok(qa.checks.every((c) => c.pass));
  });
});

describe("엑셀 양식 구조 검사", () => {
  test("원본과 같으면 통과, 열 너비·머리글이 바뀌면 오류", async () => {
    const buf = await fs.readFile(path.join(process.cwd(), "templates", "weekly-report.xlsx"));
    assert.deepEqual(await checkWorkbookStructure(buf), []);
    const z = await JSZip.loadAsync(buf);
    const sheet = (await z.file("xl/worksheets/sheet1.xml")!.async("string")).replace(/<cols>[\s\S]*?<\/cols>/, "<cols><col min=\"1\" max=\"1\" width=\"5\"/></cols>");
    z.file("xl/worksheets/sheet1.xml", sheet);
    const errs = await checkWorkbookStructure(await z.generateAsync({ type: "nodebuffer" }));
    assert.ok(errs.some((e) => e.includes("열 너비")));
  });
});

describe("추천 점수는 근거가 있어야 높다", () => {
  const rules = (title: string, sub: string, extra = "") => {
    const a = article({ title, excerpt: extra });
    return judgmentByRules(a, { competitorChecks: [], relevanceBreakdown: { business: { score: 20 } } } as never, { group: sub === "정책·지원" ? "domestic" : "global", country: null, sub, label: "" } as never, null);
  };
  test("정책·지원사업은 발주 대상 프로젝트(winPotential high)가 아니다", () => {
    const j = rules("스마트물류 전환 지원사업 본격 착수", "정책·지원");
    assert.notEqual(j.winPotential, "high");
    assert.equal(j.orderRoom, "no");
  });
  test("태양광 발전설비·ESG 평가는 물류자동화 무관으로 분류", () => {
    assert.match(rules("물류센터 첫 태양광 발전설비 가동", "투자·확장").lowValueType ?? "", /에너지/);
    assert.match(rules("Daifuku Selected for the CDP Climate Change A List", "수주·계약").lowValueType ?? "", /ESG/);
  });
  test("제목에 '신설·증설 + 시설'이 있는 해외 투자 기사는 high", () => {
    const j = rules("TVS Motor To Double Indonesia Manufacturing Capacity With $50 Million Investment", "제조물류 투자", "automation plant expansion");
    assert.equal(j.isNewProject, true);
  });
  test("일반 정책 기사·에너지 설비는 메인 최소 점수 미만", () => {
    const mk = (title: string, sub: string, group: "domestic" | "global" | "competitor", lv: string | null) => row({ id: title, title, detail: { group, country: null, sub, label: "" } as never, judgment: { winPotential: "low", isNewProject: false, completed: false, supplierStatus: "unknown", supplierNote: "", orderRoom: "no", directRelevance: "low", competitorValue: "none", lowValueType: lv, basis: "title_only", automationMentioned: false } });
    assert.ok(curationPriority(mk("배민라이더스쿨 국토부 교육기관 선정", "정책·지원", "domestic", null)).score < 60);
    assert.ok(curationPriority(mk("물류센터 첫 태양광 발전설비 가동", "투자·확장", "domestic", "에너지·발전 설비 (물류자동화 무관)")).score < 60);
  });
  test("curate 는 기준 미달 기사로 12건을 채우지 않는다", () => {
    const rows = ["a", "b"].map((id) => row({ id, title: `Generic industry outlook ${id}`, detail: { group: "global", country: "미국", sub: "Industry", label: "" } as never, judgment: { ...row({ id: "z", title: "z" }).judgment!, winPotential: "low", isNewProject: false, orderRoom: "no", directRelevance: "low" } }));
    const c = curate(rows, { target: 12, rejectCount: 8, includeUnverified: false, previous: [] });
    assert.equal(c.picks.length, 0);
    assert.ok((c.shortfall ?? 0) > 0);
  });
});
