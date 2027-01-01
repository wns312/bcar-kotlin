# BCAR 운영 MCP

운영 AWS 계정에 직접 로그인하지 않고 배치와 GEO 갱신 상태를 조회한다. API Gateway가 Cognito 액세스 토큰을 검사한 뒤 Lambda에 전달한다. 장기 AWS 키를 MCP 클라이언트에 저장하지 않는다. AWS 앱 로그인 세션과는 독립적이다.

## 접속

운영 Terraform 출력 `ops_mcp`의 `url`, `client_id`, `issuer`를 사용한다. OAuth 인증 코드와 PKCE를 쓰는 공개 클라이언트다. 클라이언트 시크릿은 없다. 권한 범위는 `bcar/ops`다. 처음 로그인할 때 임시 비밀번호를 변경하고 인증 앱을 등록한다. 액세스 토큰은 15분, 갱신 토큰은 30일이다. 클라이언트가 토큰을 자동 갱신할 수 있고 만료되거나 철회되면 다시 로그인한다.

- ChatGPT 개발자 모드에서 원격 MCP 앱을 추가한다. URL과 OAuth 클라이언트 ID를 입력하고 앱이 표시한 리디렉션 URL을 확인한다. 자동 클라이언트 등록은 열어 두지 않는다.
- Codex CLI에서는 `codex mcp add bcar --url "$MCP_URL" --oauth-client-id "$MCP_CLIENT_ID"`로 추가한다. 최초 동의가 필요하면 `codex mcp login bcar --scopes bcar/ops`로 진행한다.
- 기본 콜백은 `https://chatgpt.com/connector_platform_oauth_redirect`와 `http://127.0.0.1/callback`이다. 클라이언트가 별도 ID를 붙이면 화면에 나온 정확한 `https://chatgpt.com/connector/oauth/<id>` 또는 `http://127.0.0.1/callback/<id>`를 운영 `ops_mcp_callbacks`에 추가하고 Terraform 계획을 확인한 뒤 반영한다. 토큰, 비밀번호, 인증 코드나 로그인 URL 전체를 커밋하지 않는다.

## 권한과 동작

서울 리전의 `bcar-prod-ops-mcp` 사용자 풀은 관리자 초대로만 가입할 수 있다. 기본 권한은 조회다. 수동 실행 담당자만 `operators` 그룹에 등록한다. 권한 회수 시 그룹에서 제외하고 세션을 철회한다. 이미 발급한 액세스 토큰은 최대 15분간 유효할 수 있다.

| 도구 | 범위 |
| --- | --- |
| `get_batch_status` | 작업 ID 또는 종류별 최근 실행. 기본은 차량 목록이다. |
| `get_batch_logs` | 작업 ID로 시도별 처리량과 오류 유형을 조회한다. 실패 시 `matched_markers`에 탐지한 고정 문구를 표시하고 `error_sample`에 읽은 범위에서 일치한 마지막 12개 행의 발췌를 담는다. 최근 최대 3개 로그 스트림을 각 4페이지까지 읽는다. `truncated`가 참이면 일부 결과다. |
| `get_batch_error_logs` | `FAILED` 작업의 ID 하나로 CloudWatch 오류 원문 일부를 조회한다. 로그 그룹과 스트림은 서버가 작업 정보에서 선택한다. |
| `get_collection_stats` | 최근 성공한 목록 수집 건수와 그 작업 생성 이후 상세 수집 구간별 마지막 성공 실행의 처리량, 잔여, 중단 사유. |
| `get_vehicle_option_trace` | operators 또는 option-readers. 공개 상세의 `listing_id` 한 건으로 수집 근거·저장 목록·공개 목록을 비교한다. |
| `get_geo_status` | 자동 갱신 및 승인 반영의 최신 상태와 최근 24시간 내 게시기 로그의 단계별 건수, 마지막으로 0대가 된 시각. 실시간 고객 화면 응답과 별도로 확인한다. |
| `run_batch` | 운영자 전용. `confirm=collect-draft`와 새 소문자 UUID `request_id`가 필요하다. 목록만 1회 수집하고 작업 ID를 돌려준다. |

