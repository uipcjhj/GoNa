// 게재일 근거 구분: '원문 확인' 계열만 검증된 게재일로 인정한다. Google News 검색 결과 날짜는 검증이 아니다.
//  - 원문 메타데이터(article:published_time 등) · 발행 매체 RSS 의 pubDate · 공시 접수일(DART·SEC 원문 공시)
export const VERIFIED_DATE_BASIS = /^(원문 메타데이터|발행 매체 RSS|RSS pubDate|공시 접수일)/;
export const isVerifiedBasis = (basis: string | null | undefined) => VERIFIED_DATE_BASIS.test(basis ?? "");
