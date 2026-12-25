# GEO 구매 상담 접수와 관리자 문의함

카탈로그의 `site.consultationInbox`를 켜면 구매 상담 폼은 공개 매물번호, 답변받을 전화번호 또는 이메일, 문의 내용을 같은 사이트의 Pages Function으로 보낸다. 함수는 신규 문의의 매물번호를 최신 배포의 공개 매물 목록과 대조한다. D1에 저장한 뒤 접수번호를 반환한다. 한 화면에서 같은 문의를 재시도하면 같은 요청 키를 사용하고, 서버는 매물이 내려간 뒤에도 이미 저장한 문의의 재시도에 같은 번호를 반환한다. 페이지를 닫거나 다시 불러오면 작성 중 내용과 요청 키는 사라진다.

`/admin/`에서 담당자는 신규, 상담 중, 완료로 문의 상태를 바꾼다. D1은 변경 시각과 담당자, 변경 버전을 남긴다. 오래 열린 화면에서 다른 담당자가 바꾼 상태를 덮어쓰려 하면 관리자에게 다시 조회하라고 안내한다. Pages Functions는 관리 화면과 관리 API 모두에서 Cloudflare Access가 서명한 애플리케이션 토큰의 발급자, 대상, 만료 시각, 서명을 검증하고, 토큰의 이메일을 담당자 허용 목록과 비교한다. 응답은 브라우저와 CDN에 캐시하지 않는다. [Cloudflare Access 애플리케이션 토큰](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/) · [토큰 검증](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)

## 방문 분석과 행동 로그

운영 이메일 관리자나 아이디 담당자가 인증된 관리자 화면을 열면 그 브라우저의 무작위 방문자 ID를 통계 제외 목록에 등록한다. 관리자 ID, 이메일, IP는 제외 목록에 저장하지 않는다. 같은 방문자 ID로 남은 로그인 전 방문과 로그아웃 이후 활동도 통계에서 제외한다. 저장소를 지우거나 다른 브라우저를 사용하거나 30일이 지나 ID가 교체되면 그 브라우저로 관리자 화면을 다시 열어야 한다. 공용 브라우저에서 같은 ID를 쓰는 다른 사람의 활동도 함께 제외된다.

방문 분석과 매물별 지표, 유입 경로, 전환 집계는 제외 목록을 조회 시점에 반영한다. **행동 로그 → 관리자 활동도 보기**를 선택하면 관리자 활동에 표시가 붙은 원본 기록까지 볼 수 있다. 원본 이벤트, 방문, 상담과 처리 이력은 그대로 보관한다. 방문자 ID가 없는 과거 이벤트와 봇 요청에는 이 필터를 적용하지 않는다. [통계 제외 마이그레이션](../geo-publisher/pages/migrations/0007_admin_traffic.sql)을 적용한 뒤 Functions와 관리자 정적 파일을 배포한다.

관리자 화면의 **방문 분석**에서 오늘·최근 7일·30일을 한국시간 기준으로 조회한다. 방문 수는 기간 내 활동한 임시 방문 ID의 개수다. 전체 페이지 조회는 홈·목록·관심 매물·상세 조회의 합이다. 유입 경로 차트는 방문 수가 많은 출처를 보여준다. 방문 ID가 없는 과거 이벤트와 미연결 서버 접수도 전체 건수와 행동 로그에는 남는다. 매물번호 입력은 매물 표와 행동 로그에 적용한다.

**유입 경로**에서는 기간과 유입 유형, 첫 화면을 선택한 뒤 출처·유형·첫 화면·캠페인별로 방문자와 방문 수, 페이지 조회, 상담창 열기, 실제 접수, 상담 전환율을 비교한다. 전환율은 기간 중 실제 접수가 한 번 이상 있었던 방문 수를 전체 방문 수로 나눈 값이다. 한 브라우저가 여러 출처에서 방문하면 출처별 방문자 수에는 각각 포함되지만 전체 방문자 수에서는 한 번만 센다.

**경로 보기**에서 해당 그룹의 방문을 최근 활동순으로 25개씩 조회한다. 출처 분류의 근거, 매체와 캠페인, 방문 시작 시각, 첫 화면부터 최대 6개 화면의 이동 순서와 접수 건수를 표시한다. **행동 보기**로 해당 기간의 방문 상세 기록을 연다. 방문이 자정을 넘기면 경로에는 실제 첫 화면부터 표시하고 집계와 행동 로그는 선택 기간으로 제한한다.

**행동 로그 → 방문자별**에서는 필터 조건에 맞는 마지막 활동 순으로 방문자의 최근 유입, 방문 횟수, 행동 건수와 마지막 행동을 표시한다. 방문자 ID를 누르면 선택한 기간의 해당 방문자 전체 행동을, 방문 ID를 누르면 한 방문의 첫 화면과 행동 순서를 볼 수 있다. 익명 브라우저 ID가 없는 기존 방문은 각각 단일 방문으로 표시한다. **전체 행동**에는 방문에 연결되지 않은 과거 기록과 봇 요청도 포함한다. 전체 로그는 서버 수신 최신순, 방문 상세는 브라우저에서 매긴 순번을 기준으로 처음부터 30건씩 읽는다. 각 행의 시각은 서버 수신 시각이다. 문의를 처음 저장할 때 D1 트리거가 제출과 같은 순번으로 실제 접수 이벤트를 한 번만 만들고 문의함의 임시 방문 정보는 즉시 비운다. 수신 순서가 바뀌어도 방문 상세에는 제출 뒤에 접수가 나온다. 접수 미확인은 브라우저에서 성공을 확인하지 못한 경우로, 실제 접수와 동시에 기록될 수 있다. [D1 트랜잭션과 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)

