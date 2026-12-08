// 선정 기준 변경: 12건은 기본 추천 수량일 뿐 — 유효 후보 전체 보존(상한 없음), 검증 대기·실제 제외 분리·사유 기록, 엑셀에 모두 출력.
import fs from "node:fs/promises";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { row } from "./helpers";
import { curate, candidateKind } from "@/lib/weekly/curate";
import { buildExport } from "@/lib/weekly/export";
import { buildTemplateWorkbook, checkWorkbookStructure } from "@/lib/report/xlsx-template";
import type { ReportArticle, ReportDoc } from "@/lib/report/data";
import type { WeeklyRow } from "@/lib/weekly/view";

const co = ["Aster", "Borealis", "Cygnus", "Deltaflow", "Eridan", "Fenwick", "Galvani", "Helion", "Ionis", "Jovian", "Kestrel", "Lumen", "Meridian", "Nordvik", "Orbis", "Pallas", "Quantix", "Rhodes", "Solano", "Tarkin", "Umbra", "Vantor", "Wexford", "Xenia", "Yarrow", "Zephyr", "Ambrose", "Bellwood", "Corvid", "Dunmore", "Elmstead", "Falkirk", "Garrick", "Hollin", "Ironbark", "Jasper", "Kingsley", "Lorimer", "Marlowe", "Norwick"];
const asset = ["lithium battery cell plant", "radial tire factory", "cosmetics ODM campus", "vaccine fill-finish facility", "polymer compounding complex", "frozen dumpling factory", "parcel sorting hub", "power semiconductor fab", "brake component plant", "insulin pen factory", "pet food kitchen", "solar glass line", "aluminium wheel foundry", "dairy powder plant", "contact lens factory", "e-bike frame works", "fertilizer granulation unit", "denim mill", "medical gloves factory", "robot arm assembly line", "EV charger plant", "bottling complex", "wire harness factory", "bearing works", "paper packaging mill", "sensor module plant", "furniture fulfillment centre", "seafood processing hub", "cathode precursor plant", "console assembly site"];
const place = ["Poland", "Hungary", "Vietnam", "Indonesia", "UAE", "Australia", "Germany", "Texas", "Thailand", "Mexico", "Czechia", "Romania", "Malaysia", "Philippines", "Saudi Arabia", "Spain", "Italy", "India", "Brazil", "Morocco", "Slovakia", "Serbia", "Turkey", "Egypt", "Chile", "Georgia", "Ohio", "Quebec", "Wales", "Portugal"];
const city = ["Gdansk", "Debrecen", "Hai Phong", "Surabaya", "Dubai South", "Perth", "Leipzig", "Houston", "Rayong", "Monterrey", "Brno", "Cluj", "Penang", "Cebu", "Jeddah", "Zaragoza", "Turin", "Pune", "Recife", "Tangier", "Nitra", "Nis", "Izmir", "Suez", "Antofagasta", "Savannah", "Columbus", "Montreal", "Cardiff", "Porto"];
const spec = ["with local hiring", "backed by bonds", "on a brownfield lot", "for electric vans", "to serve Europe", "using recycled steel", "in two phases", "with rail access", "under a state grant", "after a land purchase", "backed by a consortium", "for export markets"];
const combos: [string, string, string][] = [["global", "제조물류 투자", "글로벌시장"], ["domestic", "투자·확장", "국내시장"], ["global", "스마트창고 투자", "글로벌시장"], ["domestic", "스마트팩토리", "국내시장"], ["global", "투자·확장", "글로벌시장"], ["domestic", "제조자동화", "국내시장"], ["global", "콜드체인", "글로벌시장"], ["domestic", "자율물류", "국내시장"]];
const mk = (i: number, p: Partial<WeeklyRow> = {}) => {
  const [group, sub, lab] = combos[i % combos.length];
  const u = (arr: string[], k: number) => arr[(i * k) % arr.length];
  return row({ id: `n${i}`, title: `${co[i % co.length]}${i} ${["breaks ground on", "approves", "announces", "starts building"][i % 4]} ${u(asset, 1)} ${u(spec, 3)} near ${u(city, 7)} ${u(place, 3)} (${co[(i + 11) % co.length]}${i}k ${co[(i + 17) % co.length]}${i}m ${co[(i + 23) % co.length]}${i}p)`, relevance: 60 + (i % 30), detail: { group, country: group === "global" ? place[i % place.length] : null, sub, label: `${lab} / ${sub}` } as never, ...p });
};
const opts = { target: 12, rejectCount: 8, includeUnverified: false, previous: [] as { id: string; title: string }[] };

