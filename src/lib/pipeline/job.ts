// Server-side collection job. State lives in the database, so progress survives browser refreshes,
// and work is processed in time-boxed "slices" that chain themselves (serverless-friendly).
//
// News Discovery → Article Validation → Deduplication → Information Extraction → Opportunity Scoring
// → Database Storage → Dashboard Update
import "server-only";
import { getStore } from "@/lib/db/store";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { getArticles, getJob, getSettings, listArticles, listJobs, listOpportunities, saveArticles, saveJob, saveOpportunities, saveSettings, getOpportunity } from "@/lib/db/repo";
import { searchGdelt, RateLimitError } from "@/lib/news/gdelt";
import { fetchRss } from "@/lib/news/rss";
import { isVerifiedBasis } from "@/lib/news/dates";
import { searchDart } from "@/lib/news/dart";
import { searchEdgar } from "@/lib/news/edgar";
import { searchGnews } from "@/lib/news/gnews";
import { searchGoogleNews } from "@/lib/news/googlenews";
import { QUICK, isDomestic, planQuickQueries, quickScore, selectQuick } from "./quick";
import { planWeeklyQueries, type WeeklyRange } from "@/lib/weekly/plan";
import { weeklyFromAI, weeklyRules, weeklyPreScore } from "@/lib/weekly/classify";
import { planQueries, preScore } from "@/lib/news/queries";
import type { RawArticle } from "@/lib/news/types";
import { classifySource, verifyAndFetch } from "./verify";
import { checkCompetitors, isMarketResearchPR } from "@/lib/weekly/classify";
import { analyzeArticle, aiConfigured } from "./analyze";
import { analyzeForReport, needsAnalysis } from "@/lib/report/factcheck";
import { bulkCandidates, isHaltingError } from "@/lib/report/bulk";
import { analyzeBatch } from "@/lib/report/batch";
import { MAX_ATTEMPTS, verifyArticle, verifyDue } from "@/lib/report/verify";
import { candidateKind } from "@/lib/weekly/curate";
import type { WeeklyRow } from "@/lib/weekly/view";
import { mergeTimings, takeTimings, timed, timingLine } from "@/lib/util/timing";
import { readArticleSource } from "@/lib/report/source";
import { loadWeekly } from "@/lib/weekly/view";
import { applyResume, flushHealth, getResume, isQuarantined, loadHealth, recordHealth, saveResume } from "@/lib/news/health";
import { resolvePeriod } from "@/lib/weekly/period";
const GN_RESOLVES = new Map<string, number>();
import { geminiConfigured } from "@/lib/ai/gemini";
import type { WeeklyReport } from "@/lib/types";
import { findMatch, mergeInto, newOpportunityFrom } from "./cluster";
import { hashId, isHttpUrl, normalizeUrl, domainOf } from "@/lib/util/url";
import { containsAny, jaccard, normalizeTitle } from "@/lib/util/text";
import type { Article, Curation, Job, JobStats, Opportunity, Settings } from "@/lib/types";

const STALE_MS = 10 * 60_000;
const emptyStats = (): JobStats => ({ queriesTotal: 0, queriesDone: 0, found: 0, newArticles: 0, duplicates: 0, filtered: 0, queued: 0, analyzed: 0, newOpportunities: 0, updatedOpportunities: 0, errors: 0 });

function log(job: Job, level: "info" | "warn" | "error", msg: string) {
  job.log.push({ t: new Date().toISOString(), level, msg });
  if (job.log.length > 300) job.log.splice(0, job.log.length - 300);
}

export function isActive(job: Job): boolean {
  if (job.status !== "running") return false;
  const since = Date.now() - new Date(job.heartbeatAt).getTime();
  // quick tests heartbeat every few seconds; a full run can spend longer on one slow source
  return since < (job.mode === "quick" ? 90_000 : STALE_MS);
}

export async function latestJob(): Promise<Job | null> {
  return (await listJobs(1))[0] ?? null;
}

