// 검증 대기 기사 해소: Google News URL 복원 → 원문 접속 → 실제 게재일 확인 → 제목·원문 대조(금액·기업·위치·단계) → 대체 근거 탐색.
// 성공하면 게재일 근거가 '원문 메타데이터'로 바뀌어 다음 계산에서 유효 후보로 자동 이동한다. 실패하면 사유를 기록하고, 같은 기사를 무한 재시도하지 않는다.
import "server-only";
import type { Article, ArticleVerify, BodyStatus } from "@/lib/types";
import { isVerifiedBasis } from "@/lib/news/dates";
import { normalizeNumbers } from "./validate";
import { readArticleSource } from "./source";

export const MAX_ATTEMPTS = 3; // 같은 기사를 최대 3번까지만 자동 검증 (사용자가 '다시 검증'을 눌러야 초기화)
const RETRY_AFTER_MS: Record<ArticleVerify["cause"], number> = { none: Infinity, no_date: 24 * 3600_000, site: 24 * 3600_000, robots: 24 * 3600_000, google: 3 * 3600_000, environment: 3 * 3600_000 };

/** 지금 검증해야 하는가 (이미 성공했거나 시도 한도를 넘었거나 재시도 대기 시간이 안 지났으면 건너뜀 → 동일 기사 중복 검증 방지). */
export function verifyDue(a: Pick<Article, "verify" | "publishedAt" | "publishedAtBasis">, now = Date.now()): boolean {
  if (a.publishedAt && isVerifiedBasis(a.publishedAtBasis)) return false;
  const v = a.verify;
  if (!v) return true;
  if (v.status === "ok" || v.attempts >= MAX_ATTEMPTS) return false;
  return now - new Date(v.lastAt).getTime() >= RETRY_AFTER_MS[v.cause];
}

/** 실패 사유를 사람이 읽을 수 있게 분류. 접속 환경 문제(DNS·차단)와 사이트 자체 문제를 구분한다. */
export function classifyFailure(status: BodyStatus, httpStatus: number | null, note: string): { reason: string; cause: ArticleVerify["cause"] } {
  if (status === "google_blocked") return { reason: "Google이 주소 복원을 차단(캡차) — 잠시 후 다시 시도", cause: "google" };
  if (status === "google_unresolved") return { reason: "Google News 주소에서 언론사 URL을 복원하지 못함", cause: "google" };
  if (status === "network_error") return /DNS|도메인|ENOTFOUND|EAI_AGAIN/.test(note) ? { reason: "원문 도메인 접속 불가(DNS) — 이 실행 환경의 외부 접속 제한일 수 있음, 운영(Render) 환경에서 재검증", cause: "environment" } : { reason: `원문 접속 실패(시간 초과·연결 거부) — ${note.slice(0, 60)}`, cause: "environment" };
  if (status === "robots_blocked") return { reason: "robots.txt 정책으로 본문 수집 생략 (링크는 정상 — 게재일은 직접 확인 필요)", cause: "robots" };
  if (status === "http_error") return httpStatus === 404 || httpStatus === 410 ? { reason: `원문 삭제·이동 (HTTP ${httpStatus})`, cause: "site" } : httpStatus === 401 || httpStatus === 402 || httpStatus === 403 ? { reason: `접근 제한·유료 기사 (HTTP ${httpStatus})`, cause: "site" } : { reason: `원문 서버 오류 (HTTP ${httpStatus ?? "?"})`, cause: "site" };
  if (status === "no_text") return { reason: "페이지는 열렸으나 본문을 추출하지 못함 (스크립트 렌더링)", cause: "no_date" };
  return { reason: "원문 확인 실패", cause: "site" };
}

const AMOUNT = /(\d[\d,.]*\s?(?:조|억|만)\s?원?|[$€£]\s?\d[\d,.]*\s?(?:billion|million|bn|mn|m|b)?|\d[\d,.]*\s?(?:billion|million|bn|mn)\b|\d[\d,.]*\s?(?:만\s?㎡|㎡|평|sq ?ft|sf)\b)/gi;
const STAGE: [RegExp, string][] = [[/(준공|개소|가동 ?시작|본격 가동|오픈|opens|opened|inaugurat|begins operations|now operational)/i, "준공·가동"], [/(착공|기공식|breaks? ground|groundbreaking|construction (?:begins|started)|under construction)/i, "착공"], [/(승인|이사회|투자협약|MOU|부지|인허가|approves|approved|board|agreement|land|permit)/i, "승인·협약"], [/(계획|추진|예정|plans?|to build|will build|announces?)/i, "발표·계획"]];