- 탭의 `sessionStorage`에 임의 ID와 첫 유입 정보, 순번, 마지막 활동 시각을 둔다. 30분 이상 활동이 없거나 새 외부 유입이 확인되면 새 방문으로 센다. 탭 저장소가 차단되면 해당 문서 안에서만 연결된다. 브라우저의 `localStorage`에 무작위 ID와 발급 시각을 두고, 발급 후 30일이 지나면 다음 행동에서 새 ID와 방문을 시작한다. 저장소가 차단되면 브라우저별 연결을 생략한다. 기기 간 재방문과 같은 브라우저를 쓰는 여러 사람을 구분할 수 없다. 이 기간은 ID의 유효기간이며 서버 원장 보관 기간은 별도로 정한다.
- 화면 이동, 매물 선택, 검색 결과 구간, 차종 필터·정렬·초기화, 관심 매물 추가·삭제, 사진 열기·넘기기·닫기, 기록부 노출·열기, 상담창 열기·차량 선택·제출·접수 미확인·닫기를 기록한다. 원본 검색어, 연락처, 상담 내용, 접수번호, IP, 전체 URL, 광고 클릭 ID는 분석 테이블에 저장하지 않는다. 브라우저 전송은 비동기이므로 차단 또는 네트워크 오류 시 누락될 수 있다.
- 출처는 유효한 `utm_source`, 광고 클릭 식별자 유무, 외부 리퍼러 도메인 순으로 결정한다. `utm_medium`으로 검색·소셜·광고·이메일·QR 등을 구분한다. 예를 들어 `/?utm_source=naver&utm_medium=cpc&utm_campaign=bcar-spring`은 네이버 클릭 광고, `/?utm_source=partner&utm_medium=referral&utm_campaign=bcar-spring`은 제휴 링크로 집계된다. 매물 주소 끝에 슬래시를 붙이는 리디렉션에서도 링크 태그와 검색 조건을 유지한다.
- 네이버 검색·블로그·카페·지도·플레이스, 카카오톡, 당근, 중고차 사이트, 커뮤니티와 AI 서비스를 도메인으로 구별한다. TikTok·X·LinkedIn 등의 광고 클릭 ID는 유무만 확인한다. `fbclid`만 있으면 Meta 소셜로 표시한다. 이 값만으로는 유료 광고 여부나 Facebook과 Instagram을 구별할 수 없다.
- **앱 내 열람**은 링크 태그와 외부 도메인 등이 없을 때 요청 헤더에서 확인한 앱 이름이다. [등록된 앱 목록](../geo-publisher/pages/src/in-app.ts)과 대조해 서비스 코드만 전달한다. 앱이 링크를 열었다는 단서로 검색이나 광고 성과를 추정하지 않는다. 같은 앱에서 내부 페이지를 옮길 때는 첫 유입을 유지한다. 단서가 전혀 없는 경우는 직접·미확인으로 둔다. 출처가 사라지는 공유 링크에는 UTM 태그를 붙인다.
- 출처와 매체 태그는 영문으로 시작하는 1~32자의 영문·숫자·하이픈·밑줄 코드로 받는다. 외부 사이트와 도메인형 출처 태그는 최대 96자의 호스트명만 남긴다. 5자리 이상 연속 숫자, IP 주소, 로그인 리퍼러와 원본 URL은 제외한다.
- 캠페인은 `bcar-` 다음에 영문자로 시작하는 1~24자의 영문·숫자·하이픈·밑줄 코드만 소문자로 저장하며 숫자 5자리 이상이 연속되면 제외한다. 개인별 식별자나 자유 입력값을 태그에 넣지 않는다.

### 자동 크롤러 로그와 복구