/** Start a new job, or return the running one (prevents duplicate concurrent runs). */
export async function startJob(trigger: Job["trigger"], mode: Job["mode"] = "collect", range: WeeklyRange | null = null, options: Job["options"] = {}): Promise<{ job: Job; created: boolean; resumed: boolean }> {
  const recent = await listJobs(5);
  const running = recent.find((j) => j.status === "running");
  if (running) {
    if (isActive(running)) return { job: running, created: false, resumed: false };
    log(running, "warn", "이전 실행이 응답 없이 중단되어 자동으로 재개합니다.");
    running.heartbeatAt = new Date().toISOString();
    running.lease = null;
    await saveJob(running);
    return { job: running, created: false, resumed: true };
  }
  const settings = await getSettings();
  let queries = mode === "collect" ? planQueries(settings) : mode === "quick" ? planQuickQueries(settings) : mode === "weekly" && range ? planWeeklyQueries(settings, range) : [];
  let resumeNote = "";
  if (mode === "weekly" && range && options?.resume && !range.days?.length) {
    // 이어하기: 지난 실행에서 끝내지 못했거나 실패한 검색부터 (끝난 검색은 건너뜀). 성공한 결과는 이미 저장돼 있다.
    const row = await getResume(range);
    if (row && (row.failed.length || row.pending.length)) {
      const before = queries.length;
      queries = applyResume(queries, row, options.resume);
      resumeNote = ` — ${options.resume === "failed" ? "실패·미완료 소스만" : "이어하기"}: 계획 ${before}건 중 ${queries.length}건 실행 (완료 ${row.done.length}건 건너뜀)`;
    }
  }
  if (mode === "weekly" && !process.env.DART_API_KEY?.trim()) resumeNote += " — DART 공시: DART_API_KEY 미설정으로 건너뜀 (opendart.fss.or.kr 무료 키를 환경변수에 입력하면 활성화)";
  queries = queries.filter((q, i, a) => a.findIndex((x) => x.label === q.label && x.provider === q.provider) === i); // identical labels run once
  const now = new Date().toISOString();
  const job: Job = {
    id: `job_${now.replace(/[-:.TZ]/g, "").slice(0, 14)}_${randomUUID().slice(0, 6)}`,
    trigger,
    mode,
    range,
    status: "running",
    phase: mode === "collect" || mode === "quick" || mode === "weekly" ? "discover" : "analyze",
    deadlineAt: new Date(Date.now() + (mode === "quick" ? QUICK.totalSeconds * 1000 : (options?.scope === "all" || options?.scope === "verify" || (options?.scope === "auto" && options.limit) ? 90 : Math.max(5, settings.maxJobMinutes || 20)) * 60_000)).toISOString(),
    timeLimited: false,
    step: "작업 준비 중",
    failedSources: [],
    quickPool: mode === "quick" ? [] : undefined,
    startedAt: now,
    finishedAt: null,
    heartbeatAt: now,
    stats: { ...emptyStats(), queriesTotal: queries.length },
    queries,
    cursor: 0,
    analyzeQueue: [],
    analyzeIndex: 0,
    newOpportunityIds: [],
    supplementDone: [],
    lease: null,
    log: [],
    error: null,
    slices: 0,
    options,
    haltReason: null,
  };
  const label = mode === "quick" ? `빠른 테스트 시작 — 국내 ${QUICK.perSide}건 + 글로벌 ${QUICK.perSide}건 목표, 검색 ${queries.length}건, 제한시간 ${QUICK.totalSeconds}초 (GDELT는 8초 1회만 시도)`
    : mode === "collect" ? `전체 탐색 시작 — 제한시간 ${Math.max(5, settings.maxJobMinutes || 20)}분, `+`수집 시작 (${trigger === "scheduled" ? "예약 실행" : "수동 실행"}) — 검색 ${queries.length}건 예정`
    : mode === "weekly" ? `주간 업계동향 수집 시작 — ${range?.startDate} ~ ${range?.endDate}${range?.days?.length ? ` (누락 날짜 ${range.days.join(", ")})` : ""}, 검색 ${queries.length}건 예정${resumeNote}`
    : mode === "weekly-analyze" ? `주간 업계동향 보고서용 Gemini 원문 검증 분석 — ${range?.startDate} ~ ${range?.endDate}${options?.retryFailed ? " (실패·원문 부족 기사 재분석 포함)" : ""}` : "규칙 기반 분석 기사 AI 재분석 시작";
  log(job, "info", label);
  if (mode === "reanalyze") {
    const rules = (await listArticles({ sinceDays: 60 })).filter((a) => !a.isDemo && a.analysis?.mode === "rules" && a.status === "analyzed");
    job.analyzeQueue = rules.slice(0, settings.maxAnalyzePerRun).map((a) => a.id);
    job.stats.queued = job.analyzeQueue.length;
  }
  if (mode === "weekly-analyze" && range && options?.scope === "verify") {
    // 검증 대기 해소(Gemini 불필요): 투자·증설 → 그 밖의 유형 순, 같은 유형 안에서는 중요도순. 이미 성공했거나 시도 한도를 넘은 기사, 재시도 대기 중인 기사는 건너뛴다.
    const p = resolvePeriod({ p: "custom", start: range.startDate, end: range.endDate });
    const v = await loadWeekly(p);
    const rowOf = new Map([...v.rows, ...v.extraRows].map((r) => [r.id, r]));
    const pend = (v.curation.pending ?? []).map((x) => ({ x, r: rowOf.get(x.articleId) })).filter((y): y is { x: NonNullable<Curation["pending"]>[number]; r: WeeklyRow } => Boolean(y.r));
    pend.sort((a, b) => Number(candidateKind(b.r) === "invest") - Number(candidateKind(a.r) === "invest") || b.x.score - a.x.score);
    const arts = await getArticles(pend.map((y) => y.x.articleId));
    const due = new Set(arts.filter((a) => verifyDue(a)).map((a) => a.id));
    job.analyzeQueue = pend.map((y) => y.x.articleId).filter((id) => due.has(id)).slice(0, Math.min(500, options.limit ?? 300));
    job.stats.queued = job.analyzeQueue.length;
    log(job, "info", `검증 대기 원문 검증 — 대기 ${pend.length}건 중 대상 ${job.analyzeQueue.length}건 (투자·증설 우선, 이미 검증했거나 시도 ${MAX_ATTEMPTS}회를 넘은 ${pend.length - due.size}건 제외)`);
  } else if (mode === "weekly-analyze" && range) {
    const inRange = (await listArticles({ sinceDays: Math.ceil((Date.now() - new Date(range.start).getTime()) / 86400_000) + 2 }))
      .filter((a) => !a.isDemo && (a.publishedAt ?? a.discoveredAt) >= range.start && (a.publishedAt ?? a.discoveredAt) < range.end);
    // queued articles always; with an AI key, only the most relevant non-AI candidates (protects the API quota).
    // Without a key, rule-based classification is recomputed on read for free, so nothing else needs a job.
    const queued = inRange.filter((a) => a.status === "queued").sort((a, b) => b.preScore - a.preScore);
    // Gemini report analysis only for report candidates: selected items first, then date-verified, most relevant.
    // Articles with a current-version result are reused (free quota); failed / 원문 부족 only when asked.
    const rep = await getStore().get<WeeklyReport>("reports", `${range.startDate}_${range.endDate}`);
    const selected = new Set(Object.entries(rep?.items ?? {}).filter(([, it]) => it.status === "selected").map(([id]) => id));
    const verifiedDate = (a: Article) => isVerifiedBasis(a.publishedAtBasis) && Boolean(a.publishedAt);
    // explicit request (checked articles / 보고서 선정 전체): only those articles; failed ones are retried, completed ones reused
    // scope "auto": selected articles + the top-ranked recommendation candidates (run automatically after collection / 추천 생성)
    const bulk = options?.scope === "all" && geminiConfigured();
    const explicit = bulk ? [] : options?.ids?.length ? options.ids : options?.scope === "selected" ? [...selected] : options?.scope === "auto" ? await autoCandidates(range, settings, selected, options.limit) : null;
    const order = new Map((explicit ?? []).map((id, i) => [id, i]));
    // scope "all": 전체 기사 AI 요약 — 주간 내 모든 기사(중복 제외, 필터 제외 포함)가 대상. 추천·선정·원문 검증과 무관하며, 이미 분석된 기사는 재사용
    const bulkList = bulk ? bulkCandidates(inRange, { start: range.start, end: range.end }, { retryFailed: Boolean(options?.retryFailed), limit: options?.limit, priorityIds: await autoCandidates(range, settings, selected).catch(() => []), selectedIds: selected }) : null;
    const aiCands = !geminiConfigured() ? []
      : bulkList ? bulkList.pending
      : explicit ? (await getArticles(explicit)).filter((a) => (a.status === "analyzed" || (options?.ids?.length && a.status !== "duplicate")) && !a.isDemo && needsAnalysis(a, { retryFailed: options?.scope !== "auto", upgrade: Boolean(options?.ids?.length) })).sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
      : inRange
          .filter((a) => a.status === "analyzed" && needsAnalysis(a, { retryFailed: Boolean(options?.retryFailed) }) && (selected.has(a.id) || (a.weekly?.relevance ?? 0) >= 35))
          .sort((a, b) => Number(selected.has(b.id)) - Number(selected.has(a.id)) || Number(verifiedDate(b)) - Number(verifiedDate(a)) || (b.weekly?.relevance ?? 0) - (a.weekly?.relevance ?? 0))
          .slice(0, Math.max(5, settings.weekly.aiPerRun ?? 30));
    const need = [...(explicit || bulk ? [] : queued.slice(0, settings.weekly.maxAnalyzePerRun)), ...aiCands];
    job.analyzeQueue = need.map((a) => a.id);
    job.stats.queued = job.analyzeQueue.length;
    const reused = inRange.filter((a) => a.report && !needsAnalysis(a, { retryFailed: Boolean(options?.retryFailed) })).length;
    log(job, geminiConfigured() ? "info" : "error", geminiConfigured()
      ? bulkList ? `전체 기사 AI 요약 — 주간 수집 ${bulkList.targets.length}건 중 요약 대상 ${aiCands.length}건${options?.limit ? ` (이번 실행 최대 ${options.limit}건)` : ""} (완료된 ${reused}건은 재사용, 하루 사용량 한도 도달·429 시 저장 후 중단)`
      : `Gemini 원문 검증 분석 대상 ${aiCands.length}건 (이미 분석된 ${reused}건은 재사용 — 무료 사용량 절약)${queued.length ? `, 미분류 ${Math.min(queued.length, settings.weekly.maxAnalyzePerRun)}건 분류` : ""}`
      : "GEMINI_API_KEY가 없어 보고서용 AI 분석을 할 수 없습니다. 규칙 기반 문장은 보고서 요약으로 쓰지 않습니다 (.env.local에 GEMINI_API_KEY 설정 필요).");
  }
  await saveJob(job);
  if (mode === "weekly" || mode === "weekly-analyze" || mode === "quick") return { job, created: true, resumed: false };
  await saveSettings({ ...settings, rotation: (settings.rotation ?? 0) + 1, ...(trigger === "scheduled" ? { lastScheduledRunAt: now } : {}) });
  return { job, created: true, resumed: false };
}