describe("유효 후보 전체 보존", () => {
  test("적격 기사가 30건이어도 추천 12건 + 나머지 전부가 후보로 남는다 (상한 없음)", () => {
    const rows = Array.from({ length: 30 }, (_, i) => mk(i));
    const c = curate(rows, { ...opts, target: 12 });
    assert.equal(c.picks.length, 12);
    assert.equal(c.rejects.length + c.picks.length + (c.excluded?.length ?? 0), 30, "어떤 기사도 사라지지 않음");
    assert.ok(c.rejects.length >= 12, `후보 ${c.rejects.length}건`);
    for (let i = 1; i < c.rejects.length; i++) assert.ok((c.rejects[i - 1].score ?? 0) >= (c.rejects[i].score ?? 0), "중요도순");
  });
  test("추천 개수를 늘리면 더 많이 추천 (12는 상한이 아님)", () => {
    const rows = Array.from({ length: 30 }, (_, i) => mk(i));
    assert.ok(curate(rows, { ...opts, target: 30 }).picks.length > 12);
  });
  test("게재일 미확인 기사는 숨기지 않고 검증 대기로, 기간 외·중복·무관 기사는 사유와 함께 실제 제외로", () => {
    const rows = [
      mk(1), mk(2, { dateStatus: "search" }),
      mk(3, { inPeriod: false, publishedAt: "2026-11-01T00:00:00Z" }),
      mk(4, { title: "Regional trade mood survey results released", relevance: 5, judgment: { ...mk(4).judgment!, winPotential: "low", isNewProject: false, orderRoom: "no", directRelevance: "low", lowValueType: "광고·홍보" }, detail: { group: "global", country: "미국", sub: "Industry", label: "" } as never }),
      mk(5, { title: mk(1).title + " (copy)" }),
    ];
    const c = curate(rows, { ...opts, target: 1 });
    assert.ok(c.pending?.some((x) => x.articleId === "n2"), "검증 대기");
    const kinds = Object.fromEntries((c.excluded ?? []).map((x) => [x.articleId, x.kind]));
    assert.equal(kinds["n3"], "period");
    assert.equal(kinds["n4"], "irrelevant");
    assert.ok((c.excluded ?? []).every((x) => x.reason.length > 3), "제외 사유 기록");
    assert.equal(c.counts?.pending, c.pending?.length);
  });
  test("검증 대기도 같은 이야기는 대표 1건만 — 나머지는 중복으로 제외 기록", () => {
    const base = "Kestrel Motors plans $480 million battery plant in Debrecen Hungary";
    const rows = [mk(1, { title: base, dateStatus: "search" }), mk(2, { title: `${base} — report`, dateStatus: "search" }), mk(3, { title: "Meridian Foods breaks ground on dairy factory near Perth", dateStatus: "search" })];
    const c = curate(rows, { ...opts, target: 5 });
    assert.equal(c.pending?.length, 2);
    assert.ok(c.excluded?.some((x) => x.kind === "duplicate"));
  });
  test("후보 성격 분류: 경쟁사·정책·투자·기술·시장", () => {
    assert.equal(candidateKind(mk(1, { detail: { group: "competitor", country: null, sub: "수주·계약", label: "" } as never })), "competitor");
    assert.equal(candidateKind(mk(2, { detail: { group: "domestic", country: null, sub: "정책·지원", label: "" } as never })), "policy");
    assert.equal(candidateKind(mk(3)), "invest");
    assert.equal(candidateKind(mk(4, { categories: ["tech"], judgment: { ...mk(4).judgment!, isNewProject: false }, detail: { group: "domestic", country: null, sub: "자율물류", label: "" } as never })), "tech");
    assert.equal(candidateKind(mk(5, { judgment: { ...mk(5).judgment!, isNewProject: false }, detail: { group: "global", country: "미국", sub: "Industry", label: "" } as never })), "market");
  });
});

