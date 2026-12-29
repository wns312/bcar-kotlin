# 외부 상사 재고 관리

## 적용 상태

어드민의 상사·소속·세션·매물·상담 테이블을 그대로 참조한다. 외부 상사 재고는 D1에 분리하며 수원 DynamoDB 수집, 일괄 비활성화, 채널 배정, 광고와 GEO 발행에 쓰지 않는다. 기존 목록 수집을 실행해도 파트너 매물을 정리할 수 없다. 추가 DB나 주기적 상사별 로그인은 없다.

[어드민 복원본](https://github.com/wns312/bcar-kotlin/pull/109)의 마이그레이션 0009~0011과 인증 모듈을 사용한다. 복원본의 D1 객체 55개는 운영 스키마를 바탕으로 준비했던 테스트 구조와 일치했다. 별도 복제 스키마는 제거했다. 원본 Pages Functions는 복원 과정에서 재작성됐으며 운영 코드와의 바이트 일치는 확인되지 않았다. [복구 기록](chakeycatch-membership/README.md)을 참고한다.

## 기본 비활성 경로

- `admin.chakeycatch.com/api/admin/inventory`는 관리자 Access와 활성 마스터·운영 관리자 권한을 검사한다. 초대만 받은 계정은 이 API에서 활성화되지 않는다. 중지된 계정이나 복구 이전의 토큰도 거절한다.
- `chakeycatch.com/api/partner/inventory`는 내부 인증기가 발급한 소속별 세션을 요구한다. 쓰기는 동일 출처 JSON과 `X-Chakey-Request: partner`를 함께 검사한다. 로그인과 소속 관리는 [상사 전용 화면](dealership-onboarding.md)에서 처리한다. [카모두 크롬 확장 프로그램](../extensions/carmodoo/README.md)은 전용 하위 경로에서 선택한 건만 대조하고 검수 대기로 접수한다.
- 두 경로 모두 기존 사이트의 live 모드와 `GEO_PLATFORM_RBAC=true`, `GEO_INVENTORY_ENABLED=true`가 필요하다. 상사 경로에는 `GEO_PARTNER_ENABLED=true`도 필요하다. 등록 및 재확인에는 `GEO_INVENTORY_VALIDITY_MS`로 양의 정수 유효기간을 정한다. 값이 없거나 잘못된 경우 수명 연장은 차단하고 기존 매물의 판매·반환·중지 처리는 유지한다.
- 이 설정은 재고 검수용 API만 제어한다. 소비자 검색·상세 공개와 실제 알림 전송은 별도 검증을 마친 뒤 연결한다.

## 코드와 권한

모든 경로는 `geo-publisher/pages` 기준이다.

| 구성 요소 | 책임 |
| --- | --- |
| `migrations/0012_partner_inventory.sql` | 전산 연결, 판매 회차, 검증된 실차, 명령 이력, 수원 공개 번호 대조, 상담 차단 |
| `src/inventory/api.ts` | `handleInventory(request, db, session, validityMs)`로 인증된 호스트에서만 호출한다. 응답 캐시 금지, 같은 출처의 JSON 쓰기만 허용 |
| `src/inventory/commands.ts` | 입력 검증, 세션 및 권한 재조회, 중복 요청 판정, 상태 변경과 이력 조회 |
| `src/inventory/legacy.ts` | R2 현재 공개본과 검증된 수원 차량 목록 대조. 내부 서비스에서만 호출 |
| `src/inventory/publication.ts` | 전체 번호 목록을 한 트랜잭션에서 교체하고 공개 조건을 조회 |
| `functions/api/admin/inventory.ts`, `src/partner.ts` | 관리자 및 상사 API 진입점 |

상사 요청은 기존 인증기가 확인한 `{kind:"partner",digest}`를 전달한다. 검수자는 검증 완료된 JWT의 `{kind:"reviewer",platformId,identity}`를 전달한다. 현재 권한은 각각 `active_partner_sessions`와 `platform_permissions.can_review`에서 매 명령마다 확인한다. 요청 본문의 역할, 사용자나 헤더로 세션을 구성하면 안 된다. 확장 프로그램은 상사 웹 화면에서 검토할 최소 필드만 전달한다. 카모두 비밀번호·쿠키·원문 HTML은 수집하지 않는다.

| 행위 | 허용 범위 |
| --- | --- |
| 전산 연결 및 해지 | 검수자가 입점 승인된 상사와 전산의 상사 키를 대조한다. 허가 증빙과 실제 보유 상사의 상담 경로를 검증하고 불투명한 참조값 두 개 및 만료시각을 남긴다. 잘못된 매핑은 해지하고 새 ID로 다시 검증한다. |
| 등록 및 갱신 | 활성 대표 또는 위임받은 관리자에게는 소속 상사, 딜러에게는 본인 배정분만 허용한다. 수원 지역 코드 4111로 시작하는 상사, 알선, 소속·지역 불일치, 직접 확인이 빠진 입력은 거절한다. |
| 검수 및 중지 | 검수자는 소유 상사, 실차 식별값, 보유 증빙, 광고 권리 증빙을 확인한다. 검수자가 내린 중지는 사유를 기록하며 해제와 승인도 각각 수행한다. |
| 가격·상태 이력 | 같은 매물 접근 권한으로만 조회한다. 보유·광고 증빙과 내부 연락처, 심사자 식별값은 응답에 포함하지 않는다. |

## 상사가 선택한 차량만 처리

등록 예시는 테스트용이다. `assignedId`는 해당 상사의 유효한 딜러 소속 ID이며 대표·관리자는 미배정으로 등록할 수 있다.

```json
{
  "action": "register", "requestId": "96f4064e-c1f6-4560-9535-877cb9a00724",
  "bindingId": "binding-a", "ownerAgencyKey": "agency-a",
  "externalId": "stock-1", "presentation": "P-1001",
  "plate": "00가1001", "regionCode": "41461", "trade": "direct",
  "assignedId": null, "priceManwon": 1250, "confirmed": true
}
```

- GET은 50개씩 조회한다. 다음 페이지는 `after`를 쓴다. 한 매물의 이력은 `history=<listingId>`와 선택적 `before=<eventId>`로 조회한다.
- POST에서 `import`의 `rows`는 사용자가 확인한 등록 명령 1~20건이다. 각 행은 별도 트랜잭션이다. 빈 입력과 부분 실패, 파일에 없는 차량은 다른 재고에 영향을 주지 않는다. 갱신도 사용자가 선택한 매물별 `renew` 명령으로 처리한다. 같은 출처에서 다시 읽었다는 이유로 보유 확인시각을 연장하지 않는다.
- 등록 후 응답의 `listingId`, `version`을 다음 명령에 전달한다. 각 동작마다 새 UUID v4를 생성한다. 통신이 끊기면 같은 요청을 그대로 보낸다. 재전송하면 처음의 이벤트 번호와 현재 상태를 반환한다. 한 ID로 다른 내용을 보내면 거절한다.
- 신규 등록은 검수 대기다. `price`에는 변경할 `priceManwon`, `renew`에는 `confirmed=true`가 필요하다. 두 경우 모두 재승인 전까지 공개를 보류한다. `reserve`는 즉시 숨기고 재고 재확인과 재승인을 거쳐 해제한다. `block`과 `unblock`에는 `reasonRef`가 필요하다.
- `approve`의 `vehicleKey`는 검수자가 신뢰할 수 있는 근거로 확인한 공통 실차 키다. 원문 차대번호를 보내지 않는다. `ownerId`, `ownershipRef`, `rightsRef`를 반드시 함께 검수한다. 참조값 자체는 진위 확인 기능이 없다. 원천의 법적 광고 허가와 실차 증빙 확인이 끝나기 전에 검수 권한으로 입력하지 않는다.
- `sold`, `return`, `withdraw` 및 검수 중지는 같은 매물에서 늦은 가격 변경보다 우선한다. 종료한 판매 회차는 되살릴 수 없다. 재판매에는 새 제시번호와 별도 검수가 필요하다. 실차 키 중복 및 동일 번호의 동시 공개 신청은 차단한다.
- 유효기간은 상사가 고른 갱신 시점과 별개로 서버가 정한 양의 밀리초 값이다. 정책을 정하지 않은 상태에서는 등록·갱신을 열지 않는다. 이력은 등록·갱신 활동 집계에 사용할 수 있으며 요금 청구는 발생하지 않는다.

## 수원 보호와 공개 전 점검

1. 복원된 `0001`~`0011`을 적용한 별도 D1에서 `0012_partner_inventory.sql`을 검증한다. 기존 테이블과 마이그레이션 이력을 확인해 이미 적용된 SQL을 다시 실행하지 않는다. 수원 배치와 기존 `require_mapping`은 변경하지 않는다.
2. 별도 환경에서만 위 설정을 켜고 마스터, 운영 관리자, 상사 대표와 딜러의 실제 로그인·정지·복구를 검증한다. 기존 담당자용 공용 로그인을 파트너 세션으로 사용하지 않는다.
3. 권한이 있는 GEO 발행 서비스에서 저장소의 `tools/partner_legacy_inventory.py`에 있는 `prepare_snapshot`으로 최종 공개된 수원 차량의 `publicId`와 `carNumber` 대응표를 만든다. `syncLegacyRelease`에 단조 증가하는 발행 순번, `geo-public/inventory/current.json` 원본 바이트의 SHA-256, 유효시각, 대응표를 넘긴다. R2의 `_geo-listings.json`에는 ID만 있으므로 대응표를 그 파일에서 복원할 수 없다. 비어 있거나 ID가 빠졌거나 번호가 중복되면 교체를 거절한다. 수원 공개 번호와 최신 한 회차만 D1에 보관한다.
4. 내부 검수 목록의 `eligible`은 D1 기준 후보 표시다. `partner_listings.state` 단독으로 공개 여부를 결정하면 안 된다. 소비자 검색·상세·사진·상담은 매번 `checkLiveListing`의 현재 공개본과 일치하는 결과만 사용해야 한다. 오류·만료·상담 경로 미검증 시 해당 파트너 노출을 막는다. D1 상담 삽입 시점에도 공개 조건을 재검사한다. R2와 D1 사이에는 분산 트랜잭션이 없으므로 포인터 교체와 상담 접수 경합을 별도 리허설한다.
5. 공개 전에 상사별 상담 알림과 검증된 실제 수신처를 연결한다. 기존 수원 알림·공용 수신함에 파트너 문의가 섞이지 않는지 확인한다. 발행 프로세스의 대응표 전달, 고객 화면, 상담 전달, 크롬 확장 프로그램은 이 모듈의 적용 범위 밖이다. 운영상 문제가 발생하면 파트너 경로를 우선 닫고 영향을 받은 전산 연결을 해지한 후 종료 이력과 최신 수원 공개본으로 재검증한다.

## 로컬 검증

```bash
python3 -m unittest discover -s tools -p test_partner_legacy_inventory.py
cd geo-publisher/pages
npm ci
npm run check
WRANGLER_SEND_METRICS=false node --test --test-concurrency=1 test/*.test.ts ../../deploy/cloudflare/geo-consultation-sms/worker.test.mjs
```

Node 24와 Miniflare를 사용한다. 테스트는 저장소의 실제 마이그레이션을 독립된 D1에 적용한다. Pages HTTP 검증은 로컬 서명 키와 모의 계정으로 수행하며 운영 바인딩이 필요 없다.