// Cancellation is a separate flag row that only cancelJob writes and the runner only reads, so a runner's
// heartbeat save can never overwrite a cancel request (local file store or Supabase alike).
const cancelFlagId = (jobId: string) => `cancel:${jobId}`;
const isCancelRequested = async (jobId: string) => Boolean(await getStore().get("settings", cancelFlagId(jobId)));

export async function cancelJob(id: string): Promise<Job | null> {
  const job = await getJob(id);
  if (!job || job.status !== "running") return job;
  await getStore().upsert("settings", [{ id: cancelFlagId(id), value: { requestedAt: new Date().toISOString() } } as never]);
  job.status = "cancelled";
  job.finishedAt = new Date().toISOString();
  log(job, "warn", "사용자가 작업을 취소했습니다.");
  await saveJob(job);
  return job;
}

// ------------------------------------------------------------------ discovery

async function runQuery(q: Job["queries"][number], settings: Settings, rangeStart?: string, fast = false): Promise<RawArticle[]> {
  const sinceIso = new Date(Date.now() - (fast ? QUICK.lookbackDays : settings.lookbackDays) * 86400_000).toISOString();
  if (q.provider === "gdelt" && q.query.startsWith("{")) {
    const p = JSON.parse(q.query) as { q: string; start?: string; end?: string; quick?: boolean };
    if (p.quick) return searchGdelt(p.q, { timespanDays: QUICK.lookbackDays, max: 50, englishOnly: true, fast: true });
    return searchGdelt(p.q, { timespanDays: 7, max: 75, englishOnly: true, start: p.start, end: p.end });
  }
  if (q.provider === "gdelt") return searchGdelt(q.query, { timespanDays: settings.lookbackDays, max: 75, englishOnly: settings.englishOnly });
  if (q.provider === "rss") {
    const feed = settings.rssFeeds.find((f) => f.url === q.query);
    return fetchRss(feed?.name ?? q.label, q.query, rangeStart ?? sinceIso, feed?.lang ?? "en", fast);
  }
  if (q.provider === "googlenews") {
    const p = JSON.parse(q.query) as { q: string; lang: "ko" | "en"; startDate?: string; endDate?: string; when?: string; edition?: string };
    return searchGoogleNews(p.q, { lang: p.lang, startDate: p.startDate, endDate: p.endDate, max: 30, fast, when: p.when, edition: p.edition });
  }
  if (q.provider === "dart") { const p = JSON.parse(q.query) as { start: string; end: string; type: "I" | "B" }; return searchDart(p); }
  if (q.provider === "edgar") return searchEdgar(JSON.parse(q.query) as { q: string; theme: string; start: string; end: string });
  if (q.provider === "gnews") return searchGnews(q.query, sinceIso);
  return [];
}

function toArticle(r: RawArticle, job: Job, settings: Settings): Article {
  const urlNormalized = normalizeUrl(r.url);
  const text = `${r.title} ${r.description ?? ""}`;
  const via = r.provider === "googlenews";
  return {
    id: hashId(urlNormalized),
    url: r.url,
    urlNormalized,
    title: r.title,
    sourceName: r.sourceName,
    sourceDomain: r.domain || domainOf(r.url),
    sourceType: via ? classifySource(`https://${r.domain}/`) : classifySource(r.url),
    viaGoogleNews: via,
    language: r.language,
    sourceCountry: r.sourceCountry,
    publishedAt: r.publishedAt,
    publishedAtBasis: r.publishedAtBasis,
    discoveredAt: new Date().toISOString(),
    provider: r.provider,
    query: r.query,
    jobId: job.id,
    isDemo: false,
    status: "queued",
    statusNote: null,
    preScore: Math.max(preScore(r.title, r.description, settings), job.mode === "weekly" ? weeklyPreScore(r.title, r.description) + 1 : -99),
    excerpt: r.description,
    verification: { status: "unchecked", httpStatus: null, finalUrl: null, redirects: 0, checkedAt: null, access: "unknown", note: null },
    analysis: null,
    opportunityId: null,
    duplicateOf: null,
    competitors: checkCompetitors(text, settings).filter((c) => c.confirmed).map((c) => c.name),
    feedback: null,
    feedbackAt: null,
  };
}

