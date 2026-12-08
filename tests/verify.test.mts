// 검증 대기 해소: 원문 검증 성공 시 유효 후보로 이동, 실패 사유 기록·재시도 한도, 동일 기사 중복 검증 방지, 지표 집계 일치, 필터 제외 구제.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";

process.env.LOCAL_DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "gor-verify-"));
process.env.FETCH_DOMAIN_GAP_MS = "0"; process.env.GEMINI_NO_USAGE_TRACKING = "1";
delete process.env.GEMINI_API_KEY;

const { article } = await import("./helpers");
const { saveArticles, getArticle } = await import("@/lib/db/repo");
const { startJob, runJobSlice } = await import("@/lib/pipeline/job");
const { getJob } = await import("@/lib/db/repo");
const { loadWeekly } = await import("@/lib/weekly/view");
const { resolvePeriod } = await import("@/lib/weekly/period");
const { verifyDue, classifyFailure, crossCheck, MAX_ATTEMPTS } = await import("@/lib/report/verify");
const { resetFetchPolicy } = await import("@/lib/report/source");
const { rescueFiltered } = await import("@/lib/weekly/classify");

const period = resolvePeriod({ p: "custom", start: "2026-11-30", end: "2026-12-06" });
const range = { start: period.start, end: period.end, startDate: period.startDate, endDate: period.endDate };
const PAGE = (n: number) => `<html><head><meta property="article:published_time" content="2026-12-03T02:00:00Z"></head><body><article>${["Alpha Works plans a new battery plant in Poland with a total investment of $480 million.", "Construction is scheduled to begin next year and the plant will employ 1,200 people.", "The company said the site near Gdansk was selected after a land purchase agreement.", "Automated storage and conveyor systems are planned for the plant's logistics areas."].map((p) => `<p>${p} (${n})</p>`).join("")}</article></body></html>`;
let hits = 0;
let googleCalls = 0;
const real = globalThis.fetch;
before(() => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = String(input);
    if (u.endsWith("/robots.txt")) return new Response("", { status: 404 });
    if (u.startsWith("https://news.google.com/articles/")) { hits++; googleCalls++; return new Response(null, { status: 302, headers: { location: "https://www.google.com/sorry/index" } }); }
    const m = /site(\d+)\.example\.com/.exec(u);
    hits++;
    if (!m) return new Response("nf", { status: 404 });
    const n = Number(m[1]);
    if (n >= 90) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); // 접속 환경 문제(DNS)
    if (n >= 80) return new Response("gone", { status: 404 });
    if (n >= 70) return new Response("<html><body><article><p>" + "Body without any date metadata at all. ".repeat(30) + "</p></article></body></html>", { status: 200, headers: { "content-type": "text/html" } });
    return new Response(PAGE(n), { status: 200, headers: { "content-type": "text/html" } });
  }) as typeof fetch;
});
after(() => { globalThis.fetch = real; fs.rmSync(process.env.LOCAL_DB_DIR!, { recursive: true, force: true }); });

const mk = (n: number, title: string) => article({ id: `v${String(n).padStart(3, "0")}`, title, url: `https://site${n}.example.com/story`, sourceDomain: `site${n}.example.com`, status: "queued", publishedAt: "2026-12-02T00:00:00Z", publishedAtBasis: "Google News 검색 결과 날짜", viaGoogleNews: false, excerpt: null });
const run = async (limit = 50) => {
  const { job } = await startJob("manual", "weekly-analyze", range, { scope: "verify", limit } as never);
  for (let i = 0; i < 10; i++) { const done = await runJobSlice(job.id, 600_000); if (done) break; }
  return (await getJob(job.id))!;
};

describe("순수 로직", () => {
  test("실패 사유 분류: 접속 환경 / 사이트 / Google / 날짜 없음 / robots", () => {
    assert.equal(classifyFailure("network_error", null, "접속 실패·네트워크 차단 (도메인을 찾을 수 없음 (DNS))").cause, "environment");
    assert.equal(classifyFailure("http_error", 404, "").cause, "site");
    assert.match(classifyFailure("http_error", 404, "").reason, /삭제/);
    assert.equal(classifyFailure("google_unresolved", null, "").cause, "google");
    assert.equal(classifyFailure("no_text", 200, "").cause, "no_date");
    assert.equal(classifyFailure("robots_blocked", 200, "").cause, "robots");
  });
  test("중복 검증 방지: 성공·한도 초과·재시도 대기 중이면 건너뜀", () => {
    const now = Date.now();
    assert.equal(verifyDue({ verify: null, publishedAt: "2026-12-02T00:00:00Z", publishedAtBasis: "Google News 검색 결과 날짜" }, now), true);
    assert.equal(verifyDue({ verify: null, publishedAt: "2026-12-02T00:00:00Z", publishedAtBasis: "원문 메타데이터 (x)" }, now), false);
    const v = (attempts: number, hoursAgo: number, cause: "environment" | "site") => ({ verify: { attempts, lastAt: new Date(now - hoursAgo * 3600_000).toISOString(), status: "failed" as const, reason: "x", cause }, publishedAt: null, publishedAtBasis: "" });
    assert.equal(verifyDue(v(1, 1, "environment"), now), false, "3시간 전에 실패 → 재시도 대기");
    assert.equal(verifyDue(v(1, 4, "environment"), now), true);
    assert.equal(verifyDue(v(MAX_ATTEMPTS, 99, "site"), now), false, "시도 한도 초과");
  });
  test("제목·원문 대조: 금액·기업·사업 단계", () => {
    const f = crossCheck("Alpha Works plans $480 million battery plant", "Alpha Works plans a new plant. Total investment of $480 million. Construction begins next year.");
    assert.ok(f.some((x) => x.includes("금액") && x.includes("원문 확인")) && f.some((x) => x.includes("기업") && x.includes("원문 확인")));
    const g = crossCheck("Alpha Works plans $900 million plant", "Alpha Works plans a plant. Investment of $480 million.");
    assert.ok(g.some((x) => x.includes("$900") && x.includes("확인 안 됨")), "원문에 없는 금액은 확인 안 됨으로 표시");
  });
  test("사전 필터 제외 구제: 시설+자동화·투자는 구제, 시장조사 홍보는 제외", () => {
    const a = (title: string) => ({ title, sourceDomain: "x.com", sourceName: "x" });
    assert.equal(rescueFiltered(a("DHL launches EV and battery logistics centre in India")), true);
    assert.equal(rescueFiltered(a("인천공항서 운전자 없는 조업차량 달린다…서울로보틱스 무인화 추진")), true);
    assert.equal(rescueFiltered(a("Warehouse Robotics Market to Reach US$27.54 Billion by 2035")), false);
    assert.equal(rescueFiltered(a("Singer wins award at gala")), false);
  });
});

