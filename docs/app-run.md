# 앱 실행 가이드

이 문서는 `bcar-kotlin` 앱 실행 방법과 실행 인자(`--job`, `--next`)를 정리합니다.

## 1) 실행 전 준비

- 빌드 및 실행: JDK 21 (Gradle Java toolchain, CI, Docker 런타임 공통)

1. Playwright 브라우저 설치

```bash
./gradlew playwrightInstall
```

2. 실행 프로파일 선택
- `local`: [`app/src/main/resources/application-local.yaml`](../app/src/main/resources/application-local.yaml) 사용
- `dev`: [`app/src/main/resources/application-dev.yaml`](../app/src/main/resources/application-dev.yaml) + AWS Secrets Manager(`bcar-dev`)
- `prod`: [`app/src/main/resources/application-prod.yaml`](../app/src/main/resources/application-prod.yaml) + AWS Secrets Manager(`bcar-prod`)

## 2) 실행 커맨드

### Gradle(개발 중 권장)

```bash
./gradlew :app:bootRun --args="--job=collect-draft --next=false --spring.profiles.active=local"
```

### JAR 실행

```bash
./gradlew clean bootJar
java -jar app/build/libs/bcar-0.0.1.jar --job=collect-draft --next=false --spring.profiles.active=local
```

### Docker 실행

```bash
docker build -t bcar-kotlin:local .
docker run --rm bcar-kotlin:local --job=collect-draft --next=false --spring.profiles.active=local
```

## 3) 실행 인자

### `--job`
- 설명: 실행할 잡 이름
- 필수 여부: 실행하려면 사실상 필수
- 값이 없으면: 앱은 실행 가능한 잡 목록만 로그로 출력하고 종료
- 지원 값(현재 코드 기준):
  - `collect-draft`
  - `collect-detail`
  - `assign-cars`
  - `preview-assign-cars`
  - `sync-upload`
  - `collect-category`
- 잘못된 값이면: `Unknown job ...` 예외 발생

### `--next`
- 설명: 현재 잡 성공 후 후속 잡 제출 여부
- 필수 여부: 선택
- 기본값: `true`
- 지원 값: `true`, `false`
- 다른 문자열이면: `Invalid --next value ...` 예외 발생

### `collect-detail` 전용: `--shards`, `--shard`, `--hop`
- `--shards=N`: DynamoDB Scan을 N개 세그먼트로 나눔 (기본 1)
- `--shard=i`: 이 잡이 맡을 세그먼트 (기본: `AWS_BATCH_JOB_ARRAY_INDEX`, 없으면 0)
- `--hop=n`: 체인 몇 번째 잡인지 (기본 0). `batch.detail-max-hops` 초과 시 후속 제출 안 함
- `--idle=n`: 직전까지 연속 0건 hop 수 (체인이 자동으로 넘김). `batch.detail-max-idle-hops`(기본 5)에 도달하면 사이트 장애로 보고 종료

운영 상세 수집은 전체 활성 차량을 DynamoDB 병렬 스캔의 두 구간으로 나눈다. 0번은 No.1 K-CAR, 1번은 진영민이다. 구간 수가 바뀌므로 과거 2~6번 차량도 두 구간에 다시 분배된다. 과거 7구간으로 제출된 잡은 당시 배정과 게이트를 그대로 사용한다. 이미 실행 중인 체인이 끝난 뒤 전환한다. 각 원천의 요청 간격과 중지 기록은 유지하며 403·429에 다른 사이트로 재시도하지 않는다.

운영에서는 한 잡당 신규 매물을 최대 200건 시도한다. 보류도 한 건으로 계산한다. 대상이 많으면 무작위로 뽑아 같은 미해결 매물이 뒤의 차량을 가로막지 않게 한다. 한도 때문에 시도하지 않은 건수는 `postponed`로 구분한다. 보류와 한도 초과만 남으면 해당 체인을 종료하고 다음 정기 수집에서 검토한다. `remaining`은 두 항목을 포함한다. 기존 상세 갱신은 별도 한도를 적용한다.

차량번호와 등록번호가 일치하고 지정된 성능기록부 프레임에 정해진 형식의 JME CheckPaper 주소가 있으면 상세에 링크를 보존하고 사진을 큐에 등록한다. 진단 로그의 `jmeLinks`는 이 링크를 인식한 건수다. JME 원문 다운로드는 요청하지 않으며, 카모두 성능기록부의 보관 검증 기준은 유지한다. 알 수 없는 주소는 `INVALID_REPORT_URL`로 집계한다.