async function discoverStep(job: Job, settings: Settings, recentTitles: { id: string; t: string; via?: boolean }[]): Promise<void> {
  const q = job.queries[job.cursor];
  const quick = job.mode === "quick";
  job.step = `검색 중 (${job.cursor + 1}/${job.queries.length}): ${q.label}`;
  let raw: RawArticle[] = [];
  // circuit breaker: if a provider failed 3 times in a row, skip its remaining queries this run
  const fails = (job.providerFailures ??= {});
  const limit = q.provider === "gdelt" ? 2 : 3; // GDELT is slow / rate limited: give up early, Google News & RSS carry the run
  const health = await loadHealth();
  const hkey = q.provider === "rss" ? `rss:${q.query}` : q.provider;
  const paused = q.provider === "rss" ? isQuarantined(health, hkey) : null;
  if (paused) {
    (job.failedSources ??= []).push(`${q.label} — 연속 실패로 보류 중 (${paused.slice(5, 16).replace("T", " ")}까지)`);
    log(job, "warn", `건너뜀: ${q.label} — 최근 연속 실패로 24시간 보류된 소스`);
  } else if ((fails[q.provider] ?? 0) >= limit) {
    (job.failedSources ??= []).push(`${q.label} — ${q.provider} 연속 ${limit}회 실패로 건너뜀`);
    log(job, "warn", `건너뜀: ${q.label} — ${q.provider} 연속 ${limit}회 실패 (이번 실행에서 중단)`);
    // 검색 실패가 누락으로 이어지지 않도록: 건너뛴 GDELT 검색은 같은 검색어의 Google News(영문)로 대체 실행
    if (q.provider === "gdelt" && q.query.startsWith("{") && job.range) {
      const g = JSON.parse(q.query) as { q: string };
      const label = `Google News(GDELT 대체) · ${g.q}`.slice(0, 150);
      if (!job.queries.some((x) => x.label === label)) {
        job.queries.push({ provider: "googlenews", query: JSON.stringify({ q: g.q, lang: "en", startDate: job.range.startDate, endDate: job.range.endDate }), label });
        job.stats.queriesTotal = job.queries.length;
      }
    }
  } else {
    try {
      raw = await runQuery(q, settings, job.range ? new Date(new Date(job.range.start).getTime() - 86400_000).toISOString() : undefined, quick);
      fails[q.provider] = 0;
      recordHealth(health, hkey, true, raw.length);
      log(job, "info", `검색 완료: ${q.label} → ${raw.length}건`);
    } catch (e) {
      job.stats.errors++;
      fails[q.provider] = (fails[q.provider] ?? 0) + 1; // 429 / timeouts count too — otherwise 20 min are burnt on retries
      recordHealth(health, hkey, false, 0, e instanceof Error ? e.message : String(e));
      const c = (e as { cause?: { code?: string; message?: string } })?.cause;
      const cause = c ? c.code || c.message || String(c) : null;
      const raw0 = `${e instanceof Error ? e.message : e} ${cause ?? ""}`;
      const reason = e instanceof RateLimitError ? "호출 제한(429)"
        : /abort|timeout|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/i.test(raw0) ? "응답 시간 초과"
        : /ENOTFOUND|EAI_AGAIN/i.test(raw0) ? "주소 확인 실패(DNS)"
        : /fetch failed|ECONNRESET|ECONNREFUSED|socket/i.test(raw0) ? `연결 실패(네트워크)${cause ? ` · ${cause}` : ""}`
        : /HTTP (\d+)/.test(raw0) ? `서버 오류 ${raw0.match(/HTTP (\d+)/)![0]}`
        : (e instanceof Error ? e.message : String(e)).slice(0, 60);
      (job.failedSources ??= []).push(`${q.label} — ${reason}`);
      log(job, "error", `검색 실패: ${q.label} — ${e instanceof Error ? e.message : String(e)}${cause ? ` (${cause})` : ""}`.slice(0, 400));
    }
  }
  job.cursor++;
  job.stats.queriesDone = job.cursor;
  job.stats.found += raw.length;
  const candidates = raw.filter((r) => isHttpUrl(r.url)).map((r) => toArticle(r, job, settings));
  // de-duplicate within the batch
  const uniq = new Map<string, Article>();
  for (const c of candidates) if (!uniq.has(c.id)) uniq.set(c.id, c);
  const existingRows = await getArticles([...uniq.keys()]);
  const existing = new Set(existingRows.map((a) => a.id));
  if (quick) {
    // quick test: hold candidates in the job; only the selected ≤20 are stored (no duplicates)
    const pool = (job.quickPool ??= []);
    const since = new Date(Date.now() - QUICK.lookbackDays * 86400_000).toISOString();
    for (const a of uniq.values()) {
      const nt = normalizeTitle(a.title);
      const dupTitle = recentTitles.some((x) => x.t === nt || (nt.length > 20 && jaccard(x.t, nt) >= 0.85));
      if (existing.has(a.id) || dupTitle || pool.some((p) => normalizeUrl(p.url) === a.urlNormalized)) { job.stats.duplicates++; continue; }
      if (a.publishedAt && a.publishedAt < since) continue;
      const r = raw.find((x) => normalizeUrl(x.url) === a.urlNormalized)!;
      pool.push({ url: r.url, title: r.title, sourceName: r.sourceName, domain: r.domain || a.sourceDomain, publishedAt: r.publishedAt, publishedAtBasis: r.publishedAtBasis, language: r.language, sourceCountry: r.sourceCountry, description: r.description, provider: r.provider, query: r.query, score: quickScore(r.title, r.description), domestic: isDomestic({ title: r.title, language: r.language, domain: r.domain || a.sourceDomain }) });
      recentTitles.push({ id: a.id, t: nt, via: Boolean(a.viaGoogleNews) });
    }
    if (pool.length > 400) pool.sort((x, y) => y.score - x.score).splice(400);
    return;
  }
  const toSave: Article[] = [];
  if (job.mode === "weekly") {
    // articles dropped earlier by the opportunity-only pre-filter may still matter for the weekly report
    for (const old of existingRows) {
      if (old.status === "filtered" && !old.isDemo && weeklyPreScore(old.title, old.excerpt) >= 2) {
        old.status = "queued";
        old.statusNote = "주간 업계동향 기준으로 재검토 대상";
        old.preScore = Math.max(old.preScore, weeklyPreScore(old.title, old.excerpt) + 1);
        toSave.push(old);
        job.stats.queued++;
      }
    }
  }
  for (const a of uniq.values()) {
    if (existing.has(a.id)) {
      job.stats.duplicates++;
      continue; // already stored & analysed — never re-call AI for it
    }
    if (job.range && a.publishedAt && a.publishedAt < new Date(new Date(job.range.start).getTime() - 86400_000).toISOString()) {
      continue; // older than the requested period (RSS feeds return their latest items regardless of date)
    }
    const nt = normalizeTitle(a.title);
    const dup = recentTitles.find((x) => x.t === nt || (nt.length > 20 && jaccard(x.t, nt) >= 0.85));
    if (dup && dup.via && !a.viaGoogleNews) {
      // prefer the direct publisher link over an earlier Google News redirect copy
      const [old] = await getArticles([dup.id]);
      if (old && (old.status === "queued" || old.status === "filtered")) {
        old.status = "duplicate";
        old.duplicateOf = a.id;
        old.statusNote = "동일 기사의 발행 매체 직접 링크로 대체됨";
        toSave.push(old);
        dup.id = a.id;
        dup.via = false;
      }
    }
    if (dup && dup.id !== a.id) {
      a.status = "duplicate";
      a.duplicateOf = dup.id;
      a.statusNote = "동일 제목 기사(재배포/신디케이션) — 분석 생략";
      job.stats.duplicates++;
    } else if (a.preScore < 3 && !a.competitors.length && !(job.mode === "weekly" && weeklyPreScore(a.title, a.excerpt) >= 2)) {
      a.status = "filtered";
      a.statusNote = `사전 관련성 필터 미통과 (점수 ${a.preScore})`;
      job.stats.filtered++;
    } else {
      job.stats.queued++;
    }
    if (!dup) recentTitles.push({ id: a.id, t: nt, via: Boolean(a.viaGoogleNews) });
    job.stats.newArticles++;
    toSave.push(a);
  }
  await saveArticles(toSave);
}

/** Pick which queued articles get analysed this run: score-ranked, with per-country / per-domain caps for balance. */
async function buildWeeklyQueue(job: Job, settings: Settings) {
  const r = job.range!;
  const from = new Date(new Date(r.start).getTime() - 86400_000).toISOString();
  const queued = (await listArticles({ sinceDays: Math.ceil((Date.now() - new Date(from).getTime()) / 86400_000) + 2 }))
    .filter((a) => a.status === "queued" && !a.isDemo && (!a.publishedAt || a.publishedAt >= from));
  // in-period first, direct publisher links before Google News copies, then by pre-score
  const inPeriod = (a: Article) => (a.publishedAt ?? a.discoveredAt) >= r.start && (a.publishedAt ?? a.discoveredAt) < r.end;
  queued.sort((a, b) => Number(inPeriod(b)) - Number(inPeriod(a)) || Number(Boolean(a.viaGoogleNews)) - Number(Boolean(b.viaGoogleNews)) || b.preScore - a.preScore);
  const perDomain = new Map<string, number>();
  const picked: string[] = [];
  for (const a of queued) {
    if (picked.length >= settings.weekly.maxAnalyzePerRun) break;
    if ((perDomain.get(a.sourceDomain) ?? 0) >= 40) continue;
    perDomain.set(a.sourceDomain, (perDomain.get(a.sourceDomain) ?? 0) + 1);
    picked.push(a.id);
  }
  job.analyzeQueue = picked;
  job.analyzeIndex = 0;
  log(job, "info", `분석 대상 ${picked.length}건 선정 (대기 ${queued.length}건 중)${aiConfigured() ? " — AI 분석" : " — AI 미연결: 규칙 기반 분류"}`);
}