배치 조회는 지정한 큐와 작업 정의만 허용한다. 사용자 ID가 포함된 작업명, 환경 변수, 연락처, URL과 자유 형식 메시지는 반환하지 않는다. 조회 중인 작업은 해당 ID로 다시 확인한다. `get_collection_stats`의 성공 회차가 방금 실행한 배치인지 작업 ID도 대조한다.

상세 수집은 배치 성공 상태에서도 원본 요청이 막히면 중단할 수 있다. `get_batch_logs`의 `metrics.blocked`와 `reason`, `source`를 먼저 확인한다. `get_collection_stats.details`는 목록 수집 시작 이후 생성된 작업을 최대 8페이지까지 조회한다. 최근 성공한 상세 수집 작업 35건에 대해 각각 최종 시도의 마지막 로그 60개를 확인한다. 재시도마다 남은 건수를 더하지 않고 구간별 최신 결과만 합산한다. `partial`이 참이면 집계에 빠진 작업 또는 구간이 있으므로 전체 잔여 대수로 해석하지 않는다. `draft_history`는 최근 성공한 목록 수집 최대 8건을 보여 준다. 수집한 차량 전부가 신규로 분류됐을 때 `all_new`가 참이다. 누락된 로그는 `complete=false`로 표시한다.

상세 진단 로그가 적용된 잡에서 `reason=gate_429`는 저장된 중지로 요청이 거절됐다는 뜻이고 `http_429`는 외부 응답이다. 구버전 로그의 `http_429`는 두 경우를 구분하지 못한다. `blocked_phase`는 new 또는 refresh다. `fallback_reason`은 보완 조회의 중지 사유로 담당 원천 장애와 별도로 표시한다. `outcome`과 `refreshBlocked`를 함께 확인한다. 상세 원천·단계별 null 사유와 문자셋 집계는 CloudWatch의 `Detail diagnostics`에서 조회한다.

`get_geo_status.inventory.latest`의 단계별 시각은 서로 다를 수 있다. `active_details`는 매물번호와 차량번호가 유효한 활성 상세 레코드 수다. `matched_photos`는 원본 사진과 일치한 차량 수, `valid_listings`는 사진 검토 전 차량 기본 정보 조건을 통과한 수다. `candidates`와 `published`는 각각 검토 후보와 공개본에 기록된 차량 수다. 각 단계에서 0이 계속된 첫 관측 시각과 직전 양수 건수가 있으면 함께 반환한다. 최근 1시간을 먼저 확인하고 나머지 23시간도 조회한다. 전체 조회 한도는 80페이지이며 15초가 지나면 다음 페이지를 요청하지 않는다. `truncated`는 조회 범위가 일부임을 의미한다. `unavailable` 또는 항목 누락은 0대와 구분한다. 원본 로그, 개별 차량 정보와 인증값은 반환하지 않는다.

`active_vehicles`는 활성 매물 수, `damaged_vehicle_numbers`는 차량번호에 유니코드 대체 문자(U+FFFD)가 들어간 활성 매물 수, `missing_details`는 상세 속성이 없는 활성 매물 수다. 세 지표는 동일한 스캔에서 집계하며 한 차량에 두 문제가 겹칠 수 있다. `all_new`와 차량번호 손상이 동시에 관측되면 원본 문자 인코딩과 차량번호를 대조한다. 번호의 숫자 부분만으로 이전 매물을 연결하지 않는다.

`thebestcar_pause_status`의 `count`는 원본 요청 중지 사유로 저장된 HTTP 상태 코드다. 0은 중지 설정이 없다는 뜻이다. 값이 403이면 과거 응답으로 인한 중지가 유지 중일 수 있다. 이 항목만으로 마지막 요청 시점이나 응답을 판단할 수 없다.

실패 원인을 확인할 때는 `get_batch_error_logs`에 실패 알림의 `job_id`를 전달한다. 최근 3개 스트림에서 각각 끝부터 최대 4페이지(페이지당 250개 이벤트)를 읽는다. `attempt_logs[].entries`는 최근 30개 일치 행을 시간순으로 보여 준다. 각 행의 `time`은 한국 시각이고 `fragments`는 원문에서 허용된 오류 문구, 처리 건수, 예외 이름, 소스 위치만 발생 순서대로 발췌한 배열이다. 중간의 계정명 등은 생략되므로 하나의 연속 문장으로 해석하지 않는다.