수동 소량 검증에는 `--job=collect-detail --next=false --shards=2 --shard=0 --new-limit=3 --disclosure-limit=0`처럼 대상 구간과 신규 한도를 지정한다. **실제 상세 저장과 자산 큐 등록이 일어난다.** 수동 실행은 정기 완료 카운터를 올리지 않으며 배정이나 업로드를 제출하지 않는다. `--new-limit`은 1부터 설정된 상한까지만 가능하다.

담당 사이트에 정보가 없어 더베스트카의 보완 조회가 필요한 경우에만 해당 매물을 보류할 수 있다. 보완 조회에 403 또는 429 중지가 걸리면 해당 매물을 그대로 두고, 이후 매물은 기존 담당 사이트에서만 처리한다. `deferred`는 이번 구간에서 보류한 신규 상세 건수이며 `remaining`에 포함된다. 보류 건만 남으면 즉시 재시도하지 않고 다음 정기 수집에서 다시 검토한다. 담당 사이트 자체의 장애와 전체 중지 신호는 계속 적용된다. 중지 기록은 원천 제공자의 허용 범위를 확인할 때까지 유지한다.

### 상세 원천 중지와 진단 로그

- 담당 원천에서 403·429를 받거나 공유 게이트가 요청을 거절하면 해당 구간은 현재 묶음까지 저장하고 즉시 체인 완료를 기록한다. 같은 구간의 다음 hop은 제출하지 않는다. 다른 구간과 마지막 체인의 배정 제출은 계속된다. 다음 정기 실행의 첫 잡은 기존 중지 상태를 다시 확인한다. 타임아웃·일시적 전송 실패는 기존 hop과 연속 무진행 한도를 적용한다.
- `Blocked after` 경고에서 `phase=NEW`는 신규, `phase=REFRESH`는 기존 갱신이다. `origin=HTTP status=429`는 받은 응답이고 `origin=GATE status=429`는 허가 단계에서 거절된 요청이다. `retryAfterPresent`는 해당 오류에 헤더 값이 있었는지만 표시한다. 게이트 거절의 false로 최초 응답 헤더 유무를 판단할 수 없다. 자동 재개나 중지 기록 변경은 없다.
- 종료 로그의 `blocked`는 신규 또는 갱신 중 하나라도 원천 장애로 멈추면 참이다. `newBlocked`, `refreshBlocked`, `refreshAttempted`, `refreshDeferred`로 두 단계를 구분한다. 갱신 전용 실행도 갱신 결과를 남기지만 체인 완료 카운터를 변경하지 않는다.
- `outcome`은 원천 중지 PAUSED, 기타 요청 실패 UNAVAILABLE, 보완 조회 보류 DEFERRED, 그 외 처리 종료 COMPLETE 순서로 판정한다. Batch SUCCEEDED는 프로세스가 정상 종료했음을 나타낸다. COMPLETE에도 제외나 파싱 실패가 포함될 수 있다. `done`은 신규 처리 건수, `refreshed`는 기존 상세 갱신 성공 건수다.
- `Detail diagnostics`는 담당 원천·단계별 집계다. `attempts`는 담당 함수 호출 수이며 실제 전송 횟수와 다를 수 있다. `found`는 담당 경로가 유효한 상세를 반환한 수, `misses`는 null 수, `reasons`는 그 사유별 건수다. `fallbackAttempts`와 `fallbackFound`는 보완 함수 호출과 반환 수다. 이미 보완 중지를 기억해 건너뛴 차량은 시도에 포함하지 않는다.
- `encodings`는 상세 HTML을 디코딩할 때 응답 헤더와 앞 8KiB의 charset 선언, 기존 디코더, 바이트 판별 결과, 불일치와 대체문자 여부를 집계한다. KR은 EUC-KR·MS949 계열이다. 판별은 진단에만 사용한다. `INVALID_PATH_NOTICE`는 상세 대신 “잘못된 경로로 접근하였습니다”와 뒤로 가기 스크립트를 반환한 HTTP 200이다. 매물 판매 종료로 해석하지 않는다. ASCII만 있는 페이지도 UTF-8로 판별될 수 있으므로 mismatch만으로 인코딩 장애를 확정하지 않는다. `MISSING_DETAIL_BOX` 역시 접근 안내와 구조 변경을 구분하지 못한다.