describe("Google News 복원 보호", () => {
  test("차단(captcha)이 감지되면 일정 시간 요청을 멈춰 같은 서버를 두드리지 않는다", async () => {
    process.env.GOOGLE_RESOLVE_GAP_MS = "0";
    const { resolveGoogleNewsUrl, resetGoogleGate } = await import("@/lib/news/resolve");
    resetGoogleGate(); googleCalls = 0;
    const urls = ["AAA111", "BBB222", "CCC333", "DDD444"].map((id) => `https://news.google.com/rss/articles/${id}?oc=5`);
    const out = [] as Awaited<ReturnType<typeof resolveGoogleNewsUrl>>[];
    for (const u of urls) out.push(await resolveGoogleNewsUrl(u));
    assert.ok(out.every((r) => r.url === null && r.reason === "google_blocked"));
    assert.equal(googleCalls, 1, "첫 차단 이후에는 Google 로 요청하지 않음");
    resetGoogleGate();
  });
});

describe("검증 작업 (임시 DB, 모의 사이트)", () => {
  test("성공은 유효 후보로 이동, 실패는 사유 기록·재시도 한도, 재실행해도 같은 기사를 다시 열지 않음, 지표 집계 일치", async () => {
    const titles = ["Alpha Works plans new battery plant in Poland", "Bravo Foods breaks ground on frozen food factory in Vietnam", "Charlie Tyres approves new tyre factory in Hungary", "Delta Pharma starts building vaccine facility in Germany", "Echo Motors announces auto parts plant near Pune India"];
    const arts = [
      ...[1, 2, 3].map((n) => mk(n, `${titles[n - 1]} ${n}${n}`)),          // 성공(원문 날짜 확인)
      mk(72, "Foxtrot Chemicals builds new polymer plant in Texas 72"),    // 날짜 메타데이터 없음
      mk(82, "Golf Logistics invests in new warehouse hub in Mexico 82"),    // 404
      mk(92, "Hotel Dairy expands powder plant in Australia 92"),            // DNS
    ];
    await saveArticles(arts);
    const before = await loadWeekly(period);
    assert.equal(before.metrics.pending, 6, `검증 대기 ${before.metrics.pending}`);
    assert.equal(before.metrics.verify.done, 0);

    const job = await run();
    assert.equal(job.stats.queued, 6);
    resetFetchPolicy();
    const after = await loadWeekly(period);
    assert.equal(after.metrics.verify.done, 3, "원문 게재일 확인 3건 → 유효 후보/추천으로 이동");
    assert.equal(after.metrics.verify.failed, 3);
    assert.equal(after.metrics.pending, 3);
    assert.deepEqual(after.metrics.verify.failedByCause, { no_date: 1, site: 1, environment: 1 });
    assert.ok(after.metrics.identityOk, "집계 일치");
    assert.ok(after.metrics.invest.done >= 2 && after.metrics.invest.failed === 3, `투자·증설 완료 ${after.metrics.invest.done} 실패 ${after.metrics.invest.failed}`);
    const ok = await getArticle("v001");
    assert.equal(ok!.verify?.status, "ok");
    assert.match(ok!.publishedAtBasis ?? "", /^원문 메타데이터/);
    assert.ok(ok!.verify?.facts?.some((f) => f.includes("원문")), "제목·원문 대조 기록");
    const gone = await getArticle("v082");
    assert.equal(gone!.verify?.status, "failed"); assert.match(gone!.verify!.reason, /삭제/); assert.equal(gone!.verify!.attempts, 1);
    assert.equal((await getArticle("v092"))!.verify?.cause, "environment");

    // 재실행: 성공 기사는 다시 열지 않고, 방금 실패한 기사는 재시도 대기 시간 전이라 건너뜀 → 사이트 호출 0건
    hits = 0;
    const again = await run();
    assert.equal(again.stats.queued, 0, "중복 검증 없음");
    assert.equal(hits, 0);
  });
  test("시도 한도: 실패 기록을 과거로 돌려 재시도 → 3회째 이후에는 더 이상 자동 재시도하지 않음", async () => {
    for (let round = 2; round <= MAX_ATTEMPTS + 1; round++) {
      const a = (await getArticle("v082"))!;
      a.verify = { ...a.verify!, lastAt: new Date(Date.now() - 48 * 3600_000).toISOString() };
      await saveArticles([a]);
      resetFetchPolicy();
      await run();
    }
    const a = (await getArticle("v082"))!;
    assert.equal(a.verify!.attempts, MAX_ATTEMPTS, "한도에서 멈춤 (무한 재시도 없음)");
  });
});
