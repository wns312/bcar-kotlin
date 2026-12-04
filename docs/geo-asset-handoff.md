# 중고차 GEO / 공통 Asset Archive 구현 핸드오프

작성일: 2026-12-04
대상: wns312/bcar-kotlin
작업 브랜치: feature/geo-asset-archive

## 목적과 범위

가족 운영 중고차 상사의 구매 문의 증대를 목표로, 기존 수집 데이터를 활용한 검색/LLM 인용 가능한 정적 사이트를 구축한다. GEO(Generative Engine Optimization)는 검색 기반 답변의 발견·인용·유입을 목표로 하며, 지역별 페이지는 별도 구매 의도 대응 전략이다. 기존 외부 사이트 업로드도 공통 Asset Archive를 활용하도록 단계적으로 전환한다.

- 초기 활성 차량 약 30,000대(추정). 비활성/판매 종료 차량의 허용된 자료도 내부에 계속 보관한다. 자동 만료/삭제는 기본 미적용하되 계약상 보관 제한·권리 철회·법정 삭제 요구는 우선한다.
- 수집 허용, 내부 보관 허용, 기존 채널 재사용 허용, GEO 공개 허용, 분석 등 2차 이용 허용은 서로 다르다. 미확인 권한은 거부한다. 접근 제한을 우회하지 않는다.
- 기존 배치와 운영 데이터 쓰기/배포/스케줄은 분리한다. 초기에는 신규 코드만 추가하고 기존 실행 경로를 바꾸지 않는다.

## 현재 코드에서 확인한 사실

- core/.../domain/Car.kt: CarDetail.images는 List<String>, carCheckSrc는 String. isActive=false는 판매 종료뿐 아니라 파싱 실패/리스·승계 제외를 포함. UploadStatus는 기존 업로드 작업 상태.
- infrastructure/.../sources/detail/DetailExtractor.kt: img[src] 원문(상대/절대 혼재) 및 iframe[src] 추출. nophoto 필터는 상대 경로에만 적용됨. HttpDetailCarSource.parse는 baseUri=""로 호출.
- infrastructure/.../target/UploadCar.kt: attachImages는 최대 16개 URL을 WebClient로 매번 GET하고 Base64를 브라우저 DataTransfer에 전달. URL 확장자로 MIME을 결정한다. 영구 바이너리 저장은 이 경로에서 확인되지 않는다.
- DynamoDbCarRepository는 URL 문자열을 저장하며 findAll은 전체 Scan. 기존 CarRepository의 쓰기 인터페이스는 신규 조회 작업에 노출하지 않는다.
- CollectDetailJob은 활성 + detail==null만 수집한다. 사진 변경 감지를 위한 별도 상세 재검증이 필요하다. carCheckSrc가 문서 자체인지 HTML인지 실응답 확인 전에는 단정하지 않는다.
- CollectDraftJob은 Car.reconcile로 원천 목록에 없는 차량을 비활성화한다. 원천 데이터의 최종 확인 시각 및 지역은 현재 Car에 없음.

## 목표 구조

원천 수집 → 기존 DynamoDB(Car/CarDetail) → 독립 AssetSyncJob → 비공개 CAS Archive (R2) + 별도 Asset 메타데이터 → (1) 기존 UploadCar의 StoredCarImageProvider, (2) 권한/광고 고지 검증을 거친 GEO Publisher → Cloudflare Pages 및 공개 전용 사진 제공 경로.

### Asset Archive

- 기존 CarDetail.images와 carCheckSrc는 원천 참조로 유지한다. R2 URL로 덮어쓰지 않는다.
- 원본은 비공개 버킷에 SHA-256 기반 키로 저장한다. 바이트가 동일한 파일만 중복 제거하며, 이미지 순서·원천 URL·수집 시각·차량/매물 식별 관계는 별도 메타데이터로 남긴다.
- carNumber는 현재 레포의 내부 키일 뿐 영구적으로 유일한 차량 식별자로 가정하지 않는다. 재등록/번호 재사용 구분을 위한 원천 매물 식별자 및 스냅샷 키 정책을 확인 후 결정한다.
- 저장/차량-파일 참조/채널별 이용 권한/공개 상태를 분리한다. 원본 문서와 개인정보는 공개 버킷에 넣지 않는다. 자동차등록증 원본은 기본 비공개이며 필요한 경우에만 적법하게 수집한다. 성능·상태점검기록부 공개본은 필수 정보 유지 및 개인정보 검토 후 제공한다.
- 동일 콘텐츠라도 권한은 참조별 평가. 해시가 곧 공개 권한이 되지 않는다. 공개 URL에는 내부 식별자를 노출하지 않고, 판매 종료/권리 철회 시 공개 경로와 CDN 캐시/과거 배포 접근을 차단한다. 원본 보관은 별도 권한이 남을 때만 유지한다.
- AssetSync: 신규/변경 참조만 가져오기, 절대 URL 정규화, 호스트 allowlist/redirect 검증(SSRF 방어), 타임아웃·크기 제한·실제 MIME/파일 검증, 제한된 동시성/백오프, 429/403 시 중지 및 검토. 실패를 재시도 가능하게 기록. URL 동일 시 변경 가능성은 ETag/Last-Modified 또는 재검증 주기로 처리. 소스 허용량 준수.
- 원본 저장은 조건부 생성/멱등. 업로드 성공 후 메타데이터 기록, 실패 시 재시도 및 고아 객체 정합성 점검. 신규 이미지 누락은 기존 업로드에서 즉시 원천 폴백할지 별도 운영 승인 후 결정(권한/제한 준수). 기존 업로드 전환은 shadow/비교 검증 → feature flag → 점진 전환.
- 영구 보관은 단일 버킷의 내구성과 동일한 개념이 아니다. 삭제 권한 최소화, 체크섬 점검, 메타데이터 백업, 복구 및 권한 철회 절차를 마련한다. IA 전환은 실측량·조회 빈도 확인 후 검토하고 자동 삭제 규칙은 사용하지 않는다.