### 기존 차량의 옵션·압류·저당 갱신

신규 매물은 기존 상세 응답에서 옵션과 압류·저당을 읽는다. 원천별 요청 간격을 관리하는 `batch.detail-source-gate-table`이 설정된 2구간 및 7구간 수집에서는 신규 수집을 마친 뒤 기존 활성 매물도 구간별로 최대 150대 갱신한다. 확인 시각이 없는 매물부터 처리하고 이후 확인한 지 5일이 지난 차량을 오래된 순으로 갱신한다. 요청 제한이나 수집 중지 신호를 받으면 멈춘다.

- `--disclosure-limit=N`으로 이번 작업에서 기존 상세를 다시 볼 대수를 0~500대 사이로 설정할 수 있다. 0이면 신규 매물만 수집한다. 요청 간격 관리 테이블이 없으면 기존 매물 갱신은 꺼진다.
- 기존 매물만 보완할 때는 해당 환경의 상세 수집 잡에서 `--job=collect-detail --next=false --disclosures-only=true --shards=2 --shard=0 --disclosure-limit=20`처럼 실행한다. 이 예시는 운영 2개 구간 중 첫 구간의 최대 20대에 DB 쓰기를 수행한다. 새 상세 수집, 완료 카운터 증가, 후속 잡 제출은 생략한다.
- 차량번호와 제시번호를 대조하고 저장 시점에 매물번호, 기존 상세 전체와 활성 상태가 그대로인 경우에만 옵션, 압류, 저당, 확인 시각을 갱신한다. 사진과 기록부는 유지한다. 원천에서 확인할 수 없는 압류·저당 값은 삭제한다.
- 신규 외부 등록은 압류와 저당이 모두 확인되고 확인 시각이 7일 이내인 차량만 시도한다. 보류된 건은 재시도 횟수를 사용하지 않는다. 이 변경은 외부에 이미 등록된 광고를 고치지 않는다.

### `sync-upload` 전용: `--user`, `--delete`, `--submit`, `--limit`
- `--user=<id>`: 이 잡이 맡을 유저. 시트 `교차로계정정보`에 없는 id면 예외 — 시트에 없는 유저를 동기화하면 그 계정 매물을 통째로 지우게 된다
- `--delete=false`: 사이트 목록을 훑기만 하고 지우지 않는다 (기본 `true`)
- `--submit=false`: 등록 폼을 채우고 **결제 직전에 멈춘다**. 폼 전체를 `$TMPDIR/upload-<차량번호>.png`로 캡처하고 DB 상태도 건드리지 않는다 (기본 `true`)
- `--limit=N`: 이번 실행에서 올릴 최대 대수 (기본 무제한)

### 파이프라인

`collect-draft → collect-detail(shard 체인) → assign-cars → sync-upload(유저 체인)`

- `collect-draft` 성공 시 `batch.detail-shards`개의 shard 체인이 시작된다. 이전 launch의 체인이 아직 도는 shard는 건너뛴다(잡 이름 접두사로 확인).
- shard 체인이 끝나면(처리할 차량이 없거나 보류 건만 남은 경우 또는 hop·idle 제한에 도달한 경우) `_control.detailChainsDone`을 원자적으로 1 올린다. 그 값이 `shards`와 같아진 **마지막 체인만** `assign-cars`를 제출한다 — 먼저 끝난 체인이 제출하면 아직 수집 중인 shard의 결과가 빠진 채로 할당된다. 카운터는 `collect-draft`가 0으로 리셋한다.
- 잡이 실패해도 후속 제출은 한 번 계산된다 — 무엇을 이을지는 `JobChainDecider`가 정한다. `sync-upload`만 실패해도 다음 유저를 잇고(유저 하나 때문에 나머지가 멈추지 않게), 나머지 잡은 실패 시 아무것도 잇지 않는다. 실패는 Batch 잡 상태로 남는다.
- `sync-upload` 잡 정의는 재시도하지 않는다(`attempts=1`) — 후속 유저를 이미 제출한 잡이 다시 돌면 체인이 두 갈래가 된다. 실패한 유저는 다음 launch에서 다시 맞춰진다.
- `assign-cars`는 시트 유저 순서대로 `sync-upload` 체인을 시작한다. 유저 한 명이 끝나면 그 잡이 다음 유저를 제출한다 — 대상 사이트에 동시에 붙지 않게 한 번에 하나만 돈다. 체인이 이미 돌고 있으면 시작 잡은 제출되지 않는다(`sync-upload-` 접두사로 확인).
- `_control.stopDetail`은 detail뿐 아니라 파이프라인 전체를 세운다 — assign도 제출하지 않는다.

