# GEO 구매 상담 접수와 관리자 문의함

카탈로그의 `site.consultationInbox`를 켜면 구매 상담 폼은 공개 매물번호, 답변받을 전화번호 또는 이메일, 문의 내용을 같은 사이트의 Pages Function으로 보낸다. 함수는 신규 문의의 매물번호를 최신 배포의 공개 매물 목록과 대조한다. D1에 저장한 뒤 접수번호를 반환한다. 한 화면에서 같은 문의를 재시도하면 같은 요청 키를 사용하고, 서버는 매물이 내려간 뒤에도 이미 저장한 문의의 재시도에 같은 번호를 반환한다. 페이지를 닫거나 다시 불러오면 작성 중 내용과 요청 키는 사라진다.

`/admin/`에서 담당자는 신규, 상담 중, 완료로 문의 상태를 바꾼다. D1은 변경 시각과 담당자, 변경 버전을 남긴다. 오래 열린 화면에서 다른 담당자가 바꾼 상태를 덮어쓰려 하면 관리자에게 다시 조회하라고 안내한다. Pages Functions는 관리 화면과 관리 API 모두에서 Cloudflare Access가 서명한 애플리케이션 토큰의 발급자, 대상, 만료 시각, 서명을 검증하고, 토큰의 이메일을 담당자 허용 목록과 비교한다. 응답은 브라우저와 CDN에 캐시하지 않는다. [Cloudflare Access 애플리케이션 토큰](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/) · [토큰 검증](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)

## 방문 분석과 행동 로그

관리자 화면의 **방문 분석**에서 오늘·최근 7일·30일을 한국시간 기준으로 조회한다. 방문 수는 기간 내 활동한 임시 방문 ID의 개수다. 전체 페이지 조회는 홈·목록·관심 매물·상세 조회의 합이다. 유입 경로 표에는 방문 수 기준 상위 50개 유입처·유형·캠페인 조합과 각 경로의 조회, 상담창 열기, 실제 접수 건수가 나온다. 방문 ID가 없는 과거 이벤트와 미연결 서버 접수도 전체 건수와 행동 로그에는 남는다. 매물번호 입력은 매물 표와 행동 로그에 적용한다.

**행동 로그 → 방문자별**에서는 필터 조건에 맞는 마지막 활동 순으로 방문자의 최근 유입, 방문 횟수, 행동 건수와 마지막 행동을 표시한다. 방문자 ID를 누르면 선택한 기간의 해당 방문자 전체 행동을, 방문 ID를 누르면 한 방문의 첫 화면과 행동 순서를 볼 수 있다. 익명 브라우저 ID가 없는 기존 방문은 각각 단일 방문으로 표시한다. **전체 행동**에는 방문에 연결되지 않은 과거 기록과 봇 요청도 포함한다. 전체 로그는 서버 수신 최신순, 방문 상세는 브라우저에서 매긴 순번을 기준으로 처음부터 30건씩 읽는다. 각 행의 시각은 서버 수신 시각이다. 문의를 처음 저장할 때 D1 트리거가 제출과 같은 순번으로 실제 접수 이벤트를 한 번만 만들고 문의함의 임시 방문 정보는 즉시 비운다. 수신 순서가 바뀌어도 방문 상세에는 제출 뒤에 접수가 나온다. 접수 미확인은 브라우저에서 성공을 확인하지 못한 경우로, 실제 접수와 동시에 기록될 수 있다. [D1 트랜잭션과 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)

