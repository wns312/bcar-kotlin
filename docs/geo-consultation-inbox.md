# GEO 구매 상담 접수와 관리자 문의함

카탈로그의 `site.consultationInbox`를 켜면 구매 상담 폼은 공개 매물번호, 답변받을 전화번호 또는 이메일, 문의 내용을 같은 사이트의 Pages Function으로 보낸다. 함수는 신규 문의의 매물번호를 최신 배포의 공개 매물 목록과 대조한다. D1에 저장한 뒤 접수번호를 반환한다. 한 화면에서 같은 문의를 재시도하면 같은 요청 키를 사용하고, 서버는 매물이 내려간 뒤에도 이미 저장한 문의의 재시도에 같은 번호를 반환한다. 페이지를 닫거나 다시 불러오면 작성 중 내용과 요청 키는 사라진다.

`/admin/`에서 담당자는 신규, 상담 중, 완료로 문의 상태를 바꾼다. D1은 변경 시각과 담당자, 변경 버전을 남긴다. 오래 열린 화면에서 다른 담당자가 바꾼 상태를 덮어쓰려 하면 관리자에게 다시 조회하라고 안내한다. Pages Functions는 관리 화면과 관리 API 모두에서 Cloudflare Access가 서명한 애플리케이션 토큰의 발급자, 대상, 만료 시각, 서명을 검증하고, 토큰의 이메일을 담당자 허용 목록과 비교한다. 응답은 브라우저와 CDN에 캐시하지 않는다. [Cloudflare Access 애플리케이션 토큰](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/) · [토큰 검증](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)

브라우저 방문 수집은 카탈로그와 함수에서 각각 켤 수 있다. 브라우저는 홈·목록 조회, 상세 조회, 검색, 사진 열기, 실제로 연결된 기록부 노출, 상담창 열기, 제출 시도를 보낸다. 이벤트 테이블은 임의 이벤트 ID, 시각, 화면 구분, 해당하는 경우 공개 매물번호만 동작과 함께 저장한다. 검색어, 연락처, 문의 내용, 접수번호, IP 주소, 리퍼러는 이벤트에 포함하지 않는다. D1은 문의를 처음 저장한 트랜잭션에서 서버 접수 이벤트 한 건을 생성한다. 대시보드에서는 오늘·최근 7일·30일을 한국시간 기준으로 조회한다. 규모를 확인할 수 있도록 전체 건수와 활동 상위 25개 매물 또는 지정한 한 매물을 표시한다. [D1 트랜잭션과 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)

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

- Pages에서 `GEO_DB` D1 바인딩과 마이그레이션을 환경별로 구성한다. 인증된 검토 환경의 데이터베이스는 운영과 분리한다. 로컬 설정의 데이터베이스 ID는 모의 값이다. 페이지에서 상담을 활성화할 때 함수에 `GEO_PUBLIC_ORIGIN`을 정확한 HTTPS origin으로 지정하고 `GEO_INBOX_ENABLED=true`를 설정한다. 이 구성을 통해 미리보기와 기본 프로젝트 호스트에서 운영 문의를 받는 일을 막는다. 이벤트 운영 수집은 별도로 `GEO_EVENTS_ENABLED=true`를 설정한다. [Pages Functions 바인딩](https://developers.cloudflare.com/pages/functions/bindings/)
- 관리자 Access 앱이 `/admin`, `/admin/*`, `/api/admin/*`를 보호하도록 설정하고 기본 Pages 도메인과 다른 배포 주소에서 접근을 확인한다. 함수에는 `ACCESS_TEAM_DOMAIN`에 팀의 HTTPS origin, `ACCESS_AUD`에 앱 대상 ID, `ACCESS_ADMIN_EMAILS`에 쉼표로 구분한 실제 담당자 주소를 설정한다. 검토 중에는 프로젝트 미리보기 자체도 Access로 제한한다. Pages **Fail closed** 설정을 선택해 함수 한도에 도달한 경로도 접근 검사를 건너뛰지 않게 한다. 테스트·운영별 바인딩, JWT, 주소를 배포 설정에서 관리한다. [Access를 적용한 자체 호스팅 앱](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) · [Pages Fail open / closed](https://developers.cloudflare.com/pages/functions/routing/#fail-open--closed)
- 공개 전에 같은 사이트의 `/api/consultations`와 `/api/events`를 대상으로 Cloudflare WAF 요청 제한을 적용하고 예상 정상 동작량으로 조정한다. Cloudflare Free 영역에서는 IP별 10초 단위의 제한 규칙 한 개를 두 경로에 적용할 수 있다. 애플리케이션은 요청 크기, Origin과 고정 스키마를 별도로 검증한다. [Cloudflare Rate Limiting Rules](https://developers.cloudflare.com/waf/rate-limiting-rules/)
- D1 대시보드의 **Analytics**에서 `rowsRead`, `rowsWritten`, 저장 크기를 확인한다. Functions는 프로젝트 **Functions**와 계정 Workers 사용량을 확인한다. 무료 한도는 확인일 기준 Functions와 Workers 합산 일 10만 요청, D1 일 500만 읽기·10만 쓰기 행, 무료 DB당 500MB다. 인덱스 유지에도 쓰기 행이 발생한다. 대시보드는 기간으로 인덱싱된 이벤트 원장에 직접 집계하므로 실제 트래픽에서 읽기량을 확인한다. [Pages Functions 요금](https://developers.cloudflare.com/pages/functions/pricing/) · [D1 요금](https://developers.cloudflare.com/d1/platform/pricing/) · [D1 한도](https://developers.cloudflare.com/d1/platform/limits/) · [D1 Analytics](https://developers.cloudflare.com/d1/observability/metrics-analytics/)
- 운영 개인정보 안내, 고객 문의의 보관·삭제 절차와 방문 이벤트 보관 기간을 확정한다. 첫 버전은 방문 원장에서 조회하며 집계 보관과 자동 정리는 다음 운영 연결에 포함한다. 향후 메일 알림은 발송 도메인과 담당자가 확정된 뒤 별도 큐 또는 아웃박스로 연결한다. 실제 접수 트랜잭션의 성공 여부와 알림 재시도는 독립적으로 다루며, 알림에는 관리자 화면으로 이동할 수 있는 최소 정보만 제공한다.