### GEO Publisher

- 독립 geo-publisher 모듈(예정), 읽기 전용 IAM, 정적 HTML/JSON-LD/sitemap 생성. 기존 배치와 별도 실행/배포. 원천 수집 성공 및 신선도 확인, 실패/급감 시 배포 중단; 오래된 판매 광고의 별도 차단 절차 필요.
- PublicListing: opaque publicId, 제목/제조사/모델/연식/가격 KRW(만원×10000)/주행거리/연료/변속기/색상/검증된 사고정보/권한이 있는 이미지/실제 소재지/상사 공식 정보/실제 확인 시각. 원본을 통째로 직렬화 금지. 가격 및 상세 오류 검증, 리스·승계 제외. 기존 업로드의 마진 정책과 공개 판매가는 별도 합의.
- 매물 광고 전 소유자 동의 및 자동차관리법/시행규칙의 적용되는 필수 표시 항목을 최신 법령과 계약에 대조 검증. 누락/권한 미확인 시 게시하지 않는다.
- /, /cars/, /cars/{publicId}/, /regions/{region}/, /about/, /contact/ 등. 지역은 실제 소재지와 상담 가능 지역을 구분하고 유의미한 데이터가 있을 때만 생성. HTML 초기 응답에 필수 정보 포함, canonical 및 내부 링크. 템플릿 자연어 요약; LLM 생성 불필요.
- JSON-LD Car/Product/Offer, AutoDealer, BreadcrumbList, ItemList. 화면과 동일 사실만 사용. 가격/상태 변경 시 동시 갱신.
- isActive=false는 SOLD로 단정하지 않는다. 게시 가능 상태와 판매 확인/철회 구분. 비활성/권한 철회/필수 정보 누락은 목록 및 sitemap 제거, 상세 URL 404/410 처리, 캐시 및 과거 공개본 제거. 내부 원본과 공개본 분리.
- Manifest(비공개)로 contentHash, firstPublishedAt, lastModifiedAt, 상태, 배포 ID 관리. 변경만 IndexNow로 통지; 실패 재시도. 활성 sitemap만 포함, lastmod는 실제 변경 시각. Google Search Console/Bing Webmaster/Naver Search Advisor 등록, 검색용 크롤러 허용 여부 확인.
- 측정: 색인율, 검색 클릭, AI 인용/언급률, 추천 가격·판매 상태 정확도, 유입, 상담 및 판매. 초기 Golden Set 40문항 × 3개 소비자용 검색 서비스, 조건 고정 주 1회 평가. API 평가와 소비자 UI 평가는 분리. 검색 인용 보장은 없음.

## 비용 가정 (실측 전)

R2 Standard 저장 단가 $0.015/GB-month, 10GB 무료 가정(공식 요금 재확인). 30,000대 × (20장 × 250KB + 문서 500KB) = 165GB, 약 $2.33/월 저장료. 100만 대 누적 시 5.5TB, 약 $82.35/월. 원본 평균 크기, 신규 유입, 변경 버전, 요청, AWS egress, 로그, 세금 및 공개본/백업 비용 별도. 사진은 임의 손실 압축하지 않고 원본 유지, 공개 파생본은 필요 시 생성한다.

## 구현 순서와 완료 조건

1. [첫 변경] core에 순수 Archive 도메인 및 포트, SHA-256 기반 저장 유스케이스와 테스트 추가. 운영 배치 연결 없음.
2. 계약 범위/원천 실응답 표본 및 파일 평균 크기·신규 유입 측정. 문서/이미지 권한 승인 단위 확정. 소스 정규화/검증/fetcher 및 R2 private adapter, DynamoDB 별도 Asset repository 구성. 로컬/테스트 환경에서 멱등·실패 복구 검증.
3. 별도 AssetSyncJob과 스케줄/지표. 승인된 범위의 기존 활성/비활성 차량 backfill; 원천 요청량 제한과 예산 설정. 비활성 차량의 원본이 이미 삭제된 경우 과거 자료 복원 보장 못 함.
4. UploadCar provider 추상화 및 기존/신규 비교, 검증 후 feature flag 전환. 기존 처리량/성공률 회귀 확인.
5. 공개 Projection/권한 정책/광고 필수 정보 및 GEO SSG, 공개 Asset 제공/철회 검증, 테스트 사이트 배포.
6. 실제 상사 설정과 승인된 계약 데이터 확보 후 운영 공개, 검색 등록 및 측정.

## 검증/미확정

- 계약 원문, 원천 URL 접근 조건, 실제 파일 크기, iframe 응답 타입, 광고 권한, 상사 소재지/가격 규칙, AWS 비용/네트워크, 월 신규 유입은 미확인.
- 첫 작업에는 실제 원천 요청, R2/DynamoDB 리소스 생성, 프로덕션 자격증명, 스케줄 활성화, 기존 배치 변경을 포함하지 않는다.
- 기존 테스트: ./gradlew :core:test :core:ktlintCheck ; 이후 ./gradlew check. 커넥터 작업에서 실행 환경이 없으면 실행 여부를 명시하고 CI 결과를 확인한다.