`omitted_streams`는 제외한 이전 스트림 수다. `truncated`가 참이면 페이지 또는 행 한도에 도달했고, `more_fragments`가 참이면 해당 행에서 처음 8개만 표시했다. 빈 배열은 해당 범위에서 일치하는 문구가 없다는 뜻이다. 여러 줄에 나타난 같은 오류를 별도 작업으로 세지 않는다. 예를 들어 `무료 등록 한도 소진`은 업로드 중단 시점과 최종 실패 로그에 모두 남을 수 있다.

목록 수집은 운영 매물을 갱신하고 비활성화할 수 있다. 명시적인 실행 요청이 있을 때만 호출한다. `--next=false`로 상세 수집과 외부 업로드는 제출하지 않는다. 이 단독 실행은 GEO 발행을 예약하지 않는다. 변경분은 다음 정기 차량 갱신이나 수동 발행 때 반영한다.

정기 실행 50분 전부터 15분 후까지와 파이프라인 실행 중에는 제출을 막는다. MCP 요청 간에는 DynamoDB 조건부 쓰기로 15분 동안 중복 제출을 차단한다. 같은 요청은 최소 24시간 동안 이전 작업 ID를 반환한다. 제출 응답이 끊기면 같은 ID로 조회하고 최근 배치 상태부터 확인한다. 다른 시스템이 직접 제출한 작업과의 동시성까지 잠그지는 않는다.

## 차량 옵션 대조 (1.5)

`option-readers`는 옵션 조회만 추가한다. GitHub Actions의 `BCAR read access`에서 main, scope=options로 본인의 `get_geo_status.access.principal_ref`와 대상 계정을 대조한 뒤 check, grant, revoke를 사용한다. 기존 운영자·비용 그룹을 변경하지 않는다. 그룹 소속을 실시간으로 확인하며 확인 실패 시 이 권한으로 조회할 수 없다.

이 그룹의 `get_geo_status.first_car_options.listings`는 현재 홈페이지 첫차 추천 최대 6건에 같은 대조를 실행한다. 전용 도구가 아직 표시되지 않는 클라이언트에서도 공개 ID별 결과를 확인할 수 있다. 추천 구성이 바뀌면 표본도 바뀐다. 공개 ID 누락·중복이나 한도 초과, 개별 조회 실패를 확인하고 실패한 건은 미확인으로 남긴다. 외부에서 URL이나 목록을 지정할 수 없다.

`get_vehicle_option_trace`에는 상세 주소의 `v`와 소문자 16진수 21자리만 입력한다. 고정된 차키캐치 도메인의 현재 공개 상세에서 등록번호와 제시신고번호를 읽고, 운영 차량 테이블에 한 번만 GetItem을 요청한다. 비활성·제시신고번호 불일치·페이지 이동·중복 필드·해석 불가 상황에서는 일치 판정을 내리지 않는다. 차량번호, 제시신고번호, 실제 옵션명과 HTML은 출력하거나 기록하지 않는다. 관리자·담당자용 에이전트 경로와 일반 조회 계정에는 제공하지 않는다.

- `status=review_required`는 제시 회차가 일치하고 사이트가 검수 대상으로 표시한 매물이다. 원본은 유지하며 공개 개수는 0, 순서 비교는 null로 응답한다.
- `same_ordered_options`는 공백과 중복을 정리한 저장 목록과 공개 목록의 순서까지 비교한다. 불일치 시 발행 시차와 판매자 입력을 먼저 대조한다. 동일하더라도 실차 장착을 보장하지 않는다.
- `detail_source`는 기존 상세·사진의 출처다. `option_source`는 수집기가 별도로 기록한 마지막 옵션 출처다. 기존 자료의 출처는 추정하지 않고 unknown으로 둔다. `checked_icons`와 `unchecked_icons`는 중복 제거 전 인식한 아이콘 수다. 모두 체크됐더라도 바로 장착 또는 오류로 판정하지 않는다.
- 저장 필드 `detail.optionEvidence`는 선택 사항이다. 새 수집기가 정상 처리한 매물부터 저장하며 일괄 변경은 필요 없다. 기존 배치와 교차 실행하면 과거 코드의 상세 전체 일치 조건에 걸릴 수 있다. 신규 버전 적용 시 기존 작업 종료를 확인하고, 복구 시 이전 MCP와 IAM 권한부터 되돌린다. 과거 수집기로 돌아갈 경우 새 근거가 남은 행의 갱신 충돌을 확인한다. 근거를 지우는 일괄 작업은 하지 않는다.
- 운영 반영 전 로컬 DynamoDB의 저장·갱신·오래된 회차 거절과 권한별 MCP 테스트를 수행하고 Terraform 계획에서 차량 테이블 GetItem 외 읽기 확대가 없는지 확인한다. 배포 후 클라이언트의 도구 목록을 새로 고치고 실제 공개 표본으로 동작을 확인한다.