### 배정 점검과 대량 삭제 보호

- 운영 정기 수집에서 후속으로 제출하는 `assign-cars`에만 4096 MiB를 지정한다. 같은 작업 정의를 쓰는 목록 수집의 메모리는 그대로 유지한다.
- 운영 데이터로 계획만 확인할 때는 해당 배치에 메모리 4096 MiB와 `--job=preview-assign-cars --next=false`를 지정한다. 계획 대수는 `wouldAssign`, `wouldRelease`로 기록한다. 배정 저장과 외부 동기화는 수행하지 않는다.
- 활성 배정 차량 중 유료 차량을 제외하고 삭제 대기가 100대 이상이면서 25% 이상이면 정기 배정도 저장 전에 중단한다. 작업이 성공으로 표시돼도 `heldForReview=true`와 `writes=0`이면 외부 동기화가 보류된 상태다. 원천 매물과 외부 게시 상태, 수동 제외 내역을 대조한 뒤 잘못된 삭제 대기 표시만 정정한다. `sync-upload`를 직접 실행하면 이 보호를 거치지 않는다.

### `assign-cars`
시트 `교차로계정정보`(`A2:D` = id, password, targetSite, quota)의 유저마다 활성 차량을 `quota`까지 채운다. `targetSite`는 시트 `사이트정보`(`A2:B` = targetSite, baseUrl)에서 대상 사이트 주소로 바뀐다 — 매칭되는 행이 없으면 잡이 실패한다(건너뛰면 그 계정만 조용히 빠진다). 실패하지 않는다 — 못 채운 대수는 `shortfall`로만 보고.

계산은 `RatioAssignStrategy`(`AssignStrategy` 빈 교체 가능):
1. 유저별 카테고리 목표 = `quota × assign.ratio`. 카테고리는 `CarCategory.of` (수입 > 화물 > 트럭 > 국산 ≤1300 > 국산 >1300)
2. 카테고리별 미할당 공급 vs 미달 수요. 모자라면 유저 요구량 비례로 나눔
3. 비율 맞는 차가 들어와 quota를 넘기는 만큼만 초과 카테고리를 해제(안 올라간 것부터, 비싼 순). 폴백으로 채운 차는 대체 공급이 생길 때까지 유지 — 매 실행 재실행해도 변화 0. `UPLOADED` 해제는 `NEEDS_REMOVAL`로 표시만 하고 내릴 때까지 할당 정보 유지
4. 남은 자리는 `assign.fallback-order` 카테고리의 남은 공급(해제분 포함)으로 채움
5. 실제 차량은 싼 순으로 유저를 돌아가며 한 대씩

분류 불가(`CarCategory.of`가 null — 국산·수입 제조사 목록 어디에도 없음) 차량은 새로 할당하지 않고, 이미 할당돼 있으면 해제 1순위다.
시트에서 빠진 유저가 쥐고 있던 차량도 해제한다 — 아무도 손대지 않아 DB에 묶여 있게 되기 때문. 단 `UPLOADED`였던 차는 `NEEDS_REMOVAL`만 찍히고, 실제로 내리려면 그 계정이 시트로 돌아와야 한다.
`uploadStatus=UPLOADING`인 차량은 해제하지 않으며, 비울 수 없는 자리만큼 신규 유입도 줄인다 — 업로드 중에 목록이 바뀌지 않게.

새로 할당된 차량은 `assignedUserId`, `targetSite`, `assignedAt`, `uploadStatus=PENDING`이 찍힌다.
소스에서 사라졌거나 해제된 `UPLOADED` 차량은 `NEEDS_REMOVAL`로 표시된다. 아직 안 올라간 차가 소스에서 사라지면 그 자리에서 할당을 비운다(`Car.deactivate`).

