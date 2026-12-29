# 차키캐치 계정과 상사별 권한

## 2026년 12월 29일 운영 기록

- 15시 16분 KST에 배포된 Pages 버전은 `d53d4a94-1601-4c8d-a301-5c123a17b467`이다. Cloudflare에 기록된 소스 식별자는 `837273b`다.
- 운영 D1에서 0011까지의 스키마와 활성 마스터 1명, 운영 관리자 발급 0건, 기존 담당자 1명, 상담 2건, 푸시 등록 2건을 확인했다. 마스터는 운영 관리자 업무도 수행한다.
- `GEO_PLATFORM_RBAC=true`, `GEO_CHAKEY_MODE=live`다. 상사 API는 꺼져 있고 `dealership_settings.require_mapping=0`이다. 기존 매물과 상담에 상사를 임의로 배정하지 않았다.
- [운영 관리자 관리](https://admin.chakeycatch.com/admin/platform-admins.html)에서 마스터가 발급·정지·복구와 변경 이력 조회를 할 수 있다. [기존 담당자 계정 관리](https://admin.chakeycatch.com/admin/accounts.html)도 마스터만 접근한다.

### 저장소 복구 범위

이전 작업의 원본 커밋을 Git에서 찾지 못해 `c3ecf54`의 대시보드와 도우미 화면을 유지하면서 소스를 복구했다. 이 작업에서 운영 재배포, DB 변경, 계정 발급은 하지 않았다.

- R2에서 계정 화면 파일 5개를 복원했다. `admin/platform-admins.html`, `.js`, `.css`와 `admin/accounts.html`, `assets/staff.css`다. 운영 `GEO_ADMIN_RELEASE`는 `2868ce2fe8aeb1f4b549ed0852f7ba8a2f01eefcf1465ca9f3154372a577b3c7`이다. 이 값이 있으면 관리자 호스트에서는 이 다섯 경로만 `geo-public/admin/<릴리스>/`에서 읽는다. 실패 시 이전 파일로 대체하지 않는다.
- 운영 D1의 스키마를 바탕으로 [0009](../../geo-publisher/pages/migrations/0009_dealerships.sql), [0010](../../geo-publisher/pages/migrations/0010_master_permissions.sql), [0011](../../geo-publisher/pages/migrations/0011_platform_admins.sql)을 재구성했다. 새 로컬 DB에 순서대로 적용한 뒤 최종 테이블·뷰·인덱스·트리거 55개의 SQL이 모두 일치했다. 이전 파일명과 중간 단계의 뷰 정의는 추정했다. 이미 같은 스키마가 있는 운영 DB에는 다시 적용하지 않는다.
- 배포된 Worker 번들과 로컬 Wrangler 최소화 빌드를 비교했다. 문자 Worker는 바이트 단위로 일치했고 Access와 푸시 Worker는 지역 변수명을 통일해 비교한 결과가 일치했다.
- Pages Functions 원본을 가져올 수 없어 접근 검사, 계정 API, 상사 권한 검사와 정적 파일 연결은 다시 작성했다. 로컬 테스트는 임시 키와 모의 계정으로 수행했다. 실제 OTP와 신규 운영 관리자의 전 과정은 운영 환경에서 검증하지 않았다.

## 개발 브랜치 변경점

[상사 입점과 계정 운영 절차](../dealership-onboarding.md)를 참고한다. 아래 권한은 0013과 0014를 포함한 개발 버전 기준이다. 위 운영 기록은 당시 배포 이력이다.

## 로그인과 권한

| 계정 | 허용 범위 |
| --- | --- |
| 차키캐치 마스터 | 운영 관리자 권한 전체, 운영 관리자와 기존 담당자 계정 관리 |
| 운영 관리자 | 검수·문의·분석·매물·푸시·운영 도우미. 계정 관리는 불가 |
| 기존 담당자 | 별도 아이디와 세션으로 기존 상담·푸시·검수·마진·통계·도우미 사용. 상사 심사와 재고 API는 차단 |
| 상사 대표 | 소속 상사의 매물·상담 조회와 딜러 초대·소속 종료, 상사관리자 위임·회수 |
| 상사 매니저 | 딜러 소속을 유지하며 같은 상사의 매물·상담 전체 조회. 재위임 불가 |
| 딜러 | 본인이 담당하는 소속 상사의 매물·상담만 조회 |

### 운영 관리자 발급과 차단

1. 마스터가 최근 15분 이내에 인증한 뒤 이름, 이메일과 사유를 입력한다. 발급 시 D1에 초대와 변경 이력을 함께 저장한다. 로그인 주소를 본인에게 전달한다. 초대 메일은 자동 발송하지 않는다.
2. [이메일 로그인](https://admin.chakeycatch.com/admin/) 시 Cloudflare Access가 본인 확인을 담당한다. 마스터의 기존 허용 정책을 유지한다. 운영 관리자용 외부 평가 정책이 [평가 Worker](../../geo-publisher/pages/access-worker.ts)의 `/evaluate`를 호출한다. Worker는 팀 서명을 검증한 뒤 D1의 발급 상태를 조회하고 요청 nonce와 결과에 서명한다. `/keys`에는 공개 키만 노출한다. 개별 이메일을 Access 정책에 추가할 필요가 없다.
3. Pages는 관리자 앱의 `ACCESS_ADMIN_AUD`와 기존 앱의 `ACCESS_AUD`를 구분한다. 검증된 발급자·주체·이메일을 사용한다. 발급 이후 인증한 사용자가 처음 관리자 홈을 열면 대기 중인 초대가 해당 주체에 연결된다. API와 정적 파일 요청만으로는 연결되지 않는다. 이후 요청마다 활성 권한을 확인한다.
4. 정지 시 기존 토큰으로도 접근이 차단되고 등록 기기가 삭제된다. 복구 시 새로 인증하고 푸시를 다시 등록한다. 동시에 같은 버전을 수정하면 두 번째 요청은 거절한다. 계정별 화면에서 최근 30건의 이력을 볼 수 있다.

### 상사 데이터와 지역

상사와 매물에는 각각 5자리 지역 코드를 둔다. 권한은 활성 소속과 매물·상담 담당 관계로 결정한다. 제출·공개 상태의 정규화된 차량번호는 상사 전체에서 중복될 수 없다. 매물 접수 시점의 상사와 담당자를 상담에 기록한다. 상사에 배정된 상담은 기존 상담함과 문자·푸시 알림에서 제외한다.

`GEO_PARTNER_ENABLED=true`일 때만 고객 호스트의 `/api/partner/` 경로를 연다. 본인 확인을 마친 내부 로그인 처리기가 활성 소속을 검증해 12시간 이내의 세션을 발급한다. 신규 입점 화면은 전용 Access 앱과 별도 활성화 설정이 필요하다. 대표의 권한 위임에는 15분 이내 재인증과 동일 출처 요청이 필요하다. 위임 회수에는 위임 ID를 함께 보내야 한다. 소속·사용자·상사가 정지되면 세션과 위임도 종료된다.

## 재현과 배포 주의사항

- 새 DB는 0001부터 0014까지 순서대로 적용한다. [첫 마스터 SQL](../../geo-publisher/pages/operations/bootstrap-master.sql)은 계정이 없는 DB에서만 검증된 Access issuer와 subject를 바인딩해 실행한다. 이메일만으로 마스터가 되지 않는다.
- `wrangler.access.jsonc`와 푸시·문자 설정은 로컬 DB를 가리킨다. 운영에서는 각 바인딩과 암호화된 비밀값을 유지한다. 평가 Worker에는 `ACCESS_TEAM_DOMAIN`과 `ACCESS_EVALUATION_JWK`가 필요하다. 개인 키나 JWT를 저장소에 남기지 않는다.
- 기존 매물 매핑과 소속 검증을 끝내기 전에 `require_mapping=1`로 전환하면 연결되지 않은 매물은 상담을 받을 수 없다. 문자 알림을 쓰는 DB에는 [상담함 운영 문서](../geo-consultation-inbox.md)의 트리거 교체 절차를 따른다.
- 다음 배포 전 별도 환경에서 마스터와 별도 테스트 계정으로 OTP, 발급, 첫 로그인, 정지, 복구, 재인증 및 기기 해제를 확인한다.

저장소 루트에서 로컬 테스트를 실행한다.

```sh
./gradlew :geo-publisher:test
cd geo-publisher/pages
npm ci
npm run check
node --test test/*.test.ts ../../deploy/cloudflare/geo-consultation-sms/worker.test.mjs
```
