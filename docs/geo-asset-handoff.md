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
- 개발과 운영은 동일 원천의 승인된 원본을 비공개 R2 버킷 `bcar-image-storage`에 보관한다. 공통 키 `assets/sha256/{앞 두 자리}/{SHA-256}`를 사용해 바이트가 같은 파일을 두 환경에서 함께 쓴다.
- 환경별 DynamoDB 테이블에 이미지 순서·원천 URL·수집 시각·매물 참조를 기록하고, 환경별 R2 자격증명으로 접근한다. 공용 원본을 삭제할 때는 개발·운영 양쪽의 참조와 보관 정책을 확인한다. 합성 테스트 객체는 별도 `probes/` 경로에서 만들고 정리한다.
- carNumber는 현재 레포의 내부 키일 뿐 영구적으로 유일한 차량 식별자로 가정하지 않는다. 재등록/번호 재사용 구분을 위한 원천 매물 식별자 및 스냅샷 키 정책을 확인 후 결정한다.
- 저장/차량-파일 참조/채널별 이용 권한/공개 상태를 분리한다. 원본 문서와 개인정보는 공개 버킷에 넣지 않는다. 자동차등록증 원본은 기본 비공개이며 필요한 경우에만 적법하게 수집한다. 성능·상태점검기록부 공개본은 필수 정보 유지 및 개인정보 검토 후 제공한다.
- 동일 콘텐츠라도 권한은 참조별 평가. 해시가 곧 공개 권한이 되지 않는다. 공개 URL에는 내부 식별자를 노출하지 않고, 판매 종료/권리 철회 시 공개 경로와 CDN 캐시/과거 배포 접근을 차단한다. 원본 보관은 별도 권한이 남을 때만 유지한다.
- AssetSync: 신규/변경 참조만 가져오기, 절대 URL 정규화, 호스트 allowlist/redirect 검증(SSRF 방어), 타임아웃·크기 제한·실제 MIME/파일 검증, 제한된 동시성/백오프, 429/403 시 중지 및 검토. 실패를 재시도 가능하게 기록. URL 동일 시 변경 가능성은 ETag/Last-Modified 또는 재검증 주기로 처리. 소스 허용량 준수.
- 원본 저장은 조건부 생성/멱등. 업로드 성공 후 메타데이터 기록, 실패 시 재시도 및 고아 객체 정합성 점검. 신규 이미지 누락은 기존 업로드에서 즉시 원천 폴백할지 별도 운영 승인 후 결정(권한/제한 준수). 기존 업로드 전환은 shadow/비교 검증 → feature flag → 점진 전환.
- 영구 보관은 단일 버킷의 내구성과 동일한 개념이 아니다. 삭제 권한 최소화, 체크섬 점검, 메타데이터 백업, 복구 및 권한 철회 절차를 마련한다. IA 전환은 실측량·조회 빈도 확인 후 검토하고 자동 삭제 규칙은 사용하지 않는다.

### GEO Publisher

- 독립 geo-publisher 모듈(예정), 읽기 전용 IAM, 정적 HTML/JSON-LD/sitemap 생성. 기존 배치와 별도 실행/배포. 원천 수집 성공 및 신선도 확인, 실패/급감 시 배포 중단; 오래된 판매 광고의 별도 차단 절차 필요.
- PublicListing: opaque publicId, 제목/제조사/모델/연식/가격 KRW(만원×10000)/주행거리/연료/변속기/색상/검증된 사고정보/권한이 있는 이미지/실제 확인 시각. 원본을 통째로 직렬화 금지. 가격 및 상세 오류 검증, 리스·승계 제외. 기존 업로드의 마진 정책과 공개 판매가는 별도 합의.
- 생성기는 원천 매물의 상사 이름·소개·연락처를 GEO 화면과 구조화 데이터에서 제외한다. 모든 차량의 구매 상담은 사이트 공통으로 설정한 우리 상사의 상담 창구 한 곳으로 연결한다. 상담에는 사용자가 고른 공개 매물번호와 자유 입력한 문의 내용을 전달한다.
- 매물 광고 전 소유자 동의 및 자동차관리법/시행규칙의 적용되는 필수 표시 항목을 최신 법령과 계약에 대조 검증. 누락/권한 미확인 시 게시하지 않는다.
- /, /cars/, /cars/{publicId}/, /about/, /contact/ 등. 매물 목록의 공통 안내에 수원을 표시한다. 매물 상세에서는 차량 소재지와 상담 가능 지역을 반복 표시하지 않는다. HTML 초기 응답에 필수 정보, canonical 및 내부 링크를 포함한다. 자연어 요약은 템플릿으로 생성한다.
- JSON-LD Car/Product/Offer, BreadcrumbList, ItemList. 화면과 동일 사실만 사용. 가격/상태 변경 시 동시 갱신.
- isActive=false는 SOLD로 단정하지 않는다. 게시 가능 상태와 판매 확인/철회 구분. 비활성/권한 철회/필수 정보 누락은 목록 및 sitemap 제거, 상세 URL 404/410 처리, 캐시 및 과거 공개본 제거. 내부 원본과 공개본 분리.
- Manifest(비공개)로 contentHash, firstPublishedAt, lastModifiedAt, 상태, 배포 ID 관리. 변경만 IndexNow로 통지; 실패 재시도. 활성 sitemap만 포함, lastmod는 실제 변경 시각. Google Search Console/Bing Webmaster/Naver Search Advisor 등록, 검색용 크롤러 허용 여부 확인.
- 측정: 색인율, 검색 클릭, AI 인용/언급률, 추천 가격·판매 상태 정확도, 유입, 상담 및 판매. 초기 Golden Set 40문항 × 3개 소비자용 검색 서비스, 조건 고정 주 1회 평가. API 평가와 소비자 UI 평가는 분리. 검색 인용 보장은 없음.
- 방문 이벤트 수집, D1 보관, 관리자 대시보드와 홈페이지 Google 광고 적용 기준은 [GEO 방문 이벤트·관리자 대시보드 설계](geo-analytics-admin-design.md)를 따른다.

## 비용 가정 (실측 전)

R2 Standard 저장 단가 $0.015/GB-month, 10GB 무료 가정(공식 요금 재확인). 30,000대 × (20장 × 250KB + 문서 500KB) = 165GB, 약 $2.33/월 저장료. 100만 대 누적 시 5.5TB, 약 $82.35/월. 원본 평균 크기, 신규 유입, 변경 버전, 요청, AWS egress, 로그, 세금 및 공개본/백업 비용 별도. 사진은 임의 손실 압축하지 않고 원본 유지, 공개 파생본은 필요 시 생성한다.

## 구현 순서와 완료 조건

1. [첫 변경] core에 순수 Archive 도메인 및 포트, SHA-256 기반 저장 유스케이스와 테스트 추가. 운영 배치 연결 없음.
2. 계약 범위/원천 실응답 표본 및 파일 평균 크기·신규 유입 측정. 문서/이미지 권한 승인 단위 확정. 소스 정규화/검증/fetcher 및 R2 private adapter, DynamoDB 별도 Asset repository 구성. 로컬/테스트 환경에서 멱등·실패 복구 검증.
3. 별도 AssetSyncJob과 스케줄/지표. 승인된 범위의 기존 활성/비활성 차량 backfill; 원천 요청량 제한과 예산 설정. 비활성 차량의 원본이 이미 삭제된 경우 과거 자료 복원 보장 못 함.
4. UploadCar provider 추상화 및 기존/신규 비교, 검증 후 feature flag 전환. 기존 처리량/성공률 회귀 확인.
5. 공개 Projection/권한 정책/광고 필수 정보 및 GEO SSG, 공개 Asset 제공/철회 검증, 테스트 사이트 배포.
6. 공통 상담 창구 설정과 승인된 계약 데이터 확보 후 운영 공개, 검색 등록 및 측정.

## 검증/미확정

- 계약 원문, 원천 URL 접근 조건, 실제 파일 크기, iframe 응답 타입, 광고 권한, 차량 소재지/가격 규칙, AWS 비용/네트워크, 월 신규 유입은 미확인.
- 첫 작업에는 실제 원천 요청, R2/DynamoDB 리소스 생성, 프로덕션 자격증명, 스케줄 활성화, 기존 배치 변경을 포함하지 않는다.
- 기존 테스트: ./gradlew :core:test :core:ktlintCheck ; 이후 ./gradlew check. 커넥터 작업에서 실행 환경이 없으면 실행 여부를 명시하고 CI 결과를 확인한다.