describe("엑셀: 메인 전체 + 후보 전체", () => {
  test("후보 탈락 리스트는 상한 없이 전부, 원문·게재일 미검증 기사는 섞이지 않는다", () => {
    const rows = Array.from({ length: 40 }, (_, i) => mk(i));
    rows[39] = mk(39, { viaGoogleNews: true, url: "https://news.google.com/rss/articles/xyz" }); // 링크 미검증
    const cur = curate(rows, { ...opts, target: 12 });
    const picked = new Set(cur.picks.map((p) => p.articleId));
    const sel = rows.map((r) => (picked.has(r.id) ? { ...r, reportStatus: "selected" as const } : r));
    const data = buildExport(sel, cur);
    assert.equal(data.report.length, 12);
    assert.ok(data.rejects.length >= 12, `출력 후보 ${data.rejects.length}건`);
    assert.ok(data.rejects.every((x) => !x.url.includes("news.google.com")));
    assert.equal(data.rejects.length, cur.rejects.filter((x) => !rows.find((r) => r.id === x.articleId)!.viaGoogleNews).length);
  });
  test("메인 20건 + 후보 45건을 양식 그대로 끝까지 출력 (하이퍼링크 유지, 구조 검사 통과)", async () => {
    const art = (i: number, reject: boolean): ReportArticle => ({ id: `x${i}`, order: i + 1, label: "글로벌시장(미국) / 투자·확장", title: `Article ${i}`, media: "Example", date: "2026-12-02", url: `https://news.example.com/a${i}`, linkVerified: true, summary: ["1줄", "2줄", "3줄", "4줄"], caption: "", image: null, ...(reject ? { reason: "우선순위 차순위" } : {}), quality: { aiStatus: "done", aiDone: true, dateVerified: true, sourceLevel: "body", linkDirect: true, approved: false, edited: false, problems: [] } } as ReportArticle);
    const doc: ReportDoc = { startDate: "2026-11-30", endDate: "2026-12-06", weekTitle: "12월 1주차", coverDate: "Dec, 2026", vol: 98, volAuto: true, coverAssetId: null, coverPrompt: "", coverCandidates: [], items: Array.from({ length: 20 }, (_, i) => art(i, false)), rejects: Array.from({ length: 45 }, (_, i) => art(100 + i, true)), warnings: [] };
    const buf = await buildTemplateWorkbook(doc);
    await fs.writeFile("/tmp/claude-0/s/026107729724/scratchpad/big.xlsx", buf);
    assert.deepEqual(await checkWorkbookStructure(buf), []);
    const z = await JSZip.loadAsync(buf);
    const rels = await z.file("xl/worksheets/_rels/sheet1.xml.rels")!.async("string");
    assert.equal((rels.match(/Target="https:\/\/news\.example\.com\/a\d+"/g) ?? []).length, 130, "기사마다 제목·링크 열 하이퍼링크 2개 × 65건");
    const sheet = await z.file("xl/worksheets/sheet1.xml")!.async("string");
    assert.ok(sheet.includes('r="B' + (5 + 20 + 1 + 45 - 1) + '"') || /<row r="7\d"/.test(sheet), "마지막 후보 행까지 출력");
  });
});