- 탭의 `sessionStorage`에 임의 ID와 첫 유입 정보, 순번, 마지막 활동 시각을 둔다. 30분 이상 활동이 없거나 새 외부 유입이 확인되면 새 방문으로 센다. 탭 저장소가 차단되면 해당 문서 안에서만 연결된다. 브라우저의 `localStorage`에 무작위 ID와 발급 시각을 두고, 발급 후 30일이 지나면 다음 행동에서 새 ID와 방문을 시작한다. 저장소가 차단되면 브라우저별 연결을 생략한다. 기기 간 재방문과 같은 브라우저를 쓰는 여러 사람을 구분할 수 없다. 이 기간은 ID의 유효기간이며 서버 원장 보관 기간은 별도로 정한다.
- 화면 이동, 매물 선택, 검색 결과 구간, 차종 필터·정렬·초기화, 관심 매물 추가·삭제, 사진 열기·넘기기·닫기, 기록부 노출·열기, 상담창 열기·차량 선택·제출·접수 미확인·닫기를 기록한다. 원본 검색어, 연락처, 상담 내용, 접수번호, IP, 전체 URL, 광고 클릭 ID는 분석 테이블에 저장하지 않는다. 브라우저 전송은 비동기이므로 차단 또는 네트워크 오류 시 누락될 수 있다.
- 유입은 UTM, 광고 식별자 유무, 외부 리퍼러 도메인 순으로 분류한다. 예를 들어 `/?utm_source=naver&utm_medium=cpc&utm_campaign=bcar-spring`은 네이버 클릭 광고로 나온다. `utm_source`는 naver, google, daum, bing, kakao, instagram, facebook, youtube, chatgpt, gemini, claude, copilot, perplexity, pickle을 구분한다. 알려진 도메인 형태의 태그도 인식한다. 그 외 태그는 기타 캠페인, 미등록 외부 도메인은 기타 외부 사이트, 단서가 없으면 직접·미확인이다. 도메인 기반 분류는 추정치다.
- 캠페인은 `bcar-` 다음에 영문자로 시작하는 1~24자의 영문·숫자·하이픈·밑줄 코드만 소문자로 저장하며 숫자 5자리 이상이 연속되면 제외한다. 개인별 식별자나 자유 입력값을 태그에 넣지 않는다.

### AI와 봇 분류

AI 검색·대화 서비스에서 링크를 따라온 브라우저 방문은 일반 방문으로 집계한다. `gemini.google.com`은 Google 검색과 따로 분류한다. `utm_source=chatgpt.com`은 ChatGPT로, `utm_source=pickle`은 피클로 표시한다. 서비스가 단서를 제공하지 않으면 해당 서비스로 추정하지 않는다.

Pages가 정상 응답한 홈·목록·상세 GET 중 식별 가능한 자동 요청은 자바스크립트 실행과 무관하게 `agent_view`로 기록한다. ChatGPT-User, GPTBot, OAI-SearchBot, PerplexityBot, Googlebot 등 User-Agent에 표시된 제품 토큰을 분리한다. 알려지지 않은 봇 토큰은 기타 봇으로 표시한다. 원본 User-Agent는 저장하지 않는다. 토큰은 요청자가 선언한 값이므로 실제 운영 주체를 보증하지 않는다. 차단된 요청, 정적 자산, 리다이렉트와 오류 응답은 집계하지 않는다. 관리자 화면의 **AI·봇 요청** 표와 행동 로그에서 확인할 수 있다.

## 매물 목록과 상세 페이지

홈의 **매물 둘러보기**는 방문 이력과 무관하게 대표 차량 외에 최대 12대를 보여 준다. 최근 확인 순서에서 서로 다른 모델을 우선 고르고, 부족하면 같은 모델의 다른 매물로 채운다. 운영 홈은 대표 사진과 카드 3장의 WebP, 스타일을 HTML에 담는다. 다음 카드는 스크롤 위치에 맞춰 불러온다.

목록에는 처음 24대만 포함한다. 페이지를 넘기면 해당 페이지의 JSON을 요청한다. 검색·정렬·필터·관심 매물 보기와 목록·홈의 상담 차량 선택은 필요할 때 전체 매물의 검색용 데이터만 불러와 같은 화면에서 재사용한다. 상세는 대표 사진을 우선 요청하고 썸네일과 기록부는 화면에 가까워지면 읽는다. 고객용 JS·CSS는 버전별로 브라우저에서 재사용한다. 고객과 관리자 화면 모두 기기에 설치된 시스템 글꼴을 쓴다. 매물과 사진, 기록부, 관리 화면은 매번 접근 권한과 활성 배포를 확인한다.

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

1. 기존 D1은 백업 후 `0003_visitors.sql`까지 마이그레이션을 먼저 적용한다. 신규 D1에는 `0001_inbox.sql`부터 순서대로 적용한다. 이벤트 원장 복사와 상담 트리거 교체가 포함되므로 적용 완료 후 Functions를 배포한다.
2. 운영 Pages Functions는 모든 경로에서 실행하도록 배포한다. `GEO_EVENTS_ENABLED=true`로 수집을 켜고 **Refresh BCAR Motors inventory**를 실행해 HTML과 JS를 다시 발행한다. 운영용 생성기는 수동·정기 발행 모두 `site.analyticsEnabled=true`를 적용한다. 외부 공개 여부는 `GEO_PUBLIC_LIVE`와 Cloudflare Access에서 별도로 제어한다.
3. 운영 전 아래 개인정보 안내·동의 및 요청 제한 설정을 점검한다. 유입 태그가 있는 테스트 링크로 들어가 방문 상세에서 첫 화면과 상담 접수 연결, 비관리자 차단 여부를 확인한다.