## 비용·운영 도구 (1.3)

새 그룹에 사용자를 자동 등록하지 않는다. 기존 OAuth 범위는 그대로 두고 Cognito 그룹을 확인한다. 운영에서는 비용 관련 호출마다 Cognito에서 billing 소속을 재확인하며 조회 실패 시 비용 정보를 숨긴다. 권한 변경 후 클라이언트의 도구 목록을 갱신한다. AWS Core 세션이 만료돼도 전용 MCP 인증이 유효하면 사용할 수 있다. 두 IAM 도우미 경로에는 아래 기능을 노출하지 않는다.

| 도구 | 그룹 | 사용 범위 |
|---|---|---|
| `get_cost_summary` | billing | 인자 없음. 이번 달과 지난달 일별·서비스별 UnblendedCost(USD), UTC 기간 끝은 미포함. estimated, missing_dates, matched, cached, queried_at 구분 |
| `get_account_cost_summary` | billing 및 billing-account 두 그룹 모두 | 배포한 AWS 계정의 전체 비용. 다른 프로젝트 포함. 외부 계정 지정 불가 |
| `get_resource_status` | operators 또는 billing | 차량·자료 참조 두 테이블의 대략적 크기와 항목 수, 최근 완료된 UTC 24시간의 기본 테이블 소비 용량과 제한 이벤트 합계·관측 수, 비용 및 도우미 Lambda 상태. 누락은 null이며 인덱스·전체 비용은 별도 |
| `preview_draft` | operators | 시간대·쿨다운·실행 충돌 확인. 슬롯을 예약하지 않으며 제출 직전에 다시 검사한다 |
| `retry_failed_draft` | operators | 최신 실패한 목록 job_id, 새 request_id와 confirm=retry-failed-draft. 원하는 대상을 확인하고 명시적으로 승인한 경우에만 단독 목록 수집으로 새로 실행한다. 원본 명령·환경·연결 작업을 복사하지 않는다 |
| `cancel_queued_draft` | operators | MCP 제출 당시 request_id와 반환된 job_id 두 개 및 confirm=cancel-queued-draft. 24시간 안에 SUBMITTED/PENDING/RUNNABLE 작업만 취소 요청한다. 시작과 경합할 수 있어 취소 여부는 get_batch_status로 확인한다 |

기존 클라이언트의 `get_geo_status`도 billing 사용자에게는 동일한 두 AWS 조회 함수를 호출해 `aws.cost`와 `aws.resources`를 함께 제공한다. 일별 값은 전용 도구에만 포함한다. `reported_usd`는 자료가 있는 날짜의 부분합이며 누락일이 있으면 월 합계 `total_usd`는 null이다. 두 그룹이 모두 있는 사용자에게만 `aws.account_cost`를 추가한다. 각 조회가 실패하면 해당 항목만 unavailable로 표시한다.

권한 변경은 GitHub Actions의 `BCAR read access`에서 main과 prod 환경을 사용한다. 본인이 인증한 `get_geo_status`의 `access.principal_ref`를 대조하고 대상과 승인 범위를 확인한 후 check, grant 또는 revoke를 선택한다. 이 참조값은 계정 식별용이며 인증 수단으로 사용할 수 없다. project 범위로 확인된 단일 사용자의 billing 소속을 변경한다. 전체 비용을 별도로 조회할 사용자에게만 account 범위로 billing-account 소속을 추가한다. project 권한을 회수할 때는 두 권한을 모두 회수한다. 배치 제출 권한은 포함되지 않는다. 토큰이나 비밀번호를 입력하지 않는다.