/** 제목의 금액·기업·위치·사업 단계를 원문 본문과 대조 (Gemini 없이, 규칙 기반 — 값을 만들어내지 않고 일치 여부만 표시). */
export function crossCheck(title: string, body: string): string[] {
  const out: string[] = [];
  const b = normalizeNumbers(body).toLowerCase();
  const t = normalizeNumbers(title);
  const amounts = [...t.matchAll(AMOUNT)].map((m) => m[0].trim());
  for (const a of amounts.slice(0, 2)) out.push(b.includes(a.toLowerCase().replace(/\s+/g, " ")) || b.replace(/\s+/g, "").includes(a.toLowerCase().replace(/\s+/g, "")) ? `금액 ${a} 원문 확인` : `금액 ${a} 원문에서 확인 안 됨`);
  const company = t.match(/^[\[\(]?([A-Z][A-Za-z0-9&.\-]{2,}(?: [A-Z][A-Za-z0-9&.\-]{2,})?|[가-힣A-Za-z0-9&.\-]{2,12})/)?.[1];
  if (company) out.push(b.includes(company.toLowerCase()) ? `기업 '${company}' 원문 확인` : `기업 '${company}' 원문에서 확인 안 됨`);
  const stage = STAGE.find(([re]) => re.test(body.slice(0, 4000)))?.[1];
  out.push(stage ? `원문 사업 단계: ${stage}` : "원문 사업 단계 불명확");
  return out;
}

export interface VerifyOutcome { status: ArticleVerify["status"]; reason: string; cause: ArticleVerify["cause"]; dateConfirmed: boolean }

/** 기사 1건 검증: 결과를 article.verify 에 기록하고(저장은 호출자), 게재일이 원문에서 확인되면 article.publishedAt/Basis 가 갱신된다. */
export async function verifyArticle(a: Article, opts: { alternatives?: boolean } = {}): Promise<VerifyOutcome> {
  const before = a.verify?.attempts ?? 0;
  let outcome: VerifyOutcome;
  let facts: string[] | undefined;
  let support: string[] | undefined;
  try {
    let r = await readArticleSource(a, { searchAlternatives: false });
    // 대체 근거(공식 보도자료·다른 매체) 탐색은 '사이트 문제(삭제·유료·접근 제한)'일 때만 — 접속 환경(DNS)·Google 복원 실패는 대체 근거도 같은 이유로 실패하므로 시간만 쓴다
    if (r.trace.bodyStatus !== "ok" && !r.body && (opts.alternatives ?? true) && ["http_error", "no_text", "robots_blocked"].includes(r.trace.bodyStatus)) r = await readArticleSource(a, { searchAlternatives: true });
    support = r.trace.support.filter((s) => s.status === "ok").map((s) => s.url).slice(0, 3);
    if (r.body) facts = crossCheck(a.title, r.body);
    if (a.publishedAt && isVerifiedBasis(a.publishedAtBasis)) outcome = { status: "ok", reason: `원문 게재일 확인 (${a.publishedAt.slice(0, 10)})${support.length ? " · 대체 근거 있음" : ""}`, cause: "none", dateConfirmed: true };
    else if (r.trace.bodyStatus === "ok" || r.body) outcome = { status: "partial", reason: "원문은 열렸으나 게재일 메타데이터가 없어 날짜를 확인하지 못함 — 원문에서 날짜 직접 확인", cause: "no_date", dateConfirmed: false };
    else outcome = { ...classifyFailure(r.trace.bodyStatus, r.trace.httpStatus, r.trace.note), status: "failed", dateConfirmed: false };
  } catch (e) {
    outcome = { status: "failed", reason: `검증 중 오류: ${e instanceof Error ? e.message.slice(0, 80) : String(e).slice(0, 80)}`, cause: "environment", dateConfirmed: false };
  }
  a.verify = { attempts: before + 1, lastAt: new Date().toISOString(), status: outcome.status, reason: outcome.reason, cause: outcome.cause, ...(facts ? { facts } : {}), ...(support?.length ? { support } : {}) };
  return outcome;
}
