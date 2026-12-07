// DART 전자공시(공식 OpenAPI, 무료 인증키 필요: 환경변수 DART_API_KEY). 접수일(rcept_dt)이 실제 공시일이라 게재일 검증 근거가 된다.
// 공장·물류센터 신설·증설은 '신규시설투자등'(거래소 공시)·'유형자산 취득 결정'(주요사항보고)에 먼저 나온다 — '물류자동화'라는 단어가 없어도 찾는다.
import { fetchWithRetry } from "@/lib/util/http";
import type { RawArticle } from "./types";

export const dartConfigured = () => Boolean(process.env.DART_API_KEY?.trim());
const WANT = /(신규시설투자|시설투자|유형자산\s?(취득|양수)|공장|생산시설|증설|물류센터|생산설비|투자판단관련주요경영사항)/;
const SKIP = /(철회|지연공시료|해제)/;

interface DartRow { corp_name?: string; report_nm?: string; rcept_no?: string; rcept_dt?: string; corp_cls?: string }

export function parseDart(rows: DartRow[], label: string): RawArticle[] {
  const seen = new Set<string>();
  const out: RawArticle[] = [];
  for (const r of rows) {
    const name = (r.report_nm ?? "").replace(/\s+/g, " ").trim();
    if (!r.rcept_no || !r.corp_name || !WANT.test(name) || SKIP.test(name) || !/^\d{8}$/.test(r.rcept_dt ?? "")) continue;
    const key = `${r.corp_name}|${name.replace(/\[[^\]]*\]/g, "").trim()}`;
    if (seen.has(key)) continue; // [기재정정] 중복
    seen.add(key);
    const d = r.rcept_dt!;
    out.push({
      url: `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${r.rcept_no}`,
      title: `${r.corp_name}, ${name.replace(/\[[^\]]*\]\s*/g, "")} 공시`,
      sourceName: "DART 전자공시", domain: "dart.fss.or.kr",
      publishedAt: new Date(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T09:00:00+09:00`).toISOString(),
      publishedAtBasis: "공시 접수일 (DART 원문 공시)",
      language: "Korean", sourceCountry: "South Korea",
      description: `${r.corp_name} ${name} — DART 접수번호 ${r.rcept_no}`, provider: "dart", query: label,
    });
  }
  return out;
}

/** type: I = 거래소공시(신규시설투자등), B = 주요사항보고(유형자산 취득·양수). 날짜는 YYYY-MM-DD. */
export async function searchDart(o: { start: string; end: string; type: "I" | "B" }): Promise<RawArticle[]> {
  const key = process.env.DART_API_KEY?.trim();
  if (!key) throw new Error("DART_API_KEY 미설정");
  const rows: DartRow[] = [];
  for (let page = 1; page <= 5; page++) {
    const u = `https://opendart.fss.or.kr/api/list.json?crtfc_key=${encodeURIComponent(key)}&bgn_de=${o.start.replace(/-/g, "")}&end_de=${o.end.replace(/-/g, "")}&pblntf_ty=${o.type}&page_no=${page}&page_count=100`;
    const res = await fetchWithRetry(u, { timeoutMs: 20000 }, 1);
    if (!res.ok) throw new Error(`DART HTTP ${res.status}`);
    const j = (await res.json()) as { status?: string; message?: string; list?: DartRow[]; total_page?: number };
    if (j.status === "013") break; // 조회된 데이터 없음
    if (j.status !== "000") throw new Error(`DART ${j.status} ${j.message ?? ""}`.trim()); // 키 오류(010/011)·한도(020) 등 — 키 값은 메시지에 포함하지 않는다
    rows.push(...(j.list ?? []));
    if (page >= (j.total_page ?? 1)) break;
  }
  return parseDart(rows, `DART ${o.type === "I" ? "거래소공시" : "주요사항보고"} ${o.start}~${o.end}`);
}