- 운영 Pages의 `GEO_CRAWLER_ANALYTICS`는 Analytics Engine 데이터셋 `bcar_geo_crawlers`에 요청당 한 점을 보낸다. `index1`과 `blob1`은 분류명, `blob2`는 페이지 종류, `blob3`은 공개 매물 ID 또는 빈 문자열이다. SQL에서 요청 수는 `SUM(_sample_interval)`로 추정한다. 원본 URL, IP, User-Agent, 서명은 보내지 않는다.
- 사용자 요청형 AI 목록은 `pages/src/agents.ts`의 `directed`에 있다. 이 목록과 브라우저·상담은 D1, 나머지 자동 요청은 Analytics Engine과 비공개 Durable Object에 기록한다. 기존 D1은 지우지 않는다. 같은 요청을 두 집계에 넣지 않는다. Durable Object 바인딩이 없는 환경은 이전 D1 경로를 쓴다.
- 관리자는 표본 추출 영향을 받지 않도록 `GEO_CRAWLERS`의 `CrawlerLog` 객체 `public-v1`에서 최근 31일 원본과 집계를 읽어 D1과 합친다. 오늘·7일·30일의 경계는 한국 자정이다. 객체를 읽을 수 없으면 화면에 누락 안내가 뜬다. 쓰기 실패 시 공개 페이지 제공을 우선하며 D1으로 대량 재시도하지 않는다. Analytics Engine과 객체는 독립적으로 기록되므로 장애 시 차이가 생길 수 있다.
- 15분 단위로 최대 256건씩 묶어 비공개 R2 `bcar-geo-crawler-backups`에 `v1/YYYY-MM-DD/<block>.ndjson.gz`로 보관한다. 날짜는 UTC다. 업로드를 확인한 블록만 로컬에서 만료하며 실패 시 5분 뒤 재시도한다. R2의 기존 백업과 새 백업은 모두 자동 만료 없이 영구 보관한다. D1의 과거 크롤러 일회성 백업은 `v1/legacy/`에 둔다. 사용자 방문과 상담 원장은 이 백업에 포함하지 않는다.
- 복구할 때는 해당 UTC 날짜 객체를 비공개 작업 폴더로 내려받고 `gzip -t *.ndjson.gz`로 검사한 뒤 `gzip -dc *.ndjson.gz > hits.ndjson`로 푼다. 각 줄의 `id`, `receivedAt`(Unix 밀리초), `detail`(분류명), `page`, `listingId`를 읽어 별도 분석 테이블에서 재집계한다. 과거 D1 백업과 새 블록은 출처별로 ID를 구분한다. 같은 출처와 ID를 중복 적재하지 않는다. 운영 집계로 자동 재반영되지 않는다.
- 배포 순서는 [0008](../geo-publisher/pages/migrations/0008_event_bursts.sql) 적용, 비공개 R2 버킷에 객체 자동 삭제 규칙이 없는지 확인, `geo-publisher/pages`에서 `npx wrangler deploy -c wrangler.crawlers.jsonc`, 운영 Pages에 위 두 바인딩 연결 후 Functions와 정적 파일 게시다. Worker의 공개 경로는 필요 없다. 운영 바인딩은 미리보기에 연결하지 않는다. Free 한도는 계정별로 [Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/pricing/)과 [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) 각각 확인한다.
- 사진 넘기기·필터 변경은 600ms 이내 이어지는 같은 종류의 동작을 최대 50회까지 묶는다. 화면을 떠나거나 다른 행동을 하면 즉시 보낸다. 행동 로그는 마지막 사진 번호 또는 마지막 필터 코드와 횟수를 보여주며 중간 값은 저장하지 않는다. 전체·매물별·방문자별 통계는 실제 동작 횟수를 합산한다. 같은 방문의 동일 매물에서 5초 안에 새로고침하면 상세 조회를 다시 보내지 않는다. 방문 분석 탭은 5분 이내 화면을 재사용하며 직접 새로고침하면 즉시 다시 조회한다.

### AI와 봇 분류

AI 검색·대화 서비스에서 링크를 따라온 브라우저 방문은 일반 방문으로 집계한다. `gemini.google.com`은 Google 검색과 따로 분류한다. `utm_source=chatgpt.com`은 ChatGPT 링크로, `utm_source=pickle`은 피클로 표시한다. 서비스가 단서를 제공하지 않으면 해당 서비스로 추정하지 않는다.

**행동 로그 → 행동 → ChatGPT 열람 → 조회**에서 사용자가 ChatGPT에 요청한 것으로 추정되는 페이지 열람을 확인한다. 기존 `ChatGPT-User` 기록과 `ChatGPT-Agent`를 함께 조회한다. **유입 경로 → 자동 요청**에서는 두 종류의 요청 수와 매물 상세 열람 수를 각각 확인한다. 검색 봇(`OAI-SearchBot`)과 수집 봇(`GPTBot`)은 ChatGPT 열람에 포함하지 않는다. 과거 직접·미확인 방문은 그대로 둔다.