## 2단계 로컬 구현

- `HttpAssetImageFetcher`는 설정에서 승인된 HTTPS 호스트의 JPEG/PNG를 지원한다. 호출자는 원천 상세 페이지의 기준 URL과 매물·URL별 수집 허용 정책을 전달한다. 리다이렉트마다 두 조건을 다시 확인한다. 기본 전송 제한은 20초·10MiB이며, 디코딩은 2천만 픽셀까지 허용한다. 403/429는 상태와 `Retry-After`를 호출자에 전달한다.
- `R2AssetArchiveStorage`는 비공개 버킷에서 조건부 PUT과 전송 무결성 검증용 Content-MD5를 사용한다. 기존 객체가 있으면 SHA-256 메타데이터, 길이, MIME을 확인한다. 호출자가 비공개 버킷과 R2 전용 자격증명을 제공하고 클라이언트를 닫는다.
- 2026-12-04에 `bcar-image-storage`에서 실제 어댑터를 검증했다. 최초 PUT이 성공했고, 같은 키에 다른 바이트를 조건부 PUT하면 HTTP 412가 반환됐다. 같은 바이트의 재저장은 성공했으며, GET으로 원본과 SHA-256 메타데이터를 확인했다. 검증용 객체를 삭제한 뒤 HEAD 404를 확인하고 단기 계정 토큰을 폐기했다.
- `DynamoDbAssetReferenceRepository`는 별도 테이블의 문자열 키 `listingId`(파티션)와 `referenceId`(정렬)를 사용한다. 정렬 키는 유형, 순서, SHA-256, 원천 URL을 바탕으로 계산한다. 실패 후 재시도와 같은 바이트의 재수집은 최초 저장된 시각을 유지한다. `listingId`는 호출자가 확정된 원천 매물 식별 정책에 따라 제공한다.
- 2026-12-04에 개발용 Terraform으로 `bcar-dev-asset-references`를 생성했다. 서울 리전에서 테이블이 활성 상태이며 삭제 보호와 시점 복구가 켜져 있고 TTL이 꺼져 있음을 확인했다.
- `bcar-dev` 시크릿의 현재 버전에 검증된 개발용 R2 자격증명과 공용 버킷 설정을 추가했다. 사용할 속성은 `bcar.asset.r2.access-key-id`, `bcar.asset.r2.secret-access-key`, `bcar.asset.r2.endpoint`, `bcar.asset.r2.bucket`이다. 개발용 토큰의 만료는 2027-03-04 21:35 KST다. 운영 연결 시 전용 `bcar-prod-asset-r2` 시크릿에 운영용 키와 공용 버킷·엔드포인트를 설정한다.
- 현장 검증에는 승인된 원천 호스트·계약 및 샘플이 필요하다. 실제 파일 형식·용량과 문서 응답 유형을 확인한 뒤 지원 형식을 확장한다. 주기적 재검증과 백오프·실패 기록은 AssetSyncJob에서 연결한다.

## AssetSyncJob

- `bcar-dev-asset-sync-job`은 개발 ECR의 `asset-sync` 이미지 태그와 별도 실행 역할을 사용한다. 참조 테이블의 `PutItem`, 합성 검증에 사용하는 `asset-probe:*` 참조의 조회·삭제, `bcar-dev` 시크릿 조회를 허용한다. 수동으로 제출하며 기존 잡 체인과 연결하지 않는다.
- `--job=asset-sync --next=false` 실행에는 수집·보관이 승인된 `bcar.asset.images` 항목을 1~100개 제공한다. 항목은 `listing-id`, `source-url`, `order`, `base-uri`, `allowed-urls`를 포함한다. `allowed-urls`에는 실제 요청 URL과 승인된 리다이렉트 목적지를 각각 정규화된 절대 HTTPS URL로 적는다. 작업은 목록 순서대로 진행하고 실패하면 정지한다. 기존 참조를 유지한 채 같은 입력을 재실행할 수 있다.
- `--job=asset-sync --next=false --asset-probe=true`는 이미지 입력 목록을 비운 상태에서 실행한다. 합성 PNG를 `probes/sha256/`에 두 번 저장해 R2 원본과 DynamoDB 참조가 유지되는지 확인하고, 검증용 객체와 참조를 정리한다.

### 기존 차량 한 대 지정

- `--job=asset-sync --next=false --car-number=12가1234` 또는 `--job=asset-sync --next=false --listing-id=12345678`로 한 대를 선택한다. `--listing-id`에는 원천 매물 번호인 `detailPageNum`(m_no)을 넣는다. 차량번호는 기본키, 매물 번호는 개발용 `detailPageNum-index`로 조회한다. 두 방식 모두 현재 차량 레코드의 `detail.images`만 읽으며 사진 순서를 유지한다. 한 매물 번호가 여러 차량에 연결되어 있으면 차량번호를 지정한다.
- `--asset-dry-run=true`를 붙이면 차량 조회와 저장된 사진 개수만 확인한다. 사진 다운로드와 아카이브 쓰기는 실제 실행에서 수행한다.
- 실제 실행에는 수집·보관이 승인된 `bcar.asset.vehicle-source.base-uri`와 `bcar.asset.vehicle-source.allowed-image-hosts`를 설정한다. DB의 HTTP 주소도 승인된 호스트의 HTTPS로 요청한다. DynamoDB에는 `thebestcar:{detailPageNum}`, 차량번호, 입력 URL, 실제 응답 URL, 사진 순서를 기록한다.
- 원천 매물 번호 변경 이후에는 기존 사진을 새 번호에 연결하지 않도록 상세 데이터를 재수집 대상으로 돌린다. 기존에 저장된 사진 주소가 원천의 최신 사진인지, 과거에도 정확한 매물과 연결돼 있었는지는 별도 확인이 필요하다.

### 기존 차량 사진을 묶음으로 수집

- 개발 Batch의 `--job=asset-sync --next=false --asset-backfill=initial-dev`는 DynamoDB 차량 레코드를 기본 10건씩 읽고, 그중 활성 차량의 승인된 사진 URL을 순서대로 처리한다. `--asset-backfill-limit=1`부터 `25`까지 한 실행에서 읽는 레코드 수를 조절할 수 있다.
- 단건 수집과 동일한 `bcar.asset.vehicle-source.base-uri`, `bcar.asset.vehicle-source.allowed-image-hosts`를 전달한다. `--asset-dry-run=true`를 붙이면 첫 묶음의 차량·사진 수를 읽기 전용으로 확인한다.
- 실제 실행은 차량별 완료 위치를 참조 테이블의 `asset-backfill:{실행 ID}`에 저장한다. 같은 실행 ID와 원천 설정으로 이어서 제출한다. 같은 실행 ID에 대한 동시 동작을 막는다. Batch가 강제 종료되어 실행 잠금이 남으면 처음 잠금을 획득한 시각에서 최대 35분 뒤에 같은 ID로 재개할 수 있다.
- 각 원천 HTTP 요청 전에 1초를 대기한다. 404·410은 원본이 없는 사진으로 집계하고 다음 사진을 처리한다. 403·429 및 기타 오류는 해당 차량에서 중단한다. 이전에 완료한 차량은 넘어가며, 재개한 차량에서 다시 받은 사진은 동일 바이트일 경우 기존 R2 물체와 참조를 재사용한다. 실행 결과는 사진 수와 처리 바이트를 출력한다. 처리 바이트에는 재사용한 파일도 포함된다.
- 진행 중인 차량 테이블을 읽으므로 최초 수집은 특정 시점의 스냅샷을 보장하지 않는다. 스캔 시작 후 추가·변경된 레코드는 이후 신규·변경 수집 단계에서 처리한다.

### 운영용 수동 수집

