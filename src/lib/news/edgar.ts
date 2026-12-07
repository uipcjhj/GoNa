// SEC EDGAR 전문 검색(공개, 키 불필요): 미국 상장사의 8-K 등 공시. 제출일(file_date)이 실제 공시일.
// SEC 접근 정책상 식별 가능한 User-Agent 가 필요하다 — 환경변수 SEC_USER_AGENT("회사/서비스명 연락처 이메일")로 지정 (없으면 서비스명만).
import { fetchWithRetry } from "@/lib/util/http";
import type { RawArticle } from "./types";

interface Hit { _id?: string; _source?: { ciks?: string[]; display_names?: string[]; file_date?: string; form?: string; adsh?: string; root_forms?: string[] } }

export function parseEdgar(hits: Hit[], theme: string, label: string): RawArticle[] {
  const out: RawArticle[] = [];
  const seen = new Set<string>();
  for (const h of hits) {
    const s = h._source;
    const [adsh, file] = (h._id ?? "").split(":");
    const cik = s?.ciks?.[0]?.replace(/^0+/, "");
    const name = (s?.display_names?.[0] ?? "").replace(/\s*\(CIK[^)]*\)\s*$/, "").replace(/\s*\([A-Z.,\s-]{1,12}\)\s*$/, "").trim();
    if (!adsh || !file || !cik || !name || !s?.file_date || seen.has(adsh)) continue;
    seen.add(adsh);
    out.push({
      url: `https://www.sec.gov/Archives/edgar/data/${cik}/${adsh.replace(/-/g, "")}/${file}`,
      title: `${name} — SEC ${s.form ?? "8-K"} 공시 (${s.file_date})`, // 제목에 검색어를 넣지 않는다: 검색어가 신설·증설 신호로 오인되지 않도록 (내용은 원문 확인 후 판단)
      sourceName: "SEC EDGAR", domain: "www.sec.gov",
      publishedAt: new Date(`${s.file_date}T12:00:00-05:00`).toISOString(),
      publishedAtBasis: "공시 접수일 (SEC EDGAR 원문 공시)",
      language: "English", sourceCountry: "United States",
      description: `${name} ${s.form ?? ""} filing (${s.file_date}); search theme: ${theme}`, provider: "edgar", query: label,
    });
  }
  return out;
}

export async function searchEdgar(o: { q: string; theme: string; start: string; end: string }): Promise<RawArticle[]> {
  const ua = process.env.SEC_USER_AGENT?.trim() || "GlobalOpportunityRadar/1.0 (internal research tool)";
  const u = `https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(o.q)}&dateRange=custom&startdt=${o.start}&enddt=${o.end}&forms=8-K`;
  const res = await fetchWithRetry(u, { timeoutMs: 20000, headers: { "User-Agent": ua, Accept: "application/json" } }, 1);
  if (!res.ok) throw new Error(`EDGAR HTTP ${res.status}`);
  const j = (await res.json()) as { hits?: { hits?: Hit[] } };
  return parseEdgar(j.hits?.hits ?? [], o.theme, `EDGAR 8-K · ${o.theme}`);
}