일반 브라우저와 같은 User-Agent를 보내는 [ChatGPT 클라우드 브라우저](https://developers.openai.com/commerce/agent-access)는 Cloudflare 탐지 ID `129220581` 또는 `Signature-Agent`가 따옴표를 포함한 `"https://chatgpt.com"`이고 `Signature`와 `Signature-Input`이 모두 있는 요청으로 분류한다. 헤더는 통계용 단서로만 사용하며 원문을 저장하거나 접근 권한을 부여하지 않는다. 자동 요청으로 집계한 문서는 브라우저 이벤트 전송을 끄므로 후속 요청에 식별 정보가 없어도 일반 방문에 중복 집계되지 않는다.

Pages가 정상 응답한 홈·테마·목록·상세 GET 중 식별 가능한 자동 요청은 자바스크립트 실행과 무관하게 `agent_view`로 기록한다. **유입 경로 → 자동 요청**에서 요청 주체를 누르면 해당 주체의 시간별 행동 로그를 연다. [Cloudflare 탐지 정보](https://developers.cloudflare.com/ai-crawl-control/reference/bots/)가 제공되면 대조하고, 알려진 검색 봇·AI·링크 미리보기·수집 도구를 User-Agent로 구별한다. HeadlessChrome과 curl 같은 도구명만으로 배후 서비스를 특정하지 않는다. 알려지지 않은 봇은 기타 봇으로 남긴다. 원본 User-Agent는 저장하지 않으며 요청자가 보낸 표식만으로 실제 운영 주체를 보증할 수 없다. 차단된 요청, 정적 자산, 리디렉션과 오류 응답은 집계하지 않는다.

## 매물 목록과 상세 페이지

홈에서는 차량명이나 7자리 매물번호를 검색하거나 테마를 선택한다. 공개 조건과 기록부 검증을 통과한 최종 매물에서만 테마 대수와 추천 차량을 계산한다. 가격 상한과 점수는 모두 고객 판매가 기준이다. 아래 기준은 편집 기준으로, 실거래 시세나 차량 상태 평가에 사용하지 않는다.

| 테마 | 목록 조건 | 가격 1점 | 연식 1점 | 주행거리 1점 |
| --- | --- | --- | --- | --- |
| 첫차로 보는 경차 | 경차 · 1,000만 원 이하 · 10만 km 이하 | 750만 원 이하 | 2019년식 이상 | 5만 km 이하 |
| 주말 나들이 SUV | SUV · 2,000만 원 이하 · 10만 km 이하 | 1,500만 원 이하 | 2020년식 이상 | 9만 km 이하 |
| 온 가족이 탈 카니발 | 카니발 · 3,000만 원 이하 · 10만 km 이하 | 2,000만 원 이하 | 2021년식 이상 | 6만 km 이하 |
| 일할 때 쓰는 포터 | 포터 · 1,500만 원 이하 | 1,350만 원 이하 | 2021년식 이상 | 10만 km 이하 |

- 테마 대수는 같은 검색 조건에 맞는 전체 매물 수다. 사진이 없거나 압류·저당이 확인된 매물은 추천에서 제외한다. 첫차 추천에서는 밴을, 가족용 카니발 추천에서는 캠핑카를 뺀다. 해당 차량은 전체 검색 결과와 테마 대수에 남는다. 같은 등록번호의 차량을 중복 추천하지 않는다.
- 테마별 추천 점수 순으로 최대 6대를 고른다. 동점이면 직접매도 차량을 먼저 뽑고, 매매유형까지 같으면 최신 연식, 낮은 판매가, 공개 ID 순으로 정렬한다. 자사 가점이나 할당량은 없다. 가격순·주행거리순·최신 연식순에서는 사용자가 고른 기준과 공개 ID만 사용한다.
- 홈은 테마별 추천을 번갈아 배치해 한 번에 최대 8대를 보여주고 다음 회차의 사진은 필요할 때 읽는다. 추천 제목 오른쪽의 전체 매물 수는 공개 매물 전체 기준이다. 추천 가능 차량이 전혀 없으면 일반 매물로 최대 12대를 보여준다. 매물이 없는 테마는 링크와 사이트맵에서 함께 빠진다. 추가나 변경 시 `HomeSelection.kt`와 `pages/src/themes.ts`, 관리자 표시명을 함께 점검한다.
- 테마별 `catalog.json`에는 해당 테마 전체 매물만 담는다. 공개 페이지와 같은 판매가 변환을 거친 뒤 가격·주행거리 상한을 재확인한다. 기본 정렬은 추천 최대 6대를 먼저, 나머지는 원래 목록 순으로 보여준다. 인승은 차량명·트림에 적힌 값만 사용한다. 필터와 정렬은 조건에 맞는 전체 매물에 적용하며 24대씩 표시한다. 스크립트가 꺼져 있으면 기존 추천과 전체 검색 링크가 남는다.
- 상세에서 추가 비용 안내와 점검기록부로 바로 이동할 수 있다. 모바일에서는 본문 문의 버튼을 지나면 관심 저장과 문의 버튼을 하단에 고정한다. 문의 문구 선택은 기존 내용 뒤에 질문만 추가한다. 직접 제출할 때만 상담을 보낸다.
- 매물 찾기와 관심 매물에서 국산차·수입차, 제조사, 모델, 트림을 차종·가격 등과 함께 필터링할 수 있다. 제조사는 `VehicleOrigin.kt`의 국내 시장 분류를 사용하며 미분류 차량은 전체에만 표시한다. 이 구분은 가격 계산에 영향을 주지 않는다. 제조사와 모델을 선택하기 전에도 현재 조건에 맞는 매물의 트림을 검색할 수 있다. 여러 트림을 고르면 그중 하나와 일치하는 매물을 모두 보여 준다. 각 선택은 URL의 `trim` 매개변수로 저장하며 상세의 검색 결과 링크로 돌아오면 페이지와 정렬도 복원된다.
- 원천에는 제조사와 전체 차명만 있다. `vehicle-models.json`은 [원천의 제조사별 검색](http://thebestcar.kr/car/carList.html?cho=1)에서 국산 및 수입 차량의 대표모델별 **세부모델** 표기를 확인한 목록이다. 게시 중 외부 요청은 없다. 같은 제조사에서 단어 경계까지 일치하는 가장 긴 세부모델을 취하고 뒤의 등급·세부등급 전체를 트림에 보존한다. 별도로 받은 트림을 우선하고 미등록 모델의 전체 제목은 그대로 둔다. 새 표기는 원천의 세부모델과 등급 경계를 대조해 추가한다. 상담·검색·상세 제목·구조화 데이터에는 전체 차명을 유지한다.
- **테마관과 추천 매물** 표는 한 문서에서 각 카드가 50% 이상 보일 때 한 번 노출을 세고, 클릭과 같은 방문에서 그 차량으로 접수된 상담을 연결한다. 여러 번 눌러도 접수 한 건은 해당 테마에서 한 번만 집계한다. 상담을 열거나 제출을 시도한 건수와 구분한다.

게시 전 점검에서 `GEO dealer sources`는 활성 상세의 출처별로 직접매도 상호 일치와 매매알선 판매상사 일치를 따로 센다. 출처 값이 없는 상세는 `unattributed`로 구분한다. `collected_own`은 수집 단계에서 자사 매물로 분류되고 발행 시 재검증된 차량 수다. 최종 공개된 직접매도 대수는 `GEO home inventory`의 `eligible_direct`에서 확인한다.

GitHub Actions의 **Refresh BCAR Motors inventory**에서 `dry_run`을 선택하면 게시 없이 `GEO home inventory` 로그에서 직접매도와 알선 대수를 확인할 수 있다. 원천 직접매도 건수, 상호 일치 건수, 법인 표기 차이, 공개 조건을 충족한 건수를 구분한다. 법인 표기 차이만으로 직접매도 여부를 바꾸지 않는다.

목록에는 처음 24대만 포함한다. 페이지를 넘기면 해당 페이지의 JSON을 요청한다. 검색·정렬·필터·관심 매물 보기와 목록·홈·테마의 상담 차량 선택은 필요할 때 전체 매물의 검색용 데이터만 불러와 같은 화면에서 재사용한다. 상세는 대표 사진을 우선 요청하고 썸네일과 기록부는 화면에 가까워지면 읽는다. 고객용 JS·CSS는 버전별로 브라우저에서 재사용한다. 홈의 첫 문구는 필요한 글자만 담은 Pretendard 글꼴을 사용한다. 나머지 화면은 시스템 글꼴을 쓴다. 매물과 사진, 기록부, 관리 화면은 매번 접근 권한과 활성 배포를 확인한다.

### 관심 매물 비교와 가격 변동

`/cars/?view=saved#inventory`에서 현재 공개된 관심 매물 2~3대를 비교한다. 비교 선택은 페이지를 넘기거나 필터와 정렬을 바꿔도 유지한다. 비교를 해제해도 찜은 남고, 찜을 삭제하면 비교에서도 빠진다. 비교표의 가격 차이는 선택한 차량 중 현재 판매가가 가장 낮은 차를 기준으로 한다. 모두 같은 가격이면 차액 행을 생략한다.

기존 관심 매물 ID는 그대로 두고, 새로 찜할 때 화면에 표시된 판매가를 같은 브라우저의 `bcar-saved-prices-v1`에 만 원 단위로 저장한다. 관심 매물 카드에는 저장가 대비 현재 가격이 달라진 경우에만 상승 또는 하락 금액을 표시한다. 과거 저장가가 없는 매물은 변동액을 추정하지 않는다. 찜을 해제하면 기준가도 지우며 다시 저장한 시점의 판매가를 새 기준으로 쓴다.

## 로컬 검증

1. 승인된 테스트 파일로 루트 URL을 사용하는 카탈로그를 작성한다. 시작 예시는 [샘플 카탈로그](../geo-publisher/src/main/resources/sample/catalog.json)다. 테스트용으로 복사한 카탈로그에서 `site.consultationInbox`와 `site.analyticsEnabled`를 `true`로 설정한다. 일반 카탈로그 입력의 사진은 개별 파일을 사용하므로 샘플 사진의 `tile` 항목을 제거한다. 기존 `--sample`과 상담 주소가 없는 카탈로그는 정적 미리보기로 동작한다. 기존 `site.consultationUrl`을 쓰는 카탈로그는 기존 HTTPS 폼 수신 방식으로 동작한다.
2. 저장소 루트에서 `./gradlew :geo-publisher:run --args='/tmp/catalog.json /tmp/approved-assets /tmp/bcar-pages'`로 정적 사이트를 새 디렉터리에 생성한다.
3. `geo-publisher/pages`에서 다음 명령을 실행한다. Node.js 24를 사용한다.

```sh
npm ci
npm run check
npm test
npx wrangler d1 migrations apply bcar-geo-local --local
npx wrangler pages dev /tmp/bcar-pages --ip 127.0.0.1 --port 8788 \
  --binding GEO_PUBLIC_ORIGIN=http://127.0.0.1:8788 \
  --binding GEO_INBOX_ENABLED=true --binding GEO_EVENTS_ENABLED=true
```

브라우저에서 `http://127.0.0.1:8788/`의 테스트 문의를 제출한다. 로컬 서버에 Access 환경을 설정하지 않으면 관리자 화면과 API가 닫혀 있다. `npm test`는 Wrangler로 변환한 Pages Functions, 로컬 workerd·D1, 임시 RSA 서명 키와 모의 Access 공개 키 응답으로 승인·거부, 접수·중복, 상태 변경, 이벤트 집계를 검증한다.

## 운영 연결

1. 기존 D1은 백업 후 `0004_acquisition.sql`까지 마이그레이션을 먼저 적용한다. 신규 D1에는 `0001_inbox.sql`부터 순서대로 적용한다. 이벤트 원장 복사와 상담 트리거 교체가 포함되므로 적용 완료 후 Functions를 배포한다.
2. 운영 Pages Functions는 모든 경로에서 실행하도록 배포한다. `GEO_EVENTS_ENABLED=true`로 수집을 켜고 **Refresh BCAR Motors inventory**를 실행해 HTML과 JS를 다시 발행한다. 운영용 생성기는 수동·정기 발행 모두 `site.analyticsEnabled=true`를 적용한다. 외부 공개 여부는 `GEO_PUBLIC_LIVE`와 Cloudflare Access에서 별도로 제어한다.
3. 운영 전 아래 개인정보 안내·동의 및 요청 제한 설정을 점검한다. 유입 태그가 있는 테스트 링크로 들어가 방문 상세에서 첫 화면과 상담 접수 연결, 비관리자 차단 여부를 확인한다.

- Pages에서 `GEO_DB` D1 바인딩과 마이그레이션을 환경별로 구성한다. 인증된 검토 환경의 데이터베이스는 운영과 분리한다. 로컬 설정의 데이터베이스 ID는 모의 값이다. 페이지에서 상담을 활성화할 때 함수에 `GEO_PUBLIC_ORIGIN`을 정확한 HTTPS origin으로 지정하고 `GEO_INBOX_ENABLED=true`를 설정한다. 이 구성을 통해 미리보기와 기본 프로젝트 호스트에서 운영 문의를 받는 일을 막는다. 이벤트 운영 수집은 별도로 `GEO_EVENTS_ENABLED=true`를 설정한다. [Pages Functions 바인딩](https://developers.cloudflare.com/pages/functions/bindings/)
- 관리자 Access 앱이 `/admin`, `/admin/*`, `/api/admin/*`를 보호하도록 설정하고 기본 Pages 도메인과 다른 배포 주소에서 접근을 확인한다. 함수에는 `ACCESS_TEAM_DOMAIN`에 팀의 HTTPS origin, `ACCESS_AUD`에 앱 대상 ID, `ACCESS_ADMIN_EMAILS`에 쉼표로 구분한 실제 담당자 주소를 설정한다. 검토 중에는 프로젝트 미리보기 자체도 Access로 제한한다. Pages **Fail closed** 설정을 선택해 함수 한도에 도달한 경로도 접근 검사를 건너뛰지 않게 한다. 테스트·운영별 바인딩, JWT, 주소를 배포 설정에서 관리한다. [Access를 적용한 자체 호스팅 앱](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) · [Pages Fail open / closed](https://developers.cloudflare.com/pages/functions/routing/#fail-open--closed)
- 공개 전에 같은 사이트의 `/api/consultations`와 `/api/events`를 대상으로 Cloudflare WAF 요청 제한을 적용하고 예상 정상 동작량으로 조정한다. Cloudflare Free 영역에서는 IP별 10초 단위의 제한 규칙 한 개를 두 경로에 적용할 수 있다. 애플리케이션은 요청 크기, Origin과 고정 스키마를 별도로 검증한다. [Cloudflare Rate Limiting Rules](https://developers.cloudflare.com/waf/rate-limiting-rules/)
- D1 대시보드의 **Analytics**에서 `rowsRead`, `rowsWritten`, 저장 크기를 확인한다. Functions는 프로젝트 **Functions**와 계정 Workers 사용량을 확인한다. 무료 한도는 확인일 기준 Functions와 Workers 합산 일 10만 요청, D1 일 500만 읽기·10만 쓰기 행, 무료 DB당 500MB다. 인덱스 유지에도 쓰기 행이 발생한다. 대시보드는 기간으로 인덱싱된 이벤트 원장에 직접 집계하므로 실제 트래픽에서 읽기량을 확인한다. [Pages Functions 요금](https://developers.cloudflare.com/pages/functions/pricing/) · [D1 요금](https://developers.cloudflare.com/d1/platform/pricing/) · [D1 한도](https://developers.cloudflare.com/d1/platform/limits/) · [D1 Analytics](https://developers.cloudflare.com/d1/observability/metrics-analytics/)
- 운영 개인정보 안내, 고객 문의의 보관·삭제 절차와 방문 이벤트 보관 기간을 확정한다. 첫 버전은 방문 원장에서 조회하며 집계 보관과 자동 정리는 다음 운영 연결에 포함한다. 향후 메일 알림은 발송 도메인과 담당자가 확정된 뒤 별도 큐 또는 아웃박스로 연결한다. 실제 접수 트랜잭션의 성공 여부와 알림 재시도는 독립적으로 다루며, 알림에는 관리자 화면으로 이동할 수 있는 최소 정보만 제공한다.

## 담당자 로그인과 계정 관리

[관리자 로그인](https://bcarmotors.com/staff/)에서 발급된 아이디와 비밀번호를 입력하거나 기존 이메일 인증을 선택한다. [기존 관리자 홈](https://bcarmotors.com/admin/)은 계속 Cloudflare Access 이메일 인증을 사용한다. 두 방식 모두 문의 처리, 방문 분석, 매물 공개 상태 관리와 기기별 푸시 알림을 지원한다.

- 이메일 인증 관리자가 [계정 관리](https://bcarmotors.com/admin/accounts.html)에서 담당자별로 **계정 추가**를 누른다. 신뢰하는 담당자에게만 발급한다. 계정 소유자는 고객 연락처를 조회하고 매물 공개 상태와 가격 마진을 변경할 수 있다.
- 아이디는 영문·숫자로 시작하는 3~32자이며 점, 밑줄, 하이픈을 허용한다. 대소문자는 구분하지 않는다. 비밀번호는 12~128자로 설정한다. 비밀번호를 소스나 대화에 남기지 않는다.
- 아이디 로그인 세션은 12시간 동안 유지된다. 로그아웃은 현재 세션을 종료한다. 푸시 알림은 기기에 남으므로 공용 기기에서 켜지 않는다. 관리자가 비밀번호를 재설정하거나 계정을 삭제하면 해당 계정의 모든 세션과 푸시 등록이 해제된다. 재설정 후 알림을 받으려면 다시 로그인해 푸시를 켠다.
- 아이디 로그인으로 푸시를 받을 때는 [담당자 문의함](https://bcarmotors.com/staff/#/inbox)에서 기기를 등록한다. 알림을 누르면 해당 로그인 방식의 문의함이 열린다.

### 운영 구성

1. 운영 D1에 [계정과 세션 마이그레이션](../geo-publisher/pages/migrations/0006_staff.sql)을 한 번 적용한다. 초기 계정은 없다. 서버에서 무작위 32바이트 이상으로 만든 `STAFF_PASSWORD_PEPPER`를 운영 Pages에 암호화된 비밀값으로 보관한다. 재배포 시 그대로 유지한다. 값을 잃으면 계정별 비밀번호 재설정이 필요하다.
2. Pages Functions, 전송 Worker와 정적 화면을 배포한다. 이메일 관리자 경로 `/admin/`과 `/api/admin/`의 Access 보호 및 JWT 검증을 유지한다. 운영 호스트의 `/staff`와 `/staff/*`만 새 로그인 경로로 연결한다. 이 경로에서는 Pages가 로그인 세션을 검증하며 계정 관리 API는 제공하지 않는다. 변경을 철회할 때는 먼저 이 두 경로의 Access 예외를 제거한다.
3. 로그인 시도는 10분 동안 아이디당 8회, IP당 25회로 제한된다. 본인 확인에 성공하면 아이디별 횟수는 초기화된다. 쿠키, 비밀값, 비밀번호, 구독 주소를 로그로 출력하지 않는다.

## 알림 전송 환경

문자와 웹 푸시 모두 외부 전송 중 리디렉션이 발생하면 요청을 중단한다. 두 Worker의 호환성 날짜 `2026-12-06`에서는 `fetch_redirect_error` 플래그를 켜야 정상 전송할 수 있다. [문자 설정](../deploy/cloudflare/geo-consultation-sms/wrangler.jsonc)과 [푸시 설정](../geo-publisher/pages/wrangler.push.jsonc)에는 로컬 검증용 D1 식별자가 들어 있다. 운영 설정을 변경할 때는 기존 데이터베이스 연결과 비밀값을 유지한다.

## 담당자 문자 알림

[문자 발송 작업](../deploy/cloudflare/geo-consultation-sms/worker.mjs)은 구매상담 접수와 별도로 실행된다. 고객에게 문자를 보내지 않는다. 5분마다 그동안 들어온 신규 문의를 묶어 두 담당자에게 각각 한 통씩 발송한다. 문자에는 새 문의 건수와 [관리자 문의함](https://bcarmotors.com/admin/#/inbox) 링크만 들어간다. 문의 내용과 고객 연락처를 발송 업체에 전달하지 않는다. 관리자 인증은 그대로 유지된다.

한국 시간으로 매일 밤 10시부터 다음 날 오전 8시 전까지는 발송과 재시도를 멈춘다. 이 시간에도 상담을 접수하고 알림을 대기열에 저장한다. 오전 8시 이후 첫 실행 때 대기 중인 문의가 있으면 담당자별로 한 통씩 요약해 보낸다. 야간에 실행을 건너뛰어도 재시도 횟수는 차감되지 않는다.

### 운영 활성화

1. [솔라피에서 발신번호를 등록](https://solapi.com/guides/senderid)하고 문자 발송 잔액과 [API 권한](https://solapi.com/developers/api/authentication-api-key)을 확인한다. 발송이 발생한 수신번호마다 비용이 든다.
2. Cloudflare Worker `bcar-geo-consultation-sms`의 `GEO_DB`를 실제 상담 D1과 대조한다. 저장소의 Wrangler 설정은 로컬 검사용이므로 운영 배포에 그대로 사용하지 않는다. 공개 주소와 미리보기 주소는 열지 않는다.
3. `SMS_TO_1`과 `SMS_TO_2`는 서로 다른 담당자 휴대폰 번호다. 두 번호와 `SMS_FROM`(등록된 발신번호, 숫자만), `SOLAPI_API_KEY`, `SOLAPI_API_SECRET`은 모두 Worker의 암호화된 비밀값으로 설정한다. 소스, 대화, 배포 로그에 값을 남기지 않는다.
4. 발송 준비가 끝나면 D1 백업 후 [outbox.sql](../deploy/cloudflare/geo-consultation-sms/outbox.sql)을 한 번 적용한다. 이때부터 신규 접수만 집계한다. 활성화 전까지 `SMS_ENABLED=false`와 빈 실행 일정을 유지한다. 활성화 시 `SMS_ENABLED=true`와 UTC 기준 5분 주기의 Cron Trigger `*/5 0-12,23 * * *`를 설정한다. 첫 발송은 양쪽 휴대폰 수신까지 확인한다.

### 확인과 중지

- `node --test deploy/cloudflare/geo-consultation-sms/worker.test.mjs`는 실제 발송 없이 신규 접수, 중복, 두 수신처의 개별 처리와 재시도를 검증한다.
- `SELECT recipient, state, COUNT(*) FROM consultation_sms GROUP BY recipient, state`로 상태를 확인한다. `accepted`는 [발송 API](https://solapi.com/developers/api/messages)가 요청을 접수한 상태다. 단말 수신 여부는 솔라피 내역에서 구분한다.
- 요청 제한 응답(429)은 해당 수신처만 최대 세 번까지 시도한다. `failed`는 거절 또는 시도 횟수 초과, `unknown`은 결과 불명이다. `sending`이 장시간 지속되거나 결과가 불명확하면 유료 중복 발송을 막기 위해 솔라피 접수 내역부터 대조한다.
- 중지할 때 실행 일정을 해제하고 `SMS_ENABLED=false`로 전환한다. 이후 새 요청도 쌓지 않으려면 `DROP TRIGGER IF EXISTS consultation_sms_received`로 문자용 트리거만 해제한다. 재개할 때 기존 대기 건을 확인하고 제거했던 트리거만 복원한다.

## 관리자 웹 푸시

문자와 웹 푸시를 각각 켜거나 함께 사용할 수 있다. 푸시는 [이메일 관리자 문의함](https://bcarmotors.com/admin/#/inbox) 또는 [담당자 문의함](https://bcarmotors.com/staff/#/inbox)에서 직접 등록한 기기로만 보낸다. 기존 문의는 등록할 때 제외한다. 알림에는 새 상담 건수만 표시하며, 누르면 로그인으로 보호된 문의함이 열린다.

- 아이폰은 iOS 16.4 이상에서 Safari로 문의함을 열고 **공유 → 홈 화면에 추가**를 선택한다. 홈 화면의 BCAR 아이콘을 눌러 로그인한 뒤 **푸시 알림 켜기 → 허용**을 누른다.
- 안드로이드는 Chrome에서 문의함을 열고 **푸시 알림 켜기 → 허용**을 누른다. 휴대폰마다 한 번씩 설정한다.
- 등록된 기기에서 **푸시 알림 끄기**를 누르면 해당 기기의 구독이 해제된다. 공용 기기에서는 알림을 켜지 않는다. 로그아웃해도 기기 구독은 유지된다.

### 배포와 점검

1. 운영 상담 D1에 [기기 등록 테이블](../geo-publisher/pages/migrations/0005_push.sql)을 한 번 생성한다. 구독 주소와 키를 로그로 출력하지 않는다.
2. [전송 Worker](../geo-publisher/pages/push-worker.ts)의 이름은 `bcar-geo-consultation-push`다. 운영 D1을 `GEO_DB`에 연결하고 공개 주소는 열지 않는다. Pages의 관리자 목록이 변경되면 Worker 비밀값 `ACCESS_ADMIN_EMAILS`도 함께 갱신하고 권한을 회수한 계정의 기기 등록을 삭제한다.
3. 최초 배포 시 VAPID P-256 키 쌍을 생성한다. 공개키는 압축하지 않은 원시 키를 base64url로 인코딩해 Pages와 Worker의 `GEO_PUSH_PUBLIC_KEY`에 동일하게 넣는다. 개인키는 JWK의 `d` 값만 Worker 비밀값 `GEO_PUSH_PRIVATE_KEY`에 보관한다. 재배포할 때 키를 유지한다. 키 교체 시 기존 기기는 구독을 해제하고 다시 등록한다.
4. Pages Functions를 배포하고 정적 사이트를 갱신한다. `/admin/alerts.js`와 `/api/admin/push`는 Access 인증을 유지한다. Worker 일정은 UTC 기준 `*/5 0-12,23 * * *`로 설정한다. 한국 시간 오전 8시부터 오후 9시 55분까지 5분마다 신규 문의가 있으면 기기별로 한 번에 알린다. 마지막 실행 이후 쌓인 문의는 다음 날 오전 8시에 모아서 알린다.
5. `geo-publisher/pages`에서 `npm run check`와 `npm test`로 모의 전송을 확인한다. 운영에서는 `SELECT COUNT(*) AS devices, SUM(failures > 0) AS retrying FROM consultation_push_devices`로 등록 및 재시도 현황을 확인한다. 전송을 중지하려면 Worker 일정을 해제한다. 재개하면 마지막으로 푸시 서비스가 수락한 문의 이후의 새 문의를 집계한다.

## 공개 종료 후 매물 조회

운영 문의함, 행동 로그, 유입 경로와 매물별 집계의 매물번호를 누르면 인증된 관리자와 담당자가 차량 제원, 가격, 옵션과 사진을 확인할 수 있다. 문의는 접수 시각, 행동과 이동 경로는 서버에 기록된 시각을 사용한다. 집계처럼 시각이 없는 링크는 현재 매물 또는 마지막 공개본을 보여 준다. **공개 종료**는 판매 완료 여부와 관계없이 현재 공개 목록에 없다는 뜻이다. 보관 시작보다 오래된 기록에는 최초 보관본임을 안내하며 보관본이 없는 경우에는 매물번호만 남는다.

공개 게시기는 변경되거나 사라지는 상세 페이지의 기존 R2 키와 교체 시각만 비공개 이력에 추가한다. 사진은 해당 버전에서 참조한 파일만 순번을 검증해 제공한다. 공개 라우팅과 사이트맵은 현재 게시본만 사용한다. 마진 변경 시 직전 구간 설정을 보관해 조회 시각의 판매가격을 계산한다. 과거 매물 화면에는 상담 접수, 방문 추적, 성능기록부를 넣지 않는다.

보관 데이터는 비공개 R2의 geo-public/inventory/current.json 안에 있는 history.partitions에서 참조한다. 저장소를 정리할 때 이력에서 참조하는 색인과 상세 파일, 상세 파일이 가리키는 원본 사진을 유지한다. 과거 설정은 geo-public/margins.json의 prior에 있으며 설정 화면에 노출하지 않는다.