- Pages에서 `GEO_DB` D1 바인딩과 마이그레이션을 환경별로 구성한다. 인증된 검토 환경의 데이터베이스는 운영과 분리한다. 로컬 설정의 데이터베이스 ID는 모의 값이다. 페이지에서 상담을 활성화할 때 함수에 `GEO_PUBLIC_ORIGIN`을 정확한 HTTPS origin으로 지정하고 `GEO_INBOX_ENABLED=true`를 설정한다. 이 구성을 통해 미리보기와 기본 프로젝트 호스트에서 운영 문의를 받는 일을 막는다. 이벤트 운영 수집은 별도로 `GEO_EVENTS_ENABLED=true`를 설정한다. [Pages Functions 바인딩](https://developers.cloudflare.com/pages/functions/bindings/)
- 관리자 Access 앱이 `/admin`, `/admin/*`, `/api/admin/*`를 보호하도록 설정하고 기본 Pages 도메인과 다른 배포 주소에서 접근을 확인한다. 함수에는 `ACCESS_TEAM_DOMAIN`에 팀의 HTTPS origin, `ACCESS_AUD`에 앱 대상 ID, `ACCESS_ADMIN_EMAILS`에 쉼표로 구분한 실제 담당자 주소를 설정한다. 검토 중에는 프로젝트 미리보기 자체도 Access로 제한한다. Pages **Fail closed** 설정을 선택해 함수 한도에 도달한 경로도 접근 검사를 건너뛰지 않게 한다. 테스트·운영별 바인딩, JWT, 주소를 배포 설정에서 관리한다. [Access를 적용한 자체 호스팅 앱](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) · [Pages Fail open / closed](https://developers.cloudflare.com/pages/functions/routing/#fail-open--closed)
- 공개 전에 같은 사이트의 `/api/consultations`와 `/api/events`를 대상으로 Cloudflare WAF 요청 제한을 적용하고 예상 정상 동작량으로 조정한다. Cloudflare Free 영역에서는 IP별 10초 단위의 제한 규칙 한 개를 두 경로에 적용할 수 있다. 애플리케이션은 요청 크기, Origin과 고정 스키마를 별도로 검증한다. [Cloudflare Rate Limiting Rules](https://developers.cloudflare.com/waf/rate-limiting-rules/)
- D1 대시보드의 **Analytics**에서 `rowsRead`, `rowsWritten`, 저장 크기를 확인한다. Functions는 프로젝트 **Functions**와 계정 Workers 사용량을 확인한다. 무료 한도는 확인일 기준 Functions와 Workers 합산 일 10만 요청, D1 일 500만 읽기·10만 쓰기 행, 무료 DB당 500MB다. 인덱스 유지에도 쓰기 행이 발생한다. 대시보드는 기간으로 인덱싱된 이벤트 원장에 직접 집계하므로 실제 트래픽에서 읽기량을 확인한다. [Pages Functions 요금](https://developers.cloudflare.com/pages/functions/pricing/) · [D1 요금](https://developers.cloudflare.com/d1/platform/pricing/) · [D1 한도](https://developers.cloudflare.com/d1/platform/limits/) · [D1 Analytics](https://developers.cloudflare.com/d1/observability/metrics-analytics/)
- 운영 개인정보 안내, 고객 문의의 보관·삭제 절차와 방문 이벤트 보관 기간을 확정한다. 첫 버전은 방문 원장에서 조회하며 집계 보관과 자동 정리는 다음 운영 연결에 포함한다. 향후 메일 알림은 발송 도메인과 담당자가 확정된 뒤 별도 큐 또는 아웃박스로 연결한다. 실제 접수 트랜잭션의 성공 여부와 알림 재시도는 독립적으로 다루며, 알림에는 관리자 화면으로 이동할 수 있는 최소 정보만 제공한다.