비용 조회는 전용 Lambda가 us-east-1 Cost Explorer를 호출한다. AWS에서 Cost Explorer와 Project 비용 할당 태그를 활성화하고 BCAR 태그 적용 범위를 검토한다. 기본 비용 조회는 배포 계정과 Project 태그를 모두 거른다. 공통비·미태깅 사용량은 빠지며, 태그 결과가 없다고 무비용인 것은 아니다. `project_tag_status`가 Inactive 또는 not_listed이면 태그 적용 여부를 점검한다. unknown은 설정 확인이 불가능한 경우다. 태그 설정을 변경하지 않는다. 청구 데이터는 지연되며 조회 시각은 원천의 최종 정산 시각이 아니다. 당일 최초 요청에만 두 달을 함께 조회한다. 캐시 작성 중에는 잠시 대기 후 재조회한다. 미완료 페이지나 다른 통화가 반환되면 집계를 거부한다. API 요청은 페이지당 과금될 수 있다.

실행 도구는 주체·작업·요청 ID를 기록한다. 재실행과 취소 응답이 끊기면 중복 제출하지 말고 같은 ID와 상태 조회로 확인한다. 실패한 요청도 잠금이 남을 수 있다. 운영에서 시험 목적으로 호출하지 않는다. 실행 중 작업 강제 종료, 광고 배치 재시도, 임의 AWS 명령은 제공하지 않는다.

## 배포와 확인

`deploy/terraform/app`에서 기존 Terraform 경로로 관리한다. 운영에서만 `ops_mcp_enabled`를 켠다. 인증 없는 POST는 401이어야 하고 보호 리소스 메타데이터는 두 경로 모두 200이어야 한다. 기본 조회 전용은 5개, option-readers만 추가하면 6개, billing만 추가하면 7개, operators만 추가하면 11개, billing과 operators가 함께 있으면 12개를 확인한다. billing과 billing-account가 있으면 계정별 비용 도구가 1개 추가된다. 테스트를 목적으로 운영 배치를 실행하지 않는다.

```bash
python3 -m unittest discover -s tools -p test_ops_mcp.py
curl -fsS "${MCP_URL%/mcp}/.well-known/oauth-protected-resource/mcp"
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$MCP_URL"
```

## 로그인별 에이전트

‘운영 도우미’와 ‘담당자 도우미’에서 최근 배치, 작업별 로그, 수집 통계, GEO 게시 상태를 확인한다.
브라우저는 대화를 저장하지 않으며 직전 배치의 작업 ID만 후속 질문과 함께 보낸다.
‘대화 지우기’ 또는 새로고침으로 초기화한다. 각 도우미는 독립된 그래프, Lambda 패키지, 로그 그룹, 실행 역할과 호출 키를 사용한다.

| 화면 | 인증 | Pages API | Lambda | MCP 경로 |
|---|---|---|---|---|
| 운영 도우미 | 이메일 Access | `/api/admin/agent` | `bcar-prod-admin-agent` | `POST /agent/mcp` |
| 담당자 도우미 | 아이디 로그인 세션 | `/staff/api/agent` | `bcar-prod-staff-agent` | `POST /staff-agent/mcp` |

- `/api/admin/agent`는 기존 관리자 Access 검증을 거친다. `/staff/api/agent`는 D1에서 직원 계정과 세션을 검증한다. GET은 설정 여부만 확인한다.
  POST는 같은 출처의 JSON에서 `message`와 선택 사항인 `jobId`만 받아 전용 Lambda를 동기 호출한다.
- 각 실행 역할에는 자체 로그 기록과 지정된 MCP 경로 호출만 허용한다. API Gateway가 IAM 서명을 검사하고
  MCP가 역할 ID와 조회 도구 5개의 허용 목록을 확인한다. 이 경로에는 운영자 권한이 없다.
  기존 `POST /mcp`는 기존 Cognito 인증과 권한을 그대로 사용한다.
- 실패 시 비밀값, 질문, AWS 오류 본문을 브라우저 응답이나 서버 로그에 남기지 않는다.
  에이전트는 외부 모델을 호출하지 않는다. 브라우저가 보낸 작업 ID도 기존 MCP 큐·작업 정의 검증을 거친다.

### 활성화 순서

