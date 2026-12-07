// P1 소스: DART·SEC EDGAR 파싱(공시 접수일=검증된 게재일), 키 없는 동작, 투자 신호 쿼리(자동화 단어 없이 신설·증설 탐색).
import { describe, test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { parseDart, searchDart } from "@/lib/news/dart";
import { parseEdgar } from "@/lib/news/edgar";
import { isVerifiedBasis } from "@/lib/news/dates";
import { dateStatus } from "@/lib/weekly/classify";
import { planWeeklyQueries } from "@/lib/weekly/plan";
import { DEFAULT_SETTINGS } from "@/lib/config/defaults";

const range = { start: "2026-11-29T15:00:00.000Z", end: "2026-12-06T15:00:00.000Z", startDate: "2026-11-30", endDate: "2026-12-06" };

describe("공시 소스", () => {
  test("DART: 신규시설투자·유형자산 취득만, [기재정정] 중복 제거, 접수일을 검증된 게재일로", () => {
    const out = parseDart([
      { corp_name: "가나다전자", report_nm: "신규시설투자등", rcept_no: "20261203000111", rcept_dt: "20261203" },
      { corp_name: "가나다전자", report_nm: "[기재정정]신규시설투자등", rcept_no: "20261204000222", rcept_dt: "20261204" },
      { corp_name: "라마바화학", report_nm: "유형자산 취득결정", rcept_no: "20261202000333", rcept_dt: "20261202" },
      { corp_name: "사아자식품", report_nm: "주주총회소집결의", rcept_no: "20261202000444", rcept_dt: "20261202" },
      { corp_name: "차카타", report_nm: "신규시설투자등 철회", rcept_no: "20261201000555", rcept_dt: "20261201" },
    ], "DART");
    assert.equal(out.length, 2);
    assert.equal(out[0].url, "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261203000111");
    assert.equal(out[0].publishedAt, "2026-12-03T00:00:00.000Z");
    assert.ok(isVerifiedBasis(out[0].publishedAtBasis));
    assert.equal(dateStatus({ publishedAt: out[0].publishedAt, publishedAtBasis: out[0].publishedAtBasis }), "verified");
  });
  test("DART: 키가 없으면 호출하지 않고 안내, 오류 메시지에 키 값이 노출되지 않음", async () => {
    delete process.env.DART_API_KEY;
    await assert.rejects(() => searchDart({ start: "2026-11-30", end: "2026-12-06", type: "I" }), /DART_API_KEY 미설정/);
    process.env.DART_API_KEY = "SECRET-KEY-VALUE";
    const real = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ status: "010", message: "등록되지 않은 키입니다." }), { status: 200 })) as typeof fetch;
    try { await assert.rejects(() => searchDart({ start: "2026-11-30", end: "2026-12-06", type: "I" }), (e: Error) => !e.message.includes("SECRET-KEY-VALUE") && /010/.test(e.message)); } finally { globalThis.fetch = real; delete process.env.DART_API_KEY; }
  });
  test("EDGAR: 제출일이 검증된 게재일, 원문 공시 URL 구성, 중복 제출 제거", () => {
    const hit = (id: string) => ({ _id: `0001234567-26-000001:${id}`, _source: { ciks: ["0001234567"], display_names: ["Acme Foods Inc. (ACME) (CIK 0001234567)"], file_date: "2026-12-02", form: "8-K", adsh: "0001234567-26-000001" } });
    const out = parseEdgar([hit("d8k.htm"), hit("ex99.htm")], "new manufacturing facility", "EDGAR");
    assert.equal(out.length, 1);
    assert.equal(out[0].url, "https://www.sec.gov/Archives/edgar/data/1234567/000123456726000001/d8k.htm");
    assert.match(out[0].title, /^Acme Foods Inc\. — SEC 8-K 공시/);
    assert.ok(isVerifiedBasis(out[0].publishedAtBasis));
  });
});

describe("검색 계획", () => {
  beforeEach(() => { delete process.env.DART_API_KEY; });
  test("자동화 단어 없이 신설·증설·착공·투자 승인·CAPEX 기사를 찾는 쿼리가 있고, 산업×지역을 모두 포함", () => {
    const plan = planWeeklyQueries(DEFAULT_SETTINGS, range);
    const inv = plan.filter((q) => q.label.includes("투자신호"));
    assert.ok(inv.length >= 40, `투자신호 쿼리 ${inv.length}건`);
    const noAuto = inv.filter((q) => !/(automation|자동화|AGV|AMR|로봇|robot)/i.test(q.query));
    assert.ok(noAuto.length >= inv.length - 2, "투자 신호 쿼리는 자동화 단어에 의존하지 않음");
    const text = inv.map((q) => q.query).join(" ");
    for (const w of ["배터리", "타이어", "화장품", "제약", "석유화학", "Vietnam", "Poland", "UAE", "Australia", "breaks ground", "capex", "CAPEX"]) assert.ok(new RegExp(w, "i").test(text), `${w} 포함`);
  });
  test("DART 는 키가 있을 때만 계획에 포함, EDGAR 는 항상 포함", () => {
    assert.equal(planWeeklyQueries(DEFAULT_SETTINGS, range).filter((q) => q.provider === "dart").length, 0);
    process.env.DART_API_KEY = "x";
    assert.equal(planWeeklyQueries(DEFAULT_SETTINGS, range).filter((q) => q.provider === "dart").length, 2);
    assert.ok(planWeeklyQueries(DEFAULT_SETTINGS, range).filter((q) => q.provider === "edgar").length >= 3);
  });
  test("누락일 보충 검색(days)에는 큰 쿼리 세트를 넣지 않음", () => {
    const plan = planWeeklyQueries(DEFAULT_SETTINGS, { ...range, days: ["2026-12-02"] });
    assert.equal(plan.filter((q) => q.label.includes("투자신호")).length, 0);
  });
});

describe("투자 프로젝트 분류 (물류·자동화 단어 없이도 후보)", async () => {
  const { weeklyRules } = await import("@/lib/weekly/classify");
  const { article, settings } = await import("./helpers");
  test("공장 신설·증설 투자 기사는 '확인 필요'로 떨어지지 않고, 발전소·데이터센터·일반 기사는 가점 없음", () => {
    for (const title of ["바이오그린㈜, 밀양에 그린메탄올 공장 건립···650억 원 규모", "(주)알에이치바이오팜, 2000억원 투입 청주 오송에 공장 신설", "IFF expands manufacturing capabilities with $14M investment in Melbourne facility"]) {
      const w = weeklyRules(article({ title, excerpt: null, language: /[가-힣]/.test(title) ? "Korean" : "English" }), settings, null);
      assert.ok((w.relevance ?? 0) >= 40, `${title}: 관련도 ${w.relevance}`);
      assert.notEqual(w.detail?.group, "review", title);
    }
    const solar = weeklyRules(article({ title: "한화, 충북에 태양광 발전소 건설 투자 1000억", language: "Korean" }), settings, null);
    const dc = weeklyRules(article({ title: "알파벳, 170억 달러 데이터센터 투자 발표", language: "Korean" }), settings, null);
    assert.ok((solar.relevance ?? 0) < 40 && (dc.relevance ?? 0) < 40, `발전소 ${solar.relevance} 데이터센터 ${dc.relevance}`);
  });
});