async function buildAnalyzeQueue(job: Job, settings: Settings) {
  if (job.mode === "weekly" && job.range) return buildWeeklyQueue(job, settings);
  const queued = (await listArticles({ sinceDays: Math.max(14, settings.lookbackDays + 7) })).filter((a) => a.status === "queued" && !a.isDemo);
  queued.sort((a, b) => b.preScore - a.preScore || (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""));
  const perCountry = new Map<string, number>();
  const perDomain = new Map<string, number>();
  const picked: string[] = [];
  for (const a of queued) {
    if (picked.length >= settings.maxAnalyzePerRun) break;
    const country = settings.countries.find((c) => containsAny(a.title, [c.name, ...c.aliases]).length)?.name ?? "?";
    if (country !== "?" && (perCountry.get(country) ?? 0) >= settings.maxPerCountryPerRun) continue;
    if ((perDomain.get(a.sourceDomain) ?? 0) >= 4) continue;
    perCountry.set(country, (perCountry.get(country) ?? 0) + 1);
    perDomain.set(a.sourceDomain, (perDomain.get(a.sourceDomain) ?? 0) + 1);
    picked.push(a.id);
  }
  job.analyzeQueue = picked;
  job.analyzeIndex = 0;
  log(job, "info", `AI 분석 대상 ${picked.length}건 선정 (대기 ${queued.length}건 중, 국가/매체 균형 적용)`);
}

// ------------------------------------------------------------------ analysis


/** 요약 재실행 정책: 이미 현재 기준으로 분석된 기사는 (다른 작업이 먼저 끝냈더라도) 다시 호출하지 않는다. */
function retryPolicy(o: Job["options"]): { retryFailed: boolean; upgrade: boolean } {
  const explicit = Boolean(o?.ids?.length) || o?.scope === "selected" || o?.scope === "auto";
  return { retryFailed: o?.scope === "all" ? Boolean(o.retryFailed) : explicit ? o?.scope !== "auto" : Boolean(o?.retryFailed), upgrade: Boolean(o?.ids?.length) };
}

async function processReportChunk(job: Job, ids: string[], settings: Settings) {
  const pol = retryPolicy(job.options);
  const open = (a: Article) => !a.isDemo && a.status !== "duplicate" && (a.status === "analyzed" || job.options?.scope === "all" || Boolean(job.options?.ids?.length));
  const arts = (await getArticles(ids)).filter((a) => open(a) && needsAnalysis(a, pol));
  if (!arts.length) return;
  const out = await analyzeBatch(arts, settings, { onStage: (st) => { job.step = `${st} — 전체 ${Math.min(job.analyzeIndex + ids.length, job.analyzeQueue.length)}/${job.analyzeQueue.length}`; } });
  const saved: Article[] = [];
  for (const a of arts) {
    const r = out.results.get(a.id);
    if (!r) continue; // 한도·인증 오류로 처리하지 못한 기사: 저장하지 않음 (미분석 상태 유지)
    a.report = r;
    saved.push(a);
    if (r.status === "failed") { job.stats.errors++; log(job, "warn", `AI 분석 실패: ${a.title.slice(0, 60)} — ${r.error?.message ?? ""}`); }
    else job.stats.analyzed++;
  }
  if (saved.length) await timed("db_save", () => saveArticles(saved));
  const ok = saved.filter((a) => a.report!.status !== "failed").length;
  const st = out.stats;
  log(job, "info", `${arts.length}건 처리: 저장 ${saved.length}건(성공 ${ok}·실패 ${saved.length - ok}) · Gemini 호출 ${st.calls}회(배치 ${st.batchCalls}·개별 ${st.singles}) · 원문 ${(st.sourceMs / 1000).toFixed(1)}초 · Gemini ${(st.geminiMs / 1000).toFixed(1)}초`);
  job.timings = mergeTimings(job.timings, takeTimings());
  if (out.halt) job.haltReason = `${out.halt.message} — 나머지 기사는 분석하지 않고 저장 후 중단했습니다 (완료된 요약은 유지, '이어서 요약'으로 재개).`;
}