- 운영 Terraform은 `bcar-prod-asset-references`, `bcar-prod-asset-sync-job`, 전용 실행 역할, R2 자격증명용 `bcar-prod-asset-r2` 시크릿을 만든다. 운영 차량 테이블은 기존 기본키 조회와 스캔을 사용한다. 운영 잡은 `--car-number`나 `--asset-backfill`로 실행한다. 사진과 기록부 수집은 차량을 처리하기 직전에 DynamoDB의 현재 활성 상태와 상세 URL을 다시 조회한다.
- Cloudflare R2의 **Account API token**을 만들고 **Object Read & Write**를 `bcar-image-storage` 한 버킷으로 제한한다. 발급한 Access Key ID와 Secret Access Key, R2 HTTPS 엔드포인트, 버킷 이름을 운영 전용 시크릿의 `bcar.asset.r2.access-key-id`, `bcar.asset.r2.secret-access-key`, `bcar.asset.r2.endpoint`, `bcar.asset.r2.bucket`에 넣는다. [Cloudflare R2 인증 안내](https://developers.cloudflare.com/r2/api/tokens/)
- 첫 운영 실행은 승인된 호스트와 기존 상세 페이지 기준 주소를 지정하고, `--job=asset-sync --next=false --asset-backfill=prod-pilot --asset-backfill-limit=2 --asset-dry-run=true`로 대상으로 잡힌 차량과 사진 수를 확인한다. 같은 실행 ID로 실수집 한 건씩 두 번 실행해 처리 시간·바이트, 참조 기록과 진행 위치를 확인한 뒤 전체 수집 범위를 검토한다.

### 운영 활성 차량 병렬 수집

- Step Functions의 `bcar-prod-asset-backfill`을 수동으로 시작한다. 두 작업으로 시험할 때의 입력은 `{"runId":"prod-active-initial","firstShard":0,"lastShard":1,"maxConcurrency":2}`다. 전체 실행은 구간 0~999를 지정한다. DynamoDB가 차량번호를 기준으로 구간을 나누고, Batch 작업 하나가 해당 구간의 활성 차량을 처리한다. 한 실행에서 동시 작업 수는 1~4개다. 초기 운영 검증은 2개 작업으로 시작한다.
- 작업마다 `asset-backfill:shard:{runId}:{shard}`에 진행 위치가 남는다. 실패한 실행을 다시 시작하거나 같은 ID와 구간으로 제출하면 완료된 구간은 즉시 종료하고, 나머지는 마지막 완료 차량 다음부터 이어간다. 이전 순차 수집과 구간별 기록은 별개다. 동일한 바이트와 참조는 기존 R2 원본 및 DynamoDB 기록을 재사용한다. 각 운영 Batch 작업의 실행 한도는 90분, 강제 중단 후 실행 잠금은 최대 95분이다.
- 운영 사진 수집 잡은 `asset-request-gate:thebestcar`, 기록부 수집 잡은 `asset-request-gate:inspection:carmodoo` 파티션의 `source` 기록을 공유한다. 각 기록의 숫자 속성 `requestIntervalMs`가 해당 종류의 요청 시작 간격을 정한다. 허용 범위는 250~10,000ms이며 속성을 제거하면 기본값 1,000ms를 사용한다. 이 간격은 BCAR의 설정이다. 403·429가 오면 `pausedStatus` 및 `pausedAt`을 기록해 이후 요청을 막는다. 원천 응답과 재개 가능 시점을 확인한 뒤 두 속성을 제거하고 같은 ID로 재개한다. 404·410은 해당 파일이 없는 것으로 집계한다.

### 사진 저장 비용 실측

- 개발 Batch에서 실제 차량 한 대의 사진 19장을 보관했다. R2 원본 합계는 2,244,532바이트로, 장당 평균 약 118KB다. 아래 추정은 이 차량 한 대에서 얻은 평균을 사용한다.
- `bcar-image-storage`는 R2 Standard 등급이다. 총 저장량을 한 달 유지하고 계정의 무료 10GB-month를 사용할 수 있다고 가정한다. 월 저장료는 과금 단위로 올림한 GB-month에서 무료분을 차감한 뒤 $0.015를 곱한다. 조건부 PUT에서 이미 저장된 파일을 발견해 HTTP 412를 받아도 쓰기 요청 수에 포함된다. [Cloudflare R2 요금표](https://developers.cloudflare.com/r2/pricing/)

### 등록용 사진 공급자 비교

- 등록 폼은 `CarImageProvider`를 통해 사진을 받는다. 기본 공급자는 기존 URL의 앞 16장을 원래 순서로 받는다. `upload.image-shadow.enabled=true`인 환경에서는 이 바이트의 SHA-256과 매물 번호·차량번호·원천 URL·원래 사진 순서를 사용해 보관된 버전을 찾는다. 같은 URL이 A→B→A로 바뀌어도 현재 원천의 A와 일치하는 버전을 비교한다.
- 비교 모드는 이미 다운받은 사진으로 키를 만들어 DynamoDB를 한 번에 읽고, 해당 R2 원본의 길이·형식·해시를 확인한다. 비교 로그에 일치 수, 참조 미등록 수, R2 원본 누락 수를 남긴다. 등록 폼에는 원천에서 읽은 사진을 전달한다.
- 비교 모드는 기본 비활성이다. 검증용 환경에 `upload.image-shadow.reference-table`과 `upload.image-shadow.r2`의 버킷·엔드포인트·키를 설정한다. 해당 참조 테이블의 `dynamodb:BatchGetItem`과 버킷의 Object Read 권한을 사용한다. 운영에서 R2 바이트를 등록에 사용하기 전에는 기존 채널 재사용 권한과 비교 결과를 확인한다.

### 등록 잡의 R2 사진 사용

- 사진 수집 잡은 차량의 승인된 URL 처리를 마치고 R2 원본과 사진 참조를 저장한 뒤, DynamoDB에 사진 순서별 버전을 한 번에 기록한다. 기록은 `asset-current:thebestcar:{매물 번호}` 파티션에 차량번호 해시를 정렬 키로 사용한다. 수집 잡은 원천 사진 URL 전체의 순서와 관측 시작 시각을 함께 저장한다. 같은 URL이 A→B→A로 바뀌면 기록이 다시 A를 가리키며, 늦게 끝난 오래된 수집은 최신 기록을 덮어쓰지 않는다.
- 매물 등록 잡은 `upload.image-shadow.enabled=true`에 `upload.image-shadow.prefer-archive=true`를 함께 설정했을 때 R2 사진을 우선 읽는다. 등록 잡은 차량번호·매물 번호·현재 사진 목록을 대조한 뒤, 폼에 첨부할 앞 16장 모두의 참조와 원본 해시를 확인한다. 이 중 하나라도 확인할 수 없으면 등록 잡은 해당 차량의 사진 전체를 기존 원천 공급자에서 받는다.
- 기존 수집분에 현재 버전 기록이 없으면, 매물 등록 잡은 각 사진 순서와 원천 URL에 저장된 버전이 하나씩인 경우 그 사진을 사용한다. 사진 버전이 여러 개이거나 기록된 현재 사진 목록과 차량 사진 목록이 다르면 등록 잡이 원천 사진을 받는다.
- 운영 Terraform의 `asset_upload_prefer_archive_enabled`는 `bcar-prod-sync-upload-job`에 `upload-r2-preferred` 프로필을 적용한다. 이 잡을 사용하는 모든 계정에 같은 사진 선택 규칙이 적용된다. 전용 역할은 운영 차량 상태를 동기화하고 다음 계정의 잡을 제출하며, 사진 참조 테이블과 R2 자격증명 시크릿은 읽기 권한으로 접근한다.
- 운영 매물 등록 잡은 R2를 사용하면 `Loaded archived upload photos`, 보관본 조회를 시도한 뒤 원천 사진으로 전환하면 `Using source upload photos`를 남긴다. 전환 로그에서 `reason`은 현재 버전 조회 불가, 버전 불일치, 개별 참조 누락, R2 객체 누락, 지원하지 않는 파일 형식, 시간 초과, 읽기 오류를 구분한다. `listing`은 원천 매물번호, `photoOrder`는 문제가 있는 사진의 1부터 시작하는 순서, `elapsedMs`는 보관 참조와 R2 사진을 조회하는 데 걸린 시간이다.
- R2 우선 사용을 되돌릴 때는 `asset_upload_prefer_archive_enabled=false`로 설정하고 운영 Terraform을 적용한다.

### 운영 등록 폼 드라이런

- 운영 Terraform을 적용하면 `bcar-prod-upload-r2-preview-job`과 전용 실행 역할, `bcar-prod-upload-r2` 시크릿이 생긴다. 이 역할은 차량·사진 참조를 조회하고 실행에 필요한 시크릿을 읽는다.
- Cloudflare R2 **Account API token**의 **Object Read only** 권한을 `bcar-image-storage` 버킷으로 제한한다. 운영 시크릿 `bcar-prod-upload-r2`에는 `upload.image-shadow.r2.endpoint`, `upload.image-shadow.r2.bucket`, `upload.image-shadow.r2.access-key-id`, `upload.image-shadow.r2.secret-access-key`를 JSON 키로 저장한다.
- GitHub Actions의 **Preview R2 photos in production registration form**에서 교차로 계정 ID와 그 계정에 할당된 활성 차량의 차량번호를 입력한다. 매물 등록 잡은 해당 차량이 새로 등록 가능한지 확인하고, R2에서 확인한 사진을 원래 순서대로 교차로 폼에 첨부한 뒤 제출 직전에 멈춘다. 매물 상태는 DynamoDB에 저장하지 않는다. 차량이 등록 대상이 아니거나 R2 사진을 모두 확인할 수 없으면 실행은 실패한다.
- 실행이 성공하면 Batch 로그에 `Loaded archived upload photos`, `Attached ... photos to the registration form`, `R2 form preview completed`가 차례로 남는다.
- 실제 단건 등록 시험은 검증 전용 Batch 잡에서 `--job=sync-upload --next=false --user=<계정> --car-number=<차량번호> --archive-pilot=true --listing-id=<원천 매물 번호>`로 실행한다. 잡은 지정 차량의 매물 번호를 검증하고, 보관된 R2 사진으로 무료 등록을 제출한 뒤 교차로 관리 목록에서 해당 차량을 확인한다. 일반 매물 등록 잡은 이후 동기화에서 DynamoDB 상태에 게시 결과를 반영한다.

### 신규·변경 상세 사진의 자동 보관

- 운영 이미지를 게시한 뒤 Terraform에서 `asset_incremental_enabled`를 적용한다. 차량 상세 수집 잡은 활성 차량의 상세 정보와 사진 수집 요청을 DynamoDB 트랜잭션 한 번으로 저장한다. 사진 수집 요청은 환경의 사진 참조 테이블 `asset-photo-queue:thebestcar` 파티션에 차량당 하나로 남긴다. 사진 수집 잡은 차량번호·원천 매물 번호·URL 순서를 다시 확인하고 현재 차량에 해당하는 요청을 처리한다.
- 운영 Scheduler는 15분마다 독립된 `asset-sync --asset-incremental=true` 배치를 시작한다. 사진 수집 잡은 한 번에 최대 20대를 처리하고, 기존 R2 버킷과 원천 공통 요청 제한을 사용한다. 개별 처리 실패는 30분 뒤 재시도할 수 있도록 남긴다. 원천이 403·429를 반환하면 수집 잡이 해당 실행을 멈추고 기존 요청 정지 상태를 적용한다.
- 차량 수집 잡이 이미 보유한 상세를 새로 확인하는 시점은 기존 상세 수집 정책을 따른다. 자동 보관은 상세를 새로 저장한 차량에서 시작한다. 매물 등록 잡은 R2 우선 모드를 켠 환경에서 완전한 보관 목록이 준비되면 그 사진을 사용한다.

### 성능·상태점검기록부 원본 보관

- 차량 상세 수집 잡은 활성 차량의 상세를 저장할 때 카모두 공식 인쇄 페이지에 해당하는 `carCheckSrc`를 확인하고, 기록부 수집 요청을 같은 트랜잭션에 넣는다. 기록부 요청은 기존 참조 테이블의 `asset-report-queue:thebestcar` 파티션에 둔다. 기록부 수집 잡은 15분마다 최대 10대의 현재 차량번호·매물번호·기록부 링크를 확인한다. 카모두 기록부 요청 제한은 사진 요청 제한과 별개다.
- 카모두가 반환한 인쇄 HTML은 별지 제82호와 차량 등록번호가 일치해야 한다. 수집 잡은 HTML 응답 바이트를 비공개 R2에 먼저 저장한다. 열람 ZIP에는 같은 바이트를 `original.html`로, 원천의 이미지·스타일·스크립트를 `source-assets/`에 넣는다. ZIP 안의 `SHA256SUMS`는 원문과 첨부 파일의 해시를 기록하며, 격리된 `view.html`은 네트워크 없이 같은 페이지를 열람하는 데 사용한다. 검증된 PDF나 JPEG·PNG 응답은 파일 그대로 보관한다.
- 기록부 수집 잡은 기존 비공개 R2 버킷의 `inspection/sha256/`에 저장한다. DynamoDB 참조에는 원본 `PERFORMANCE_REPORT` 또는 열람본 `PERFORMANCE_REPORT_SNAPSHOT`, 원천 매물 번호, 차량번호, 원천 링크, 실제 받은 링크, 수집 시각, 해시와 R2 키를 남긴다. 같은 바이트의 재수집은 중복 저장하지 않고 내용이 바뀌면 새 버전을 추가한다. GEO는 현재 활성 차량의 매물번호와 원천 기록부 주소에 맞는 원본을 가져와 표시한다.
- 이미 상세가 저장된 활성 차량은 운영의 자산 수집 잡에 `--job=asset-sync --next=false --asset-inspection-report=true --car-number=<차량번호>`로 지정한다. 같은 방식의 백필은 차량번호 대신 `--asset-backfill=<실행ID> --asset-backfill-limit=10`을 사용하며, 같은 ID로 재실행하면 다음 페이지에서 이어서 수집한다. `--asset-dry-run=true`는 저장된 대상 링크만 확인한다.

- 기존 활성 차량의 대량 수집은 기존 `bcar-prod-asset-backfill`에서 `assetKind`를 `inspection-report`로 지정한다. 첫 실행은 `{"runId":"report-active-first","assetKind":"inspection-report","firstShard":0,"lastShard":1,"maxConcurrency":2}`로 검증한다. 전체 범위는 0~999이며 동일 실행 ID로 이어서 실행할 수 있다. 기록부 진행 위치는 사진 백필 및 신규 기록부 큐와 분리한다.
- 차량 큐 백필은 같은 Step Functions에서 `{"mode":"vehicle-queue","runId":"active-vehicle-v1","maxConcurrency":4}`처럼 시작한다. 차량 큐는 동시에 최대 8개 Batch 작업을 실행할 수 있다. 각 백필 작업자는 차량 사진이나 기록부 부속 파일을 최대 3개까지 동시에 받을 수 있다. 각 HTTP 요청은 해당 원천의 공용 요청 간격을 적용한다. 시드 잡은 활성 차량만 작업으로 기록하고, 작업자는 최신 활성 상태와 매물·사진 목록·기록부 주소를 다시 확인한다. `assetKind`를 지정하면 해당 종류의 큐를 처리한다. 실패 후 같은 실행 ID로 재실행하면 완료된 스캔과 남은 작업을 이어 쓴다.
- 차량 큐의 사진 작업자는 현재 사진 참조와 R2 키·크기·해시 메타데이터가 일치하는 장을 재사용하고 빠진 장을 요청한다. 기록부 작업자는 같은 차량·매물·주소의 원본을 확인하고 HTML이면 원본과 일치하는 열람 ZIP까지 검증한 뒤 재사용한다. 정기 수집은 새 관측을 그대로 처리하므로 같은 URL에서 사진이나 기록부가 바뀌는 이력도 계속 남는다.
- 차량 큐 작업자는 일시 실패한 요청을 차량별로 남기고 계속 처리한다. 준비된 요청이 없고 재시도나 작업 잠금 해제를 기다리는 요청만 있으면 상태 머신이 5분 뒤 큐를 다시 확인한다. 원천 403·429는 기존 요청 정지 정책을 따른다.

### GEO 정적 사이트 생성기

- `geo-publisher` 모듈은 승인 데이터에서 매물 목록과 상세 HTML, 구조화 데이터, sitemap을 생성한다. 생성기는 `active`와 `approvedForPublicDisplay`가 모두 참이고, 연식·가격·주행거리·확인 시각이 유효한 매물을 고른다. 생성기는 사진마다 공개 승인을 확인하며 승인된 사진이 하나 이상 있는 매물만 출력한다. 상세 페이지는 승인된 사진을 입력 순서대로 표시한다. 운영 수집 데이터와 업로드 잡은 기존 경로에서 실행된다.
- 홈 `/`은 수원 BCAR 소개와 최근 확인한 공개 매물 최대 세 대를 보여준다. 방문자는 홈에서 전체 매물과 공통 구매 상담으로 이동할 수 있다. 목록 `/cars/`은 전체 매물의 검색·필터·정렬을 제공하며, 개별 상세는 `/cars/{publicId}/`에서 제공한다.
- `./gradlew :geo-publisher:run --args='--sample /tmp/bcar-geo-preview'`로 예시 매물 네 대를 생성한다. `python3 -m http.server 3000 --directory /tmp/bcar-geo-preview`로 홈 `/`, 목록 `/cars/`과 상세 `/cars/v7m2q9/`를 확인할 수 있다.
- 승인 데이터 미리보기에는 `./gradlew :geo-publisher:run --args='/path/catalog.json /path/approved-assets /path/new-output'`를 사용한다. 입력 형식은 [예시 카탈로그](../geo-publisher/src/main/resources/sample/catalog.json)를 참고한다. 운영에서 사용할 사진은 이미지별 파일로 준비하고 `tile` 없이 전달한다. `publicId`는 차량번호·차대번호·원천 매물 번호와 별도로 발급한다. `site.baseUrl`은 canonical URL과 sitemap 기준이 되는 HTTPS 주소다.
- 상세 화면은 차량 기본정보, 옵션, 성능·상태점검기록부 순서로 정보를 표시한다. 수집된 `hasAccident` 값은 `유사고`와 `무사고`일 때만 사고 여부를 확정해 보여준다. 공개용 카탈로그의 `options`에는 확인된 옵션 이름을 배열로 넣는다. 상세 사진을 누르면 화면 크기에 맞춘 사진 열람 화면이 열리며, 방문자는 양옆의 화살표로 사진을 넘길 수 있다.
- 차량 상세 수집 잡은 원천 기록부 참조를 차량 상세 `carCheckSrc`에 저장한다. GEO 생성기는 보관된 원본과 매물 연결을 대조하고 일치한 기록부를 `reports/{publicId}/`에 출력한다. 보관 기록이 연결되지 않은 차량은 상세에 미연결 상태를 표시한다. [차량별 기록부 출처와 보관](geo-inspection-provenance.md)
- 생성기는 성공한 결과를 새 디렉터리에 기록한다. 출력은 현재 검색 색인 차단 메타를 포함하는 검토본이다. 운영 데이터 연동, 가격과 광고 필수 정보 확인, 실제 상담과 공개 배포는 이후 단계에서 연결한다.

### 비공개 활성 매물 갱신

- 운영 수집 잡이 끝나면 EventBridge가 완료 시각을 기록한다. 5분 간격 확인이 겹친 완료 신호를 모아 `bcar-prod-geo-refresh` CodeBuild를 실행한다. 빌드 도중 새로운 수집이 완료되면 다음 확인에서 이어서 게시한다. 수동 갱신은 `Refresh private GEO inventory` 워크플로로 실행할 수 있다.
- 활성 매물의 기본 정보와 현재 사진 참조를 대조해 목록을 생성한다. 매물은 기록부 열람 ZIP이 없어도 목록과 상세에 표시한다. 기록부 영역은 현재 원본과 검증된 ZIP이 짝을 이루는 경우에만 상세에 표시한다. 이전 게시와 동일한 기록부 열람본은 재사용한다.
- 생성기는 `inventory.bcar-geo-inventory-review.pages.dev`만 대상으로 HTML을 만든다. 사진 원본은 기존 R2 경로에서 읽고, 변경된 사이트 파일과 경로 목록은 같은 비공개 버킷의 `geo-preview/inventory/`에 저장한다. 마지막에 현재 목록을 가리키는 파일을 갱신한다. 이전 배포에서 볼 수 있던 매물이 비활성화되면 최신 목록과 상세 주소에서 빠지고, 최신 목록을 사용하는 상담 API도 새 문의를 거절한다.
- GEO 갱신은 아직 판정이 없는 사진을 실행당 최대 300개 해시까지 검사한다. Tesseract가 한글·영문을 읽고, 전화번호와 상담 문구가 함께 있거나 서로 다른 종류의 홍보 문구가 두 가지 이상이면 해당 사진을 갤러리에서 제외한다. 애매하거나 아직 검사하지 않은 사진은 표시한다. 모든 사진이 제외된 매물은 기본 정보·기록부·상담을 계속 제공하고 사진 자리에 준비 중 안내를 표시한다.
- GEO는 사진 SHA-256별 판정 코드만 R2의 `geo-preview/photo-review/v1/`에 저장한다. 같은 사진은 다시 읽어 OCR하지 않는다. OCR 원문과 인식한 연락처는 저장하거나 로그에 남기지 않는다. 사진 원본과 운영 매물 등록 잡은 기존 흐름을 따른다. `python tools/geo_refresh_preview.py --ocr-only --limit 30 --ocr-limit 200`은 비공개 R2를 읽어 건수만 출력하는 표본 검증이다.
- 관리자 대시보드의 **사진이 제외된 매물**에서 매물 상세 링크, 제외된 사진 수와 전체 사진 수, 사유를 확인한다. **사진 전부 제외**로 좁혀 볼 수 있다. 관리자는 현재 GEO 목록과 같은 R2 갱신본의 집계를 보고, OCR 원문은 집계에 포함하지 않는다.
- Pages의 미리보기 환경에서만 `GEO_PREVIEW_BUCKET`을 기존 R2 버킷에 연결한다. `inventory` 브랜치의 Pages Functions는 전체 경로에 적용한다. Cloudflare Access로 로그인한 담당자는 문의함에 접근할 수 있고, 데모 계정은 차량과 기록부를 읽을 수 있다. 워크플로를 머지한 뒤 `gh workflow run geo-preview.yaml`로 즉시 갱신할 수 있다.
- Pages에서 사이트 공통 문의함을 쓸 때 `site.consultationInbox`를 활성화한다. 폼은 공개 매물번호, 연락처와 문의 내용을 저장해 접수번호를 반환하며 관리자는 Access로 보호된 문의함에서 처리한다. 기존 HTTPS 폼 수신 방식은 `site.consultationUrl`을 사용한다. 상담 설정이 없는 카탈로그와 `--sample`은 정적 상담 미리보기로 동작한다. [상담 접수와 관리자 문의함](geo-consultation-inbox.md)

### 카모두 연결 사이트 자료 검증

- `tools/carmodoo_source_stage.py`는 수원카, No.1 K-CAR, 진영민, 믿음, 포카리, 인생, 고준용, 으뜸, 한기사중고차 중 한 곳을 선택해 공개 매물 목록에서 상세를 조회한다. 공개 목록에서 관측한 차량 중 상세의 차량번호, 순서가 있는 사진 URL, 카모두 기록부 URL을 모두 확인한 매물을 내부 연결 후보로 만든다.
- `beautifulsoup4`를 설치한 Python 환경에서 `python tools/carmodoo_source_stage.py --source no1-kcar --limit 3`으로 집계만 확인한다. `--output`으로 원천 매물 키와 자료 링크를 내부 파일에 저장할 수 있다.
- 운영에 적용한 뒤 `bcar-prod-asset-backfill`에서 한 번에 사이트 한 곳과 공개 목록 한 페이지를 지정한다. No.1 K-CAR 첫 페이지의 상세 세 건을 확인하는 첫 실행 입력은 아래와 같다. 다음 페이지 또는 사이트에는 새 `runId`를 부여한다. 수원카는 홈페이지 목록 한 페이지만 제공한다. 같은 입력과 `runId`로 재실행하면 시드와 남은 큐를 이어 쓴다.

  ```json
  {"mode":"vehicle-queue","runId":"no1-kcar-p1-pilot","maxConcurrency":2,"source":"no1-kcar","page":1,"limit":3}
  ```

- 시드 잡은 원천 상세에서 확인한 차량번호가 현재 활성 차량과 일치하고, 동일한 공식 기록부 주소 또는 서로 다른 카모두 사진 주소 두 개가 일치할 때만 작업을 큐에 넣는다. 사이트별 매물번호는 별도로 보관한다. 작업자는 현재 활성 상태, 운영 매물번호, 사진 목록과 기록부 주소가 시드 이후 바뀌지 않았는지 확인한다.
- 사진·기록부 작업자는 주소가 일치하는 R2 보관본을 검증하고 재사용한다. 각 사이트의 보관 참조는 `carmodoo:<사이트>:<매물번호>`에 기록한다. 사이트 상세와 자체 사진은 사이트별 한도를, 카모두 공용 사진과 기록부는 해당 공용 한도를 쓴다. 기존 운영 상세와 정기 수집·매물 등록 설정은 독립적으로 동작한다.

## 2026-12-11 운영 감사 후속 핸드오프

### 상세 수집 배정

02:00 KST 운영 체인에 상세 잡 8개가 제출됐다. 진영민 샤드는 타임아웃 후 다음 홉에서 완료했다. 인생 2대, 으뜸 2대, 한기사 1대가 사진과 기록부 큐에 들어갔다. [상세 배치 감사](https://github.com/wns312/bcar-kotlin/actions/runs/48678645818)

TLS 인증서 오류로 보고된 경기카를 정기 상세 배정, 사이트별 큐, 스테이징 입력에서 제외한다. 기존 경기카 보관 기록과 원천 식별자는 보존한다. 운영 정기 상세 체인의 7개 샤드는 각각 한 사이트를 시도하며, 매물 확인이 불가능하면 기존 더베스트카 경로를 사용한다. 운영 적용 시에는 기존 8샤드 체인이 종료된 뒤 새 이미지와 워크플로 정의로 전환한다. 수동 상세 잡에 같은 구성을 사용하려면 Admin의 `detail_shards`에 7을 지정한다.

| 샤드 | 상세 원천 |
| --- | --- |
| 0 | No.1 K-CAR (`no1-kcar`) |
| 1 | 진영민 (`jym`) |
| 2 | 포카리 (`pocari`) |
| 3 | 인생 (`insaeng`) |
| 4 | 고준용 (`gojunyong`) |
| 5 | 으뜸 (`eutteum`) |
| 6 | 한기사 (`hangisa`) |

### 운영 기록에서 확인한 자산 누락

00:25 UTC의 읽기 전용 감사가 활성 차량 22,230대의 현재 자료를 대조했다. 아래 R2 전수 집계의 파일 확인 기준은 키와 길이다. 파일 해시와 문서 내용은 02:00 KST 대상 5대 및 별도 표본 12대에서 확인했다. [운영 자산 감사](https://github.com/wns312/bcar-kotlin/actions/runs/48680725636) · [큐 대상 5대 검증](https://github.com/wns312/bcar-kotlin/actions/runs/48681306664)

| 자산 | 확인된 누락 | 운영 기록과 복구 분류 |
| --- | ---: | --- |
| 사진 | 1,937장 | 허용된 425,133장 중 423,196장이 R2에 있었다. 1,884장은 현재 매물·차량·순서·URL로 사용할 참조를 결정하지 못했고, 53장은 참조가 있지만 R2 객체가 없었다. 전자는 참조 미등록이나 참조 버전 불일치 등을 포함한다. 사진 목록 해시가 다른 현재 버전 기록은 0건이었고, 집계에는 세부 원천 응답 사유가 없다. |
| 기록부 원본 | 546건 | 공식 인쇄 주소가 있는 20,678대 중 20,132대에 일치하는 참조와 R2 원본이 있었다. 누락 546대에는 유효한 일치 참조가 없었다. 미수집, 원천 응답 오류, 본문 검증 실패의 개별 건수는 집계에 남아 있지 않다. |
| 열람 ZIP | 4,701건 | 원본과 ZIP을 함께 보관한 차량은 15,431대였다. 4,701대는 HTML 원본만 보관됐다. 이 수치에는 원본 누락 546대가 포함되지 않는다. |

사진 URL 22개와 공식 인쇄 주소 규칙을 충족하지 못한 기록부 링크 1,509개는 집계 대상에서 제외됐다. 기록부 링크가 없는 43대도 원본 누락 546건에 포함되지 않는다. 감사 시점의 사진 큐 85건과 기록부 큐 174건은 대기열 현황이며, 위 누락의 건별 사유를 제공하지 않는다. [운영 자산 감사](https://github.com/wns312/bcar-kotlin/actions/runs/48680725636)

**원본**은 발급처에서 받은 응답 바이트를 증빙과 검증에 쓰기 위해 비공개 R2에 보관한다. PDF·JPEG·PNG 원본은 자체 열람이 가능하다. **열람 ZIP**은 HTML 기록부용이며 원문, 부속 이미지·CSS·스크립트, 해시 목록 및 네트워크 접근을 제한한 `view.html`을 포함한다. 현재 GEO는 매물과 원본의 일치를 확인하고, 원본에 대응하는 ZIP을 검증한 매물에만 기록부 메뉴를 표시한다. [차량별 기록부 출처와 보관](geo-inspection-provenance.md)

큐에 들어간 차량 5대에서 사진 100장과 HTML 원본 5건의 해시를 확인했다. ZIP 3건은 내부 원문까지 대조됐다. 나머지 2건은 원본 저장 뒤 ZIP 생성 과정에서 `IllegalArgumentException`이 기록됐다. 당시 로그에는 예외의 세부 원인이 없어 특정 부속 파일이나 검증 조건까지 확인할 수 없다. 새 코드는 리소스 주소, 형식, CSS 외부 import, 개수·용량 제한과 원천 HTTP 상태처럼 확인 가능한 사유를 정해진 코드로 남긴다. [기록부 형식·수집 결과 감사](https://github.com/wns312/bcar-kotlin/actions/runs/48681609537)

### 승인 후 선별 복구

- 2026-12-13에 ZIP이 없는 보관 HTML 117건을 점검해 카모두 GIF 첨부, 파일명의 공백, 빈 이미지 자리 표시를 확인했다. ZIP을 만들 때 원본 HTML 바이트를 그대로 보존하고, 기존 허용 주소의 첨부만 검증해 포함한다.
- 원본 인쇄 페이지를 다시 요청하지 않고 ZIP만 복구할 때는 운영 자산 백필에 `mode=vehicle-queue`, `assetKind=inspection-report`, `snapshotRepair=true`, 새 `runId`, `maxConcurrency`를 전달한다. 현재 매물에 대응하는 HTML 원본이 하나이고 ZIP 참조가 없는 건만 대기열에 넣는다. 작업자는 R2 원본의 체크섬과 차량 정보를 검증한 뒤 같은 원본으로 ZIP을 생성한다.

- 운영 자산 Batch 정의에서 선정한 활성 차량 한 대에 `--job=asset-sync --next=false --asset-repair=true --car-number=<차량번호> --asset-dry-run=true`를 사용한다. 기록부는 `--asset-inspection-report=true`를 추가한다. 사진 Batch에는 기존 운영 설정과 동일하게 `--bcar.asset.vehicle-source.base-uri=https://thebestcar.kr/car/carView.html`와 `--bcar.asset.vehicle-source.allowed-image-hosts[0]=image.carmodoo.com`을 전달한다. 드라이런은 현재 매물과 저장본을 읽고 누락이나 재사용 여부만 출력한다.
- 처리 승인을 받은 차량은 같은 인자에서 드라이런을 해제한다. 사진은 현재 매물과 맞는 검증된 R2 참조를 재사용하고 허용 URL 중 빠진 순서만 요청한다. 이미 보관이 완료된 차량은 원천에 요청하지 않는다. 404·410, 빈 응답 및 사진 대신 반환된 HTML은 미복구로 집계한다. 차량 상세가 바뀌면 이전 상세의 사진 목록을 현재 버전으로 기록하지 않는다.
- 기록부는 현재 차량·매물·주소에서 원본이 유일하고 R2 바이트를 검증할 수 있을 때 재사용한다. ZIP에 같은 원본이 들어 있으면 그대로 사용한다. 원본만 남은 경우 새 인쇄 페이지 요청 없이 허용된 부속 파일로 ZIP을 만들고 원본 참조와 보관 시각을 유지한다. ZIP에 든 부속 파일은 복구 시점에 확인한 바이트다. 부속 파일 유실·검증 오류가 있으면 원본만 유지한다. 원본이 실제로 없는 경우에만 현재 공식 인쇄 주소를 사용하고, 버전이 모호하거나 원본의 무결성을 확인할 수 없으면 건너뛴다.
- 복구 실행에는 기존 HTTPS 검증, 원천 허용 정책, 요청 제한을 적용한다. 403·429 및 일시 오류는 성공으로 처리하지 않는다. 전체 누락의 복구 가능 건수는 저장본과 승인된 원천 응답을 건별로 확인한 뒤 집계한다.

기존 활성 차량 큐 백필의 기록부 작업자도 동일한 저장본 우선 로직을 사용한다. 승인 범위가 전체 활성 목록인 경우 새 실행 ID로 큐를 시드해 적용할 수 있다. 신규·변경 상세의 정기 수집은 원천을 새로 관측한다.

## GEO 정식 공개 준비 핸드오프

2026-12-13 15:38 UTC 기준, GEO는 Cloudflare Access와 검색 색인 차단을 적용한 비공개 검토 환경이다. 수집 후 자동 갱신과 관리자 문의함은 연결돼 있다. ZIP 복구 대상 4,649건 중 4,579건을 복구했고, 첨부 없음 51건과 지원 범위 밖 주소 19건을 제외했다. 비공개 GEO 매물 21,860대 중 19,885대에서 기록부를 볼 수 있었다. 이 수치는 공개 대상 선정 전에 확인한 운영 현황이다. [운영 확인](https://github.com/wns312/bcar-kotlin/actions/runs/49128988762)

1. **운영 도메인과 담당자를 확정한다.** 운영 주소는 `https://bcarmotors.com/`이다. DNS 변경과 공개 승인은 BCAR 운영자가 맡고, 상담 접수는 기존 GEO 관리자가 맡는다. 2026-12-13 UTC에 Cloudflare Registrar 등록, DNS 위임, Universal SSL 인증서 활성화를 확인했다. 고객용 운영 배포에서 루트 도메인을 연결하고 HTTPS 접속을 확인한다. 지역명은 사이트 제목과 지역 페이지에 둔다. `site.baseUrl`은 운영 사이트의 루트 URL로, `GEO_PUBLIC_ORIGIN`은 경로와 끝 슬래시를 뺀 HTTPS origin으로 설정한다.
2. **공개 대상을 확정한다.** 원천별로 매물 광고와 사진·기록부 재게시 권한의 근거를 확인하고, 적용되는 소유자 동의와 광고 필수 표시 항목을 점검한다. 승인된 자료로 공개 목록을 만들고 사유별 제외 건수를 기록한다. 운영본에는 승인된 매물 중 현재 원본과 일치하는 ZIP 열람 화면이 있는 매물만 표시한다. 전체 오픈 전에 열람 화면과 내장 이미지의 필수 항목과 개인정보를 확인한다. 원본과 보관 ZIP은 비공개 R2에서 검증에 사용한다.
3. **운영 배포와 상담을 연결한다.** 승인 목록과 열람용 자산으로 운영 배포를 만들고 수집 완료 후 자동 갱신에 연결한다. 운영용 D1에 마이그레이션을 적용해 `GEO_DB`로 연결하고 `GEO_INBOX_ENABLED`로 상담 접수를 켠다. 관리자 화면과 API에는 Cloudflare Access를 적용하고, 상담 및 이벤트 경로의 요청 제한과 개인정보 안내를 운영 설정에 반영한다. [상담 접수와 관리자 문의함](geo-consultation-inbox.md)
4. **공개 후보를 검증한다.** 홈·목록·상세·사진이 열리고 모든 운영 매물의 기록부가 열리는지 확인한다. 판매 종료나 공개 권한이 철회된 매물은 다음 갱신에서 목록과 상세 경로에서 빠지는지 확인한다. 테스트 문의로 접수번호, 관리자 문의함 표시와 담당자 확인까지 검증한다. 관리자 화면과 API는 허용된 관리자 계정으로만 열리는지 확인한다.
5. **승인 후 고객용 경로를 연다.** 운영 주소, 승인 범위, 검증 결과와 배포 버전을 기록하고 공개 승인을 받는다. 공개 직후 로그인 없이 고객용 페이지와 상담을 다시 확인한다. 비공개 자료 노출이나 상담 접수 실패가 발견되면 운영 주소의 공개 접근을 다시 제한하고 해당 URL과 CDN 캐시를 점검한 뒤 재개 여부를 결정한다.

정식 공개의 완료 기준은 운영 주소에서 승인된 매물을 비로그인으로 열 수 있고, 다음 수집 완료 후 자동 갱신과 상담 접수가 확인되는 것이다. 색인 차단은 검색 등록 단계까지 적용한다. 검색 등록 단계에서 고객용 목록·상세의 색인을 허용하고 운영 도메인의 사이트맵을 Google Search Console, 네이버 서치어드바이저, Bing Webmaster Tools에 제출한다.

### BCAR Motors 운영 배포

- 운영 Pages 프로젝트 `bcarmotors`는 `https://bcarmotors.com`을 사용한다. `GEO_PUBLIC_BUCKET`은 비공개 R2의 `geo-public/inventory/` 릴리스를 읽고, 상담용 `GEO_DB`는 운영 D1 `bcar-motors-inbox`에 연결한다. 초기 검증에서는 `GEO_PUBLIC_LIVE=false`와 Cloudflare Access를 적용한다. 관리자 화면과 API는 기존 GEO 관리자 계정으로 확인한다.
- 승인 목록은 비공개 R2의 `geo-public/approvals.json`에 `version: 1`과 공개 매물 ID를 키로 쓰는 `listings` 객체로 관리한다. 각 매물에는 승인된 현재 사진의 SHA-256을 `photos`에 넣는다. 2026-12-15부터 운영 매물에 현재 원본과 맞는 검증된 ZIP이 있으면 기록부 화면을 함께 연결한다. 건별 이미지 승인이나 별도 JPG·PNG 변환은 필요 없다.
- 발행 시 `tools/geo_thumbnails.py`가 승인된 활성 매물의 첫 사진을 SHA-256으로 검증한 뒤 가로·세로 최대 480픽셀 WebP로 만든다. 같은 원본은 직전 배포의 변환본을 재사용한다. 홈 대표 이미지는 최대 960픽셀이며 상세 페이지에는 원본을 유지한다. 변환할 수 없는 사진은 검증된 원본으로 대체한다. 썸네일은 현재 배포의 경로표에서만 제공하고 매물을 내리면 다른 활성 매물이 사용하지 않는 썸네일 경로도 제거한다.
- 운영 관리자 화면의 **매물 공개 승인**은 비공개 GEO에 표시된 매물과 사진을 원천별 검토 후보로 보여 준다. 매물 링크에서 자료를 확인하고 공개 권한을 확인한 범위만 선택해 승인한다. 원천 전체 승인은 표시된 후보 목록 버전에 있는 매물과 사진만 대상으로 하며, 목록이 바뀌면 새 후보를 확인한다. 매물을 승인하면 이후 수집된 해당 매물의 검증된 기록부도 함께 반영된다. 검토본에는 기록부가 없는 매물도 남긴다. 운영본에서는 원본 HTML만 있거나 ZIP이 일치하지 않거나 열람 화면을 만들 수 없는 매물을 제외한다.
- 개별 승인 또는 철회는 승인 파일의 `listings`에 저장한다. 원천 전체 승인은 `groups`에 당시 후보 목록의 해시를 저장해 이후 수집된 새 차량과 사진을 구분한다. 개별 결정이 같은 매물의 원천 일괄 승인보다 우선한다.
- 승인·철회가 저장되면 R2의 `geo-public/approvals.json` 쓰기 이벤트가 Cloudflare Queue `bcar-geo-approvals`로 전달된다. 큐 전용 Worker가 파일명을 확인하고 API Gateway의 `POST /approvals`로 Lambda에 알린다. Lambda는 인증 후 비공개 R2에서 최신 승인 파일과 운영 릴리스를 읽는다. ETag와 운영본의 `approvalRevision`이 다르면 전용 CodeBuild `bcar-prod-geo-refresh-approval`을 실행한다.
- 전용 작업이 실행 중이면 추가 실행을 생략한다. 작업이 끝나면 EventBridge가 종료 이벤트로 Lambda를 다시 호출한다. 그동안 바뀐 승인 내역은 최신 버전으로 모아 처리하고, 같은 버전과 시도 번호에는 같은 CodeBuild 요청 키를 사용한다. 매물 수집 후 갱신은 기존 수집 일정에 따른다.
- Worker 설정은 `deploy/cloudflare/geo-approval-events`에 있다. R2 알림은 승인 파일 경로를 접두사로 지정하고 PutObject, CopyObject, CompleteMultipartUpload를 구독한다. Worker의 `APPROVAL_API_ID`는 Terraform 출력 `geo_approval_api_id`를 사용한다. `APPROVAL_TOKEN`은 무작위 32바이트를 16진수로 변환해 Worker 비밀값으로 보관한다. Terraform의 `geo_approval_authorization_sha256`에는 `Bearer `와 토큰을 연결한 헤더의 SHA-256만 넣는다. 전송 오류는 30초 간격으로 최대 30회 재시도하며 소진된 메시지는 `bcar-geo-approvals-failed`에서 확인한다. 마지막 수신 시각과 처리 결과는 비공개 R2 `geo-public/progress/last-notification.json`에 기록한다.
- 관리자의 **매물 공개 승인**에서 처리 중 5초마다 상태를 조회한다. 대기, 작업 시작, 판매 상태·사진 확인, 페이지 생성, 파일 저장을 표시한다. 운영 목록과 승인 버전이 일치해야 완료로 표시한다. 실제 게시 대수와 반영 시각은 운영 릴리스에서 읽는다. 중간 상태는 비공개 R2의 `geo-public/progress/{승인 ETag}.json`에 저장한다. 같은 버전으로 3회 실패하면 관리자 화면에서 승인 내역을 확인하고 다시 저장한다.
- 승인 목록이 비어 있으면 매물 0대인 운영본을 게시한다. 현재 활성 목록과 승인 범위를 대조한 뒤 새 릴리스를 한 번에 게시한다. 승인 철회나 판매 종료로 목록에서 빠진 매물의 상세·기록부와 다른 승인 매물에서 쓰지 않는 사진 경로는 다음 릴리스에서 제거된다. 새 사진은 승인 범위를 다시 확인한다.
- 수집 완료 후 기존 CodeBuild가 운영본과 검토본을 갱신한다. 장애 대응용 수동 갱신은 `Refresh BCAR Motors inventory` 워크플로로 실행한다. Pages Functions는 저장소에 고정된 Wrangler로 번들하고, 운영 프로젝트의 모든 경로에서 실행되도록 배포한다. Pages 연결 뒤 `bcarmotors.com`의 인증과 HTTPS, 승인된 관리자 접수를 확인한다.

### 운영 기록부 확인

- 매물번호·차량번호·현재 기록부 주소에 맞는 최신 원본과 ZIP의 보관 참조를 대조한다. 검토본과 매물 ID, 원본·ZIP 참조 및 생성기 버전이 일치하면 기존 열람 화면의 해시를 운영 경로에 고정한다. 새로 들어온 ZIP은 원본과 ZIP의 크기·해시, ZIP 내부 원문과 열람 화면을 검증하고 격리된 뷰어를 만든다.
- Pages는 운영 릴리스에 등록된 `reports/<매물 ID>/index.html`에 한해 해당 해시의 HTML을 비공개 `geo-preview/inventory/objects/`에서 읽는다. 검토본의 최신 경로를 직접 따라가지 않는다. 원본 파일과 ZIP 다운로드는 제공하지 않는다. 열람 화면에는 보관 당시의 등록번호·차대번호 등이 그대로 표시된다.
- 배포 순서는 운영 Pages Functions 갱신 후 운영 목록 생성이다. 게시된 매물 ID와 기록부 경로를 대조하고 ZIP 유무별로 상세 화면, 크게 보기, 승인 철회를 점검한다. 로그인 제한·검색 색인은 별도로 관리한다.


### 운영본 게시 조건과 표시 정보 변경안

- 현재 원본과 맞는 ZIP을 검증하고, 열람 화면을 생성하거나 검토본에서 검증한 화면을 재사용한 매물만 게시한다. 사라진 매물의 상세·사진·상담 경로도 함께 제거한다. 승인 기록과 보관 파일은 유지하므로 다음 수집에서 기록부가 복구되면 승인·활성·사진 조건을 다시 확인해 자동 게시한다. 기존 공개본은 새 버전으로 발행해야 이 기준을 적용할 수 있다.
- 운영 관리자 → 매물 공개 승인 → **공통 사업자·판매자 정보**에서 상호·대표자·사업자등록번호·영업소 주소·대표전화·팩스와 조합명·주소·전화, 종사원 이름·사원증번호를 한 번에 관리한다. 공통 정보는 별도 매매 정보가 없는 매물과 일괄 승인 매물에도 적용된다. 대표자는 하단에, 종사원과 조합 정보는 각 상세 화면에 표시한다.
- 기본값은 [더베스트자동차](http://bestcha.kr/) 하단과 [매물 1](http://bestcha.kr/car/carView.html?m_no=79807055), [매물 2](http://bestcha.kr/car/carView.html?m_no=79807457)의 판매자 정보를 대조해 [business.json](../geo-publisher/pages/src/business.json)에 기록했다. 사이트 생성기와 관리자 API가 같은 파일을 사용한다. 공개 이메일은 관리자가 입력하면 표시한다. 기본 정보로 복원하면 사용자 지정 값과 이메일이 초기화된다.
- 정기 상세 수집은 기존 응답의 **판매방식/동의여부**에서 매매유형을 읽는다. 매매알선은 해당 행의 도움말에서 판매상사를 읽고, 직접매도는 판매자 정보의 상사명을 대조용으로 읽는다. 차량 상세의 `tradeType`과 `sellingDealer`에 선택 값으로 보관하므로 별도 HTTP 요청이나 기존 행의 초기화가 필요하지 않다. 원천의 광고동의 문구는 BCAR의 공개 승인으로 사용하지 않는다.
- 게시 시 공통 상호와 일치하는 직접매도만 표시한다. 매매알선은 판매상사가 공통 상호와 다를 때 그 상호를 함께 표시한다. 판매상사명이 없으면 매매알선만 표시한다. 출처와 충돌하거나 확인하지 못한 유형은 비워 둔다. 개별 설정이나 이전에 저장한 수동 매매유형은 적용하지 않는다.
- 기존 수집분은 `detail`이 있는 동안 다시 조회하지 않는다. 이미 수집한 매물의 유형을 채우려면 별도 보완 수집 승인이 필요하다. 승인 전에는 기존 상세를 지우거나 일괄 재수집하지 않는다. 새 릴리스를 생성한 로그의 `Collected trade type available`에서 게시 매물 중 유형이 확인된 대수를 읽는다.
- 비공개 승인 파일의 `business`에 공통 변경값을, `sellers`에 원천과 매물별 차량 옵션만 저장한다. 저장·삭제·복원 시 기존 갱신 작업에 반영 요청이 들어간다. 공개 승인이나 사진 범위는 바뀌지 않는다. 배치 이미지, 관리자 화면과 Pages Functions 변경을 함께 반영한다.
- 차량 등록번호는 차량번호, 제시신고번호는 수집한 제시번호, 압류·저당은 수집 시점의 상세 값으로 표시한다. 전산 원장 실시간 조회가 아니다. 원천의 제시번호와 제시신고번호가 일치하는지, 압류·저당과 판매자 정보가 최신인지 확인한다. 매매유형 미확인은 자동 제외 사유가 아니므로 전체 오픈 전에 누락과 게시 권한을 검토한다.