아래는 이메일용 배포 순서다. 아이디용은 같은 절차에서 빌드 명령에 `staff` 인자를 붙이고, `staff_agent_package`, `staff_agent` 출력, `STAFF_AGENT_FUNCTION`, `STAFF_AGENT_REGION`, `STAFF_AGENT_ACCESS_KEY_ID`, `STAFF_AGENT_SECRET_ACCESS_KEY`를 사용한다. 아이디용 설정이 없으면 담당자 도우미는 숨겨진다. 관리자용 키나 함수로 대체하지 않는다. 두 역할의 배포 버전은 각각 관리한다.

1. [bcar-agent](https://github.com/wns312/bcar-agent)에서 `scripts/package-lambda.sh`로 패키지를 만들고
   같은 리전의 버전 관리가 켜진 비공개 S3 버킷에 업로드한다.
2. `deploy/terraform/app/env/prod.tfvars`에 `admin_agent_package = { bucket = "...", key = "...", version_id = "..." }`를
   실제 객체 버전으로 지정한다. 기본값은 null이다. 기존 운영 Terraform 절차에서 계획을 확인하고 반영한다.
   에이전트 패키지 갱신 시 version_id도 갱신한다. 테스트 목적으로 운영 배치를 실행하지 않는다.
3. Terraform 출력 `admin_agent`의 `function_name`과 `region`을 운영 Pages의 `AGENT_FUNCTION`, `AGENT_REGION`에 설정한다.
   같은 출력의 `pages_user`에 전용 키를 발급하고 `AGENT_ACCESS_KEY_ID`, `AGENT_SECRET_ACCESS_KEY`를 운영 Pages 암호화 비밀값에만 넣는다.
   Terraform 상태, 저장소, 미리보기 환경에 키를 넣지 않는다. 교체 시 새 키로 확인한 뒤 이전 키를 폐기한다.
4. Pages Functions를 배포하고 운영 GEO 정적 자산을 갱신한다. 일반 관리자에게 ‘최근 배치 상태’ → ‘배치 로그’와
   ‘GEO 게시 현황’ 결과가 보이는지 확인한다. 기존 Cognito 클라이언트의 조회도 확인한다.
   미인증 요청과 직원 세션만 있는 요청은 관리자 API에 접근할 수 없어야 한다.
5. 비활성화 시 운영 Pages에서 설정을 제거하고 재배포한다. 설정이 빠지면 버튼을 숨기고 POST를 거부한다.
   인프라까지 제거할 경우 먼저 전용 키를 폐기한 후 패키지 변수를 null로 되돌리고 Terraform 계획을 검토한다.

### 에이전트별 Langfuse 추적

운영 도우미는 도쿄 리전의 `bcar-admin`, 담당자 도우미는 `bcar-staff` 프로젝트에 기록한다. 프로젝트별 API 키는 서울 SSM Parameter Store에 각각 `/bcar/prod/langfuse/admin`과 `/bcar/prod/langfuse/staff` 이름으로 저장한다. 기본 AWS 관리형 SSM 키를 사용하는 SecureString에 `{"publicKey":"pk-lf-…","secretKey":"sk-lf-…"}` 구조로 등록한다. 각 실행 역할은 자기 파라미터 하나만 읽는다. Terraform과 Pages에는 Langfuse 키를 넣지 않는다.

- 요청당 실행, 분류, 실제 호출 도구 하나를 기록한다. 도구 조회 한 건은 trace 1개와 observation 3개로 4단위이며 도구 호출이 없는 응답은 3단위다. 평가나 Topics 분석 사용량은 별도다.
- 질문, 답변, 계정 식별자, 차량번호, 작업 ID, 도구 인수와 반환 데이터는 제외한다. 프로젝트 이름이 다르거나 키가 없을 때는 전송을 건너뛴다. 전송 실패 시에도 도우미의 조회 결과는 유지한다.
- 검증할 때 두 도우미에서 각각 ‘최근 배치 상태’를 조회하고 해당 프로젝트에만 `agent.request`, `classify`, `get_batch_status`가 하나의 trace ID로 수신됐는지 확인한다. 키가 변경되면 캐시 갱신까지 최대 5분이 걸린다.
- GitHub Actions의 `Verify BCAR agent tracing`을 main에서 수동 실행하면 각 역할의 SecureString 등록 여부, 상태 조회 성공, 수집 API의 전송 승인 여부를 확인한다. 키와 응답 내용은 출력하지 않는다. 둘 중 하나라도 미확인 상태이면 검증은 실패한다.