async function processArticle(job: Job, id: string, settings: Settings, ctx: { opps: Opportunity[]; articles: Article[] }) {
  const [article] = await getArticles([id]);
  if (!article || (article.status !== "queued" && (job.mode === "collect" || job.mode === "weekly" || job.mode === "quick"))) return;
  try {
    if (job.mode === "weekly-analyze" && job.options?.scope === "verify") {
      const before = article.publishedAt;
      const o = await verifyArticle(article);
      await saveArticles([article]);
      if (o.status === "failed") job.stats.errors++; else job.stats.analyzed++;
      log(job, o.status === "failed" ? "warn" : "info", `${o.status === "ok" ? "게재일 확인" : o.status === "partial" ? "원문 열림·날짜 불명" : "검증 실패"}: ${article.title.slice(0, 50)} — ${o.reason}${o.dateConfirmed && before !== article.publishedAt ? ` (${before?.slice(0, 10)} → ${article.publishedAt?.slice(0, 10)})` : ""}`);
      return;
    }
    if (job.mode === "weekly-analyze" && (article.status === "analyzed" || job.options?.scope === "all" || Boolean(job.options?.ids?.length)) && article.status !== "duplicate" && geminiConfigured()) {
      if (job.haltReason) return;
      const r = await analyzeForReport(article, settings);
      const label = article.title.slice(0, 60);
      if (r.status === "failed" && isHaltingError(r.error?.kind)) {
        // 한도·인증 오류: 실패로 기록하지 않고(미분석 상태 유지) 작업만 중단 → 다음 실행에서 이어서 처리
        job.haltReason = `${r.error?.message ?? "Gemini 오류"} — 나머지 기사는 분석하지 않고 저장 후 중단했습니다 (완료된 요약은 유지, '이어서 요약'으로 재개).`;
        log(job, "warn", `중단: ${label}`);
        return;
      }
      article.report = r;
      await saveArticles([article]);
      if (r.status === "failed") {
        job.stats.errors++;
        log(job, "warn", `AI 분석 실패: ${label} — ${r.error?.message ?? ""}`);
      } else {
        job.stats.analyzed++;
        log(job, "info", `${r.status === "done" ? "분석 완료" : r.status === "needs_review" ? "검토 필요" : "원문 부족"} [${r.sourceLevel === "body" ? "본문" : r.sourceLevel === "excerpt" ? "발췌" : "제목"}]: ${label}${r.reviewReasons.length ? ` — ${r.reviewReasons.slice(0, 2).join("; ")}` : ""}`);
      }
      return;
    }
    if (job.mode === "weekly-analyze" && article.status === "analyzed") {
      // no AI: (re)classify for the weekly report from stored data only — no network, no cost
      const opp = article.opportunityId ? ctx.opps.find((o) => o.id === article.opportunityId) ?? null : null;
      article.weekly = weeklyRules(article, settings, opp);
      article.competitors = article.weekly.competitorChecks.filter((c) => c.confirmed).map((c) => c.name);
      job.stats.analyzed++;
      await saveArticles([article]);
      return;
    }
    // Google News links: try to restore the publisher URL (capped per job — Google may answer with a captcha)
    let restored: Awaited<ReturnType<typeof verifyAndFetch>> | null = null;
    if (article.viaGoogleNews && (GN_RESOLVES.get(job.id) ?? 0) < 20) {
      GN_RESOLVES.set(job.id, (GN_RESOLVES.get(job.id) ?? 0) + 1);
      const r = await readArticleSource(article).catch(() => null);
      if (r?.page) restored = r.page;
    }
    const page: Awaited<ReturnType<typeof verifyAndFetch>> = restored ?? (article.viaGoogleNews
      ? {
          verification: { status: "needs_check", httpStatus: null, finalUrl: null, redirects: 0, checkedAt: new Date().toISOString(), access: "unknown", note: "Google News 경유 링크 — 브라우저에서 원문으로 이동, 원문 URL·발행일 자동 확인 불가" },
          title: null, siteName: null, description: null, text: null, publishedAt: null, publishedAtBasis: null,
        }
      : await verifyAndFetch(article.url, job.mode === "quick" ? 8000 : 15000));
    article.verification = page.verification;
    if (page.publishedAt) {
      article.publishedAt = page.publishedAt;
      article.publishedAtBasis = `원문 메타데이터 (${page.publishedAtBasis})`;
    }
    if (page.siteName && article.provider === "gdelt") article.sourceName = page.siteName;
    article.excerpt = page.description || article.excerpt || (page.text ? page.text.slice(0, 500) : null);

    const pre = classifySource(page.verification.finalUrl || article.url);
    const { analysis, warning, weeklyAI } = await analyzeArticle(
      { title: article.title, url: article.url, sourceName: article.sourceName, sourceType: pre, publishedAt: article.publishedAt, sourceCountry: article.sourceCountry, description: page.description || article.excerpt, text: page.text },
      settings,
    );
    if (warning) {
      job.stats.errors++;
      log(job, "warn", `${article.title.slice(0, 70)} — ${warning}`);
    }
    article.analysis = analysis;
    article.sourceType = classifySource(page.verification.finalUrl || article.url, analysis.company) === "Official Company Press Release" ? "Official Company Press Release" : analysis.sourceType || pre;
    const compNames = new Set(article.competitors);
    for (const m of analysis.competitorsMentioned) {
      const hit = settings.competitors.find((c) => [c.name, ...c.aliases].some((x) => x.toLowerCase() === m.toLowerCase() || m.toLowerCase().includes(x.toLowerCase())));
      if (hit) compNames.add(hit.name);
    }
    article.competitors = [...compNames].filter((n) => checkCompetitors(`${article.title}\n${article.excerpt ?? ""}\n${page.text ?? ""}`, settings).some((c) => c.name === n && c.confirmed) || analysis.mode === "ai");
    article.status = "analyzed";
    article.statusNote = null;
    job.stats.analyzed++;

    // An opportunity must be backed by a source that actually resolves
    const linkOk = article.verification.status !== "broken";
    const prSpam = isMarketResearchPR(article.title, article.sourceDomain, article.sourceName); // paid market-research releases are not projects
    const eligible = linkOk && !prSpam && (analysis.category === "opportunity" || (analysis.category === "competitor" && analysis.scoreBreakdown.investment_signal.score >= 15));
    if (!linkOk) article.statusNote = "원문 링크 확인 불가 — 수주기회로 등록하지 않음";
    if (eligible) {
      const existing = article.opportunityId ? ctx.opps.find((o) => o.id === article.opportunityId) : null;
      const match = existing ?? findMatch(article, ctx.opps, ctx.articles);
      ctx.articles.push(article);
      if (match) {
        mergeInto(match, article, ctx.articles, settings);
        article.opportunityId = match.id;
        await saveOpportunities([match]);
        job.stats.updatedOpportunities++;
        log(job, "info", `기존 프로젝트에 근거 추가: ${match.company} — ${match.projectName}`);
      } else if (analysis.category === "opportunity") {
        const o = newOpportunityFrom(article, settings);
        ctx.opps.push(o);
        article.opportunityId = o.id;
        await saveOpportunities([o]);
        job.stats.newOpportunities++;
        job.newOpportunityIds.push(o.id);
        log(job, "info", `신규 수주기회 [${o.priority} ${o.score}] ${o.company} — ${o.projectName} (${o.country})`);
      }
    }
    // weekly market-intelligence classification (separate Industry Relevance Score)
    const opp = article.opportunityId ? ctx.opps.find((o) => o.id === article.opportunityId) ?? null : null;
    article.weekly = weeklyAI ? weeklyFromAI(article, weeklyAI, settings, opp) : weeklyRules(article, settings, opp, page.text);
    if (weeklyAI) {
      const confirmed = article.weekly.competitorChecks.filter((c) => c.confirmed).map((c) => settings.competitors.find((x) => [x.name, ...x.aliases].some((n) => n.toLowerCase() === c.name.toLowerCase() || c.name.toLowerCase().includes(n.toLowerCase())))?.name).filter((x): x is string => Boolean(x));
      article.competitors = [...new Set(confirmed)];
    } else {
      article.competitors = article.weekly.competitorChecks.filter((c) => c.confirmed).map((c) => c.name);
    }
    await saveArticles([article]);
  } catch (e) {
    job.stats.errors++;
    article.status = "error";
    article.statusNote = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    await saveArticles([article]);
    log(job, "error", `분석 오류: ${article.title.slice(0, 80)} — ${article.statusNote}`);
  }
}

// ------------------------------------------------------------------ supplement (paywalled-only opportunities)

