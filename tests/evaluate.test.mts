import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { article } from "./helpers";
import { matchReference, readReference, summarizeMatches } from "@/lib/weekly/evaluate";

test("예시 보고서 읽기: 저장소 양식의 메인 12건·후보를 구분해 추출", async () => {
  const refs = await readReference(await fs.readFile(path.join(process.cwd(), "templates", "weekly-report.xlsx")));
  assert.equal(refs.filter((r) => r.section === "main").length, 12);
  assert.ok(refs.filter((r) => r.section === "reject").length >= 10);
  assert.ok(refs[0].title.includes("Worldpac") && refs[0].url.startsWith("http"));
});

test("예시 대비 분류: 메인 포함 / 후보 / 날짜 미확인 / 기간 밖 / 필터 / 미수집 + 원인 단계", () => {
  const refs = [1, 2, 3, 4, 5, 6].map((n) => ({ order: n, label: "", date: "", title: ["Prologis plans 4M sf warehouse campus Joliet", "Amazon breaks ground Halifax fulfillment centre", "AutoStore acquires Logiqs pallet AS/RS", "KNAPP opens Boston robotics lab", "Lotte Mart Busan smart center investment", "Unlisted Corp announces Mars plant"][n - 1], media: "", url: `https://ref.example/${n}`, summary: "", section: "main" as const }));
  const A = (id: string, title: string, p: object = {}) => article({ id, title, url: `https://news.example.com/${id}`, publishedAt: "2026-12-02T00:00:00Z", ...p });
  const arts = [
    A("a1", "Prologis plans 4M sf warehouse campus in Joliet"),
    A("a2", "Amazon breaks ground on Halifax fulfillment centre", { publishedAtBasis: "Google News 검색 결과 날짜" }),
    A("a3", "AutoStore acquires Logiqs, pallet AS/RS maker", { publishedAt: "2026-11-10T00:00:00Z" }),
    A("a4", "KNAPP opens robotics lab in Boston", { status: "filtered" }),
    A("a5", "Lotte Mart Busan smart center investment follow-up"),
  ];
  const m = matchReference(refs, { articles: arts, mainIds: new Set(["a1"]), candidateIds: new Set(["a5"]), period: { start: "2026-11-30T00:00:00Z", end: "2026-12-07T00:00:00Z" }, verified: (a) => !/Google News/.test(a.publishedAtBasis ?? "") });
  assert.deepEqual(m.map((x) => x.outcome), ["found_main", "found_pending_date", "found_excluded_period", "found_filtered", "found_candidate", "not_found"]);
  const s = summarizeMatches(m);
  assert.equal(s.total, 6); assert.equal(s.discoveryRate, 83.3); assert.equal(s.mainHitRate, 16.7);
  assert.match(m[1].stage, /날짜 판정/); assert.match(m[3].stage, /필터/); assert.match(m[5].stage, /검색/);
});