### `collect-category`
대상 사이트 등록 폼의 분류 트리(세그먼트·제조사·모델·세부모델)를 훑어 cars 테이블 `_categories` 아이템에 JSON으로 저장한다. 폼이 이름이 아니라 `data-value`로 고르기 때문에 필요하다.

파이프라인에 끼우지 않는다 — 트리는 거의 안 바뀌는데 매 launch마다 돌면 업로드만 늦어진다. 1분 30초쯤 걸리고 결과는 71KB 남짓(아이템 한도 400KB).

등록 폼 진입에는 `products=car-normal-60`(기본등록) 파라미터가 필요하다. 없으면 광고상품 선택 페이지로 리다이렉트된다.

### `sync-upload`
유저 한 명의 매물을 대상 사이트와 맞춘다. **사이트가 원천이다** — 관리자가 손으로 올리거나 내린 것도 DB에 반영된다.

구리 교차로(`grkcr.co.kr`)의 업로드 세션은 Chromium에서 [만료된 인증서](https://crt.sh/?id=22169792207)의 공개키(SPKI SHA-256)와 일치하는 인증서의 검증 오류를 예외 처리한다. 이 예외는 해당 브라우저 프로세스 전체에서 같은 키에 적용되며, 날짜 외의 검증 오류도 무시할 수 있다. 다른 키는 계속 검증한다. 인증서 갱신 후 로그인과 매물 관리 주소가 정상인 것을 확인하고 `PlaywrightSessionRunner`의 예외를 제거한다.

1. 로그인 → 관리 페이지를 **뒷 페이지부터** 순회(삭제 때문에 앞 페이지가 밀리지 않게)
2. 각 행의 차량번호가 이 유저 할당분(`NEEDS_REMOVAL` 제외)에 없으면 체크해서 일괄 삭제 — `NEEDS_REMOVAL` 내리기가 여기서 같이 처리된다
3. 결과를 `Car.syncedWith`로 반영: 사이트에 있으면 `UPLOADED`, 없으면 다시 올릴 대상(`PENDING`). `FAILED`는 그대로 두고(재시도 가드), `NEEDS_REMOVAL`은 `Car.release()`로 할당을 비운다
4. `PENDING`/`FAILED` 차량을 `upload.max-attempts`(기본 3) 전까지 한 대씩 등록한다. 올리기 전에 `UPLOADING`으로 찍어 assign이 목록을 흔들지 못하게 하고, 결과에 따라 `UPLOADED`/`FAILED`(+`uploadAttempts`)로 저장한다

등록 폼은 `CarClassifier`가 `_categories` 트리에서 찾은 세그먼트·제조사·모델·세부모델로 채운다. 못 찾은 만큼은 모델명 칸에 제목을 그대로 적는다. 가격은 `upload.margins`의 마진을 얹고, 설명은 `upload-comment.txt`, 사진은 소스에서 받아 base64로 폼에 꽂는다(사이트 상한 16장).

**등록은 계정 무료 한도 안에서만 한다.** 계정마다 무료 등록 한도가 있고(시트 `quota`와 같은 수), 한도가 남아 있으면 `/my/car_post/new`가 등록 폼을 바로 열어 준다. 한도를 다 쓰면 상품 선택 페이지(`/my/car_product/new`)로 튕기는데, 그대로 진행하면 건당 결제(지사별 15,000~30,000원)가 되므로 잡이 그 차량을 실패로 남기고 넘어간다 — 유료 등록 여부는 사람이 정할 일이다.

## 4) `collect-draft` 실행 예시

[차량 목록 수집 안정화 설계와 로컬 실험 결과](collect-draft-reliability.md)

### 후속 잡 제출 비활성화(로컬 검증용)

```bash
./gradlew :app:bootRun --args="--job=collect-draft --next=false --spring.profiles.active=local"
```

### 후속 잡 제출 활성화(기본값)

```bash
./gradlew :app:bootRun --args="--job=collect-draft --spring.profiles.active=dev"
```

`collect-draft` 성공 시 `AwsBatchJobSubmitter`가 `batch.jobs.<job>` 설정의 큐/정의로 실제 Batch 잡을 제출합니다. 로컬에서 실수로 제출하지 않도록 `--next=false`를 권장합니다.

## 4-1) 운영 스크립트

앱이 하지 않는 일회성 작업은 [`tools/bcar_admin.py`](../tools/bcar_admin.py)에 있다. `uv run`이 의존성을 알아서 받으므로 설치가 필요 없고, 쓰기 명령은 `--apply` 없이는 계획만 출력한다.

```bash
uv run tools/bcar_admin.py seed-dev --apply            # prod 수집 결과를 dev로 복사
uv run tools/bcar_admin.py fill-users --env dev --accounts-env <구 .env 경로>
uv run tools/bcar_admin.py copy-sheets --env prod --accounts-env <구 .env 경로>
uv run tools/bcar_admin.py control --env dev           # _control 조회
```

dev에서 상세를 새로 긁으면 몇 시간이 걸리고 IP가 막히므로, 검증 전에는 `seed-dev`로 채운다(할당·업로드 필드는 복사하지 않는다).

## 5) 실행 확인 포인트

- `Collecting draft ids.` 로그 출력
- `Job 'collect-draft' completed: drafts collected` 로그 출력
- `--next=true`일 때 `Submitting job 'collect-detail' ...` 로그 출력

## 6) 자주 발생하는 실패 원인

- Playwright 미설치: 브라우저 실행 단계에서 실패
- 프로파일/시크릿 누락:
  - `local`에서 `google.sa.json.base64`, `google.sheets.id` 누락
  - `dev/prod`에서 AWS Secrets Manager 값 누락
- `--next` 오타: `true`/`false` 외 값 사용

## AWS Batch 사용량 점검

`AWS_BATCH_JOB_ID`가 있는 실행에서는 Spring 시작 전부터 작업 반환까지 컨테이너의 cgroup 값을 읽는다. JVM과 같은 컨테이너에서 실행한 브라우저와 이미지 처리 프로세스도 포함한다. 5초마다 로컬 파일만 읽고 종료 시 기존 로그에 `BCAR_BATCH_USAGE` 한 줄을 쓴다. 사용자 인자와 차량 정보는 기록하지 않는다.

운영에서는 서울 리전의 `/aws/batch/bcar-prod` 로그 그룹에서 원하는 기간만 선택한다. CloudWatch Logs의 `FilterLogEvents`에 `"BCAR_BATCH_USAGE"`를 사용하면 각 실행을 확인할 수 있다. 결과가 비어도 다음 페이지 토큰이 있으면 계속 조회한다. 집계가 필요하면 Logs Insights에서 다음 쿼리를 사용한다. 조회 비용은 스캔한 용량에 비례한다.

```text
filter @message like /^BCAR_BATCH_USAGE /
| parse @message "BCAR_BATCH_USAGE job=* completed=* elapsedMs=* avgMilliCpu=* peakIntervalMilliCpu=* intervals=* overHalf=* peakMiB=* kernelPeak=*" as job, done, ms, cpu, burst, samples, busy, mib, kernel
| stats count(*) as runs, pct(ms,95) as p95Ms, pct(cpu,95) as p95AvgCpu, max(burst) as maxIntervalCpu, sum(busy) as busyIntervals, sum(samples) as intervals, pct(mib,95) as p95MiB, max(mib) as maxMiB by job, done, kernel
```

- CPU 1000은 1 vCPU다. 평균은 측정 구간 전체, 최고치는 완전한 표본 구간의 최대 평균이다. `overHalf`는 0.5 vCPU를 초과한 구간 수다. 시작 시의 짧은 부하와 지속적인 부하를 구분한다.
- 메모리는 파일 캐시를 포함할 수 있다. `kernelPeak=false`는 커널 최고치가 없어 관측한 최댓값만 기록한 경우다. `null`은 측정 실패다. 둘 다 메모리 축소의 근거에서 제외한다.
- `completed`는 앱의 정상 반환 여부다. 강제 종료 시 로그가 누락될 수 있어 AWS Batch의 종료 상태, 시도별 로그 스트림, 메모리 부족과 시간 초과를 함께 확인한다.
- 비용은 이미지 다운로드 시간과 Linux Fargate의 최소 60초 과금을 고려한다. 사양 변경 전후를 비교할 때 같은 처리량에서 실패율, 전체 체인 소요 시간, 청구액을 함께 비교한다.