async function supplementStep(job: Job, settings: Settings, oppId: string, ctx: { opps: Opportunity[]; articles: Article[] }) {
  job.supplementDone.push(oppId);
  const o = await getOpportunity(oppId);
  if (!o || o.priority === "GENERAL" || (o.hasFreeSource && o.verifiedSourceCount > 0) || /^unknown$/i.test(o.company)) return;
  try {
    const name = o.company.replace(/"/g, "");
    const raw = await searchGdelt(`"${name}" (plant OR factory OR facility OR warehouse OR "distribution center")`, { timespanDays: 30, max: 25, englishOnly: settings.englishOnly });
    const cand = raw.filter((r) => r.title.toLowerCase().includes(name.toLowerCase().split(" ")[0])).map((r) => toArticle(r, job, settings));
    const existing = new Set((await getArticles(cand.map((c) => c.id))).map((a) => a.id));
    const fresh = cand.filter((c) => !existing.has(c.id)).slice(0, 2);
    if (!fresh.length) return;
    for (const f of fresh) f.opportunityId = null;
    await saveArticles(fresh);
    log(job, "info", `유료 기사만 있는 프로젝트(${o.company}) — 무료/공식 출처 추가 탐색 ${fresh.length}건`);
    for (const f of fresh) await processArticle(job, f.id, settings, ctx);
  } catch (e) {
    log(job, "warn", `추가 출처 탐색 실패 (${o.company}): ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
}

/** Weekly: for important paywalled articles, look for a free/official article on the same story. */
/** Selected + top-ranked candidates of the week (curation is recomputed so new articles are included). */
async function autoCandidates(range: NonNullable<Job["range"]>, settings: Settings, selected: Set<string>, limit?: number): Promise<string[]> {
  const p = resolvePeriod({ p: "custom", start: range.startDate, end: range.endDate });
  const rep = await getStore().get<WeeklyReport>("reports", `${range.startDate}_${range.endDate}`);
  if (rep?.curation) { rep.curation = null; await getStore().upsert("reports", [rep]); }
  let v = await loadWeekly(p);
  // step 1 (no Gemini): confirm publisher URL + publication date of high-priority candidates whose date is only a search date
  // 게재일이 검색일뿐인 상위 후보 전체(최대 80건, 점수 순)를 4건씩 병렬로 확인 — 같은 사이트는 source.ts 가 순차·간격 유지, 시간 상한 4분
  const check = (v.curation.dateCheck ?? []).slice(0, 25); // 대량 확인은 verify 작업(재개 가능)이 맡고, 여기서는 요청이 길어지지 않게 25건만
  if (check.length) {
    const arts = await getArticles(check);
    let blocked = 0;
    const until = Date.now() + 240_000;
    let next = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (next < arts.length && blocked < 2 && Date.now() < until) { // Google answers with a captcha: stop instead of hammering it
        const a = arts[next++];
        const r = await readArticleSource(a, { searchAlternatives: false }).catch(() => null);
        if (r && r.trace.bodyStatus === "google_blocked") blocked++;
      }
    }));
    await saveArticles(arts);
    const rep2 = await getStore().get<WeeklyReport>("reports", `${range.startDate}_${range.endDate}`);
    if (rep2?.curation) { rep2.curation = null; await getStore().upsert("reports", [rep2]); }
    v = await loadWeekly(p);
  }
  // 요약·검증 순서: 보고서 선정 → AI 추천/유효 후보(중요도순) → 검증 대기. 한 번에 처리하는 양(limit, 기본 aiPerRun)만 API 보호용으로 제한하고, 나머지는 '이어서'로 계속 처리한다
  const order = [...new Set([...selected, ...(v.curation.ranked ?? []), ...(v.curation.pending ?? []).map((x) => x.articleId)])];
  return order.slice(0, limit ?? Math.max(10, settings.weekly.aiPerRun ?? 30));
}

async function weeklyAlternatives(job: Job, settings: Settings, ctx: { opps: Opportunity[]; articles: Article[] }) {
  const r = job.range!;
  const arts = (await listArticles({ sinceDays: Math.ceil((Date.now() - new Date(r.start).getTime()) / 86400_000) + 2 }))
    .filter((a) => a.status === "analyzed" && !a.isDemo && a.verification.access === "paywall" && !a.altSearchedAt && (a.weekly?.relevance ?? 0) >= 50)
    .slice(0, 5);
  for (const a of arts) {
    const words = a.title.replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((w) => w.length > 2).slice(0, 7).join(" ");
    try {
      const day = (a.publishedAt ?? r.start).slice(0, 10);
      const lang = /[가-힣]/.test(a.title) ? "ko" : "en";
      const res = await searchGoogleNews(words, { lang, startDate: day, endDate: day, max: 15 });
      const cands = res.map((x) => toArticle(x, job, settings)).filter((c) => c.sourceDomain !== a.sourceDomain && jaccard(normalizeTitle(c.title), normalizeTitle(a.title)) >= 0.3);
      const exist = new Set((await getArticles(cands.map((c) => c.id))).map((x) => x.id));
      const fresh = cands.filter((c) => !exist.has(c.id)).slice(0, 2);
      if (fresh.length) {
        await saveArticles(fresh);
        for (const f of fresh) await processArticle(job, f.id, settings, ctx);
      }
      a.altSearchedAt = new Date().toISOString();
      a.altSourceIds = [...cands.filter((c) => exist.has(c.id)).map((c) => c.id), ...fresh.map((f) => f.id)];
      await saveArticles([a]);
      log(job, "info", `유료 기사 대체 출처 탐색: ${a.title.slice(0, 50)} → ${a.altSourceIds.length ? `${a.altSourceIds.length}건 발견` : "무료 대체 출처 없음"}`);
    } catch (e) {
      log(job, "warn", `대체 출처 탐색 실패: ${a.title.slice(0, 50)} — ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

// ------------------------------------------------------------------ slice runner

const inProcess = new Set<string>();

/** Runs the job until done or until the time budget is used. Returns true when finished. */
export async function runJobSlice(jobId: string, budgetMs: number): Promise<boolean> {
  if (inProcess.has(jobId)) return false;
  inProcess.add(jobId);
  const owner = randomUUID();
  const job = await getJob(jobId);
  // effective deadline = this slice's budget, capped by the job's overall time limit
  const jobLimit = job?.deadlineAt ? new Date(job.deadlineAt).getTime() : Infinity;
  const deadline = Math.min(Date.now() + budgetMs, jobLimit);
  const quick = job?.mode === "quick";
  const overLimit = () => Date.now() >= jobLimit;
  try {
    if (!job || job.status !== "running") return true;
    if (await isCancelRequested(jobId)) {
      job.status = "cancelled";
      job.finishedAt = job.finishedAt ?? new Date().toISOString();
      await saveJob(job);
      return true;
    }
    if (job.lease && job.lease.until > new Date().toISOString() && job.lease.owner !== owner) return false;
    job.lease = { owner, until: new Date(Date.now() + budgetMs + 60_000).toISOString() };
    job.slices++;
    await saveJob(job);

    const settings = await getSettings();
    const beat = async () => {
      job!.heartbeatAt = new Date().toISOString();
      if (await isCancelRequested(jobId)) {
        job!.status = "cancelled";
        job!.finishedAt = job!.finishedAt ?? new Date().toISOString();
        job!.lease = null;
        if (!job!.log.some((l) => l.msg.startsWith("사용자가 작업을 취소"))) log(job!, "warn", "사용자가 작업을 취소했습니다.");
        await saveJob(job!);
        throw new CancelledError();
      }
      await saveJob(job!);
    };

    if (job.phase === "discover") {
      const recent = await listArticles({ sinceDays: job.range ? Math.ceil((Date.now() - new Date(job.range.start).getTime()) / 86400_000) + 14 : 14 });
      const recentTitles = recent.map((a) => ({ id: a.id, t: normalizeTitle(a.title), via: Boolean(a.viaGoogleNews) }));
      const discoverEnd = quick ? new Date(job.startedAt).getTime() + QUICK.discoverSeconds * 1000 : deadline;
      while (job.cursor < job.queries.length && Date.now() < Math.min(deadline, discoverEnd)) {
        await discoverStep(job, settings, recentTitles);
        await beat();
      }
      const discoverCut = job.cursor < job.queries.length && (overLimit() || (quick && Date.now() >= discoverEnd));
      if (discoverCut) log(job, "warn", `검색 제한시간 도달 — 남은 검색 ${job.queries.length - job.cursor}건은 건너뛰고 지금까지 수집한 결과로 진행합니다.`);
      if (job.cursor >= job.queries.length || discoverCut) {
        await flushHealth().catch(() => {});
        if (job.mode === "weekly" && job.range && !job.range.days?.length) {
          const failedLabels = new Set((job.failedSources ?? []).map((x) => x.split(" — ")[0]!));
          const row = await saveResume(job.range, job.queries, job.cursor, failedLabels).catch(() => null);
          if (row && (row.failed.length || row.pending.length)) log(job, "info", `이어하기 저장: 완료 ${row.done.length}건 · 실패 ${row.failed.length}건 · 미실행 ${row.pending.length}건 — '이어서 수집' 또는 '실패 소스만 재실행'으로 계속할 수 있습니다.`);
        }
        if (quick) {
          job.step = "수집 기사 선별 중";
          const pool = job.quickPool ?? [];
          const stored = (await listArticles({ sinceDays: 14 })).filter((a) => !a.isDemo && a.status === "analyzed").map((a) => a.title);
          const picked = selectQuick(pool, stored);
          const arts = picked.map((c) => toArticle({ ...c } as RawArticle, job!, settings));
          for (const a of arts) a.statusNote = "빠른 테스트 수집";
          await saveArticles(arts);
          job.stats.newArticles = arts.length;
          job.stats.queued = arts.length;
          job.stats.filtered = Math.max(0, pool.length - arts.length);
          job.analyzeQueue = arts.map((a) => a.id);
          job.analyzeIndex = 0;
          const dom = picked.filter((c) => c.domestic).length;
          log(job, "info", `후보 ${pool.length}건 중 투자·설비 신호 기준 ${arts.length}건 선정 (국내 ${dom} · 글로벌 ${arts.length - dom}) — 나머지는 저장하지 않음`);
          job.quickPool = [];
        } else if (overLimit()) {
          job.timeLimited = true;
          job.phase = "done";
        } else {
          await buildAnalyzeQueue(job, settings);
        }
        if (job.phase !== "done") job.phase = "analyze";
        await beat();
      }
    }

    if (job.phase === "analyze") {
      const ctx = { opps: await listOpportunities(), articles: (await listArticles({ sinceDays: 400 })).filter((a) => a.opportunityId) };
      // Gemini free tier: one report analysis at a time (calls are also paced inside the client)
      // 보고서 분석(Gemini): 10건 단위 묶음 — 원문은 병렬로 읽고, Gemini는 기사 여러 건을 한 번에 요약 (src/lib/report/batch.ts)
      const reportMode = job.mode === "weekly-analyze" && geminiConfigured() && job.options?.scope !== "verify";
      // 서버리스(Vercel 무료: 요청당 최대 300초)에서는 작은 묶음(5건)으로 나누고, 새 묶음은 남은 시간이 충분할 때만 시작한다 (남은 기사는 다음 조각에서 이어서 처리)
      const serverless = Boolean(process.env.VERCEL);
      const smallHost = serverless || Boolean(process.env.RENDER); // 메모리 512MB 수준(Render 무료)도 작은 묶음
      const CONCURRENCY = reportMode ? Math.max(smallHost ? 3 : 5, Math.min(20, Number(process.env.BULK_CHUNK) || (smallHost ? 5 : 10))) : quick || job.options?.scope === "verify" ? 4 : 3;
      const margin = quick ? 3_000 : reportMode && serverless ? 100_000 : 20_000;
      while (job.analyzeIndex < job.analyzeQueue.length && Date.now() < deadline - margin && !job.haltReason) {
        const batch = job.analyzeQueue.slice(job.analyzeIndex, job.analyzeIndex + CONCURRENCY);
        job.step = `원문 확인·분석 중 (${Math.min(job.analyzeIndex + batch.length, job.analyzeQueue.length)}/${job.analyzeQueue.length})`;
        await saveJob(job);
        // sequential merge step inside processArticle keeps clustering consistent; fetch+AI run in parallel
        if (reportMode) await processReportChunk(job, batch, settings);
        else await Promise.all(batch.map((id) => processArticle(job!, id, settings, ctx)));
        job.analyzeIndex += batch.length;
        await beat();
      }
      if (job.haltReason) {
        log(job, "error", job.haltReason);
        job.phase = "done";
        await beat();
      } else if (job.analyzeIndex < job.analyzeQueue.length && overLimit()) {
        job.timeLimited = true;
        log(job, "warn", `전체 제한시간 도달 — 분석하지 못한 ${job.analyzeQueue.length - job.analyzeIndex}건은 '분석 대기'로 저장되어 다음 실행에서 이어서 처리됩니다.`);
        job.phase = "done";
        await beat();
      } else if (job.analyzeIndex >= job.analyzeQueue.length) {
        job.phase = job.mode === "collect" || job.mode === "weekly" ? "supplement" : "done";
        await beat();
      }
    }

    if (job.phase === "supplement") {
      const ctx = { opps: await listOpportunities(), articles: (await listArticles({ sinceDays: 400 })).filter((a) => a.opportunityId) };
      const todo = job.newOpportunityIds.filter((id) => !job!.supplementDone.includes(id)).slice(0, 5 - job.supplementDone.length);
      for (const id of todo) {
        if (Date.now() > deadline - 30_000) break;
        await supplementStep(job, settings, id, ctx);
        await beat();
      }
      const remaining = job.newOpportunityIds.filter((id) => !job!.supplementDone.includes(id));
      if ((!remaining.length || job.supplementDone.length >= 5) && job.mode === "weekly" && Date.now() < deadline - 60_000) {
        await weeklyAlternatives(job, settings, ctx);
      }
      if (!remaining.length || job.supplementDone.length >= 5 || overLimit()) job.phase = "done";
    }

    if (job.phase === "done") {
      if (job.timings) log(job, "info", `단계별 소요시간 — ${timingLine(job.timings)}`);
      job.status = job.stats.errors > 0 ? "completed_with_errors" : "completed";
      if (job.mode === "weekly-analyze" && job.range) {
        // new Gemini results → the saved recommendation is recomputed on the next page load
        const rep = await getStore().get<WeeklyReport>("reports", `${job.range.startDate}_${job.range.endDate}`);
        if (rep?.curation) { rep.curation = null; rep.updatedAt = new Date().toISOString(); await getStore().upsert("reports", [rep]); }
      }
      job.finishedAt = new Date().toISOString();
      job.lease = null;
      job.step = job.timeLimited ? "제한시간 도달 — 수집된 결과까지 저장하고 종료" : "완료";
      const secs = Math.round((Date.now() - new Date(job.startedAt).getTime()) / 1000);
      log(job, "info", `${job.timeLimited ? "제한시간 종료" : "완료"} (${Math.floor(secs / 60)}분 ${secs % 60}초) — 신규 기사 ${job.stats.newArticles}, 중복 ${job.stats.duplicates}, 분석 ${job.stats.analyzed}, 신규 수주기회 ${job.stats.newOpportunities}, 오류 ${job.stats.errors}`);
      await saveJob(job);
      return true;
    }
    job.lease = null;
    await saveJob(job);
    return false;
  } catch (e) {
    if (e instanceof CancelledError) return true;
    if (job) {
      job.status = "failed";
      job.error = e instanceof Error ? e.message : String(e);
      job.finishedAt = new Date().toISOString();
      job.lease = null;
      log(job, "error", `작업 실패: ${job.error}`);
      await saveJob(job);
    }
    return true;
  } finally {
    inProcess.delete(jobId);
  }
}

class CancelledError extends Error {}

export function sliceBudgetMs(): number {
  const env = Number(process.env.JOB_SLICE_SECONDS);
  if (Number.isFinite(env) && env > 0) return env * 1000;
  return process.env.VERCEL ? 240_000 : 1_800_000;
}

const PROCESS_SECRET = randomBytes(24).toString("hex");
/** Secret for internal job chaining. Never a fixed value: CRON_SECRET / SESSION_SECRET, else derived from the admin password, else per-process random. */
export function internalSecret(): string {
  const base = process.env.CRON_SECRET || process.env.SESSION_SECRET || process.env.APP_PASSWORD || process.env.APP_PASSWORD_HASH;
  return base ? createHash("sha256").update(`gor-internal|${base}`).digest("hex") : PROCESS_SECRET;
}

/** Run a slice; if more work remains, chain to a fresh invocation (keeps going after the browser closes). */
export async function driveJob(jobId: string, origin: string): Promise<void> {
  // Render 무료 서버는 15분간 외부 요청이 없으면 잠들어 진행 중인 작업이 끊긴다 → 작업이 도는 동안 자기 주소에 4분마다 요청을 보내 깨어 있게 한다
  const self = process.env.RENDER_EXTERNAL_URL;
  const ping = self ? setInterval(() => { fetch(`${self}/login`, { cache: "no-store" }).catch(() => undefined); }, 4 * 60_000) : null;
  try { await driveJobInner(jobId, origin); } finally { if (ping) clearInterval(ping); }
}
async function driveJobInner(jobId: string, origin: string): Promise<void> {
  const done = await runJobSlice(jobId, sliceBudgetMs());
  if (done) return;
  const job = await getJob(jobId);
  if (!job || job.status !== "running") return;
  try {
    await fetch(`${origin}/api/jobs/${jobId}/continue`, { method: "POST", headers: { "x-internal-secret": internalSecret() } });
  } catch {
    // if chaining fails, the next scheduled run or "Find Opportunities" click resumes the job (stale detection)
  }
}
