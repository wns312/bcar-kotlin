"""Stateless MCP Streamable HTTP, JSON responses only (API Gateway payload v2)."""
import base64
import hashlib
from concurrent.futures import ThreadPoolExecutor
import json
import os
import re

import operations
import option_trace

VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26")
UUID = r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
ID = {"type": "string", "pattern": UUID}
SCOPE = "bcar/ops"


def tool(name, description, properties=None, required=None):
    read = name not in WRITES
    return {
        "name": name, "description": description,
        "inputSchema": {"type": "object", "properties": properties or {}, "required": required or [],
                        "additionalProperties": False},
        "annotations": {"readOnlyHint": read, "destructiveHint": not read,
                        "idempotentHint": read, "openWorldHint": True},
        "securitySchemes": [{"type": "oauth2", "scopes": [SCOPE]}],
    }


WRITES = {"run_batch", "retry_failed_draft", "cancel_queued_draft"}
OPERATOR_READS = {"get_vehicle_option_trace", "get_resource_status", "preview_draft"}
BILLING_READS = {"get_cost_summary", "get_resource_status"}

TOOLS = [
    tool("get_vehicle_option_trace", "옵션 조회 권한 또는 운영자 전용. 공개 차량 ID 한 건의 옵션 수집 근거와 저장·표시 일치 여부를 조회합니다. 실제 장착 여부는 별도 확인합니다.",
         {"listing_id": {"type": "string", "pattern": option_trace.PUBLIC_ID}}, ["listing_id"]),
    tool("get_account_cost_summary", "별도 권한으로만 배포 계정 전체의 이번 달·지난달 AWS 비용을 조회합니다. 다른 프로젝트도 포함됩니다."),
    tool("get_cost_summary", "BCAR 프로젝트 태그 기준 이번 달과 지난달 UTC 일별·서비스별 AWS 비용. 청구 범위와 추정 여부, 누락 날짜를 확인하세요."),
    tool("get_resource_status", "BCAR DynamoDB 용량·최근 24시간 사용량과 운영 Lambda 배포 상태."),
    tool("preview_draft", "목록 수집 1회 실행 전 정기 일정·큐·중복 제출 제한 확인. 실행하지 않습니다."),
    tool("retry_failed_draft", "명시적 승인 후 가장 최근에 실패한 목록 수집만 새 단독 작업으로 실행. 상세·광고 연결 없음.",
         {"request_id": ID, "job_id": ID, "confirm": {"type": "string", "enum": ["retry-failed-draft"]}},
         ["request_id", "job_id", "confirm"]),
    tool("cancel_queued_draft", "명시적 승인 후 MCP로 제출한 대기 중 목록 수집만 취소. 제출 당시 request_id와 job_id 필요.",
         {"request_id": ID, "job_id": ID, "confirm": {"type": "string", "enum": ["cancel-queued-draft"]}},
         ["request_id", "job_id", "confirm"]),
    tool("get_batch_status", "최근 BCAR 배치 상태. 작업 ID 또는 종류 하나만 지정. 기본은 차량 목록.",
         {"job_id": ID, "kind": {"type": "string", "enum": list(operations.KINDS)}}),
    tool("get_batch_logs", "배치 실행별 오류 유형과 처리량 요약. 실패 시 민감한 값을 제외한 오류 발췌 포함.", {"job_id": ID}, ["job_id"]),
    tool("get_batch_error_logs", "실패한 BCAR 배치의 최근 오류 로그 발췌. 시각·오류 원문 일부·코드 위치를 제공하고 민감한 값은 생략.",
         {"job_id": ID}, ["job_id"]),
    tool("get_collection_stats", "최근 성공한 목록 수집과 그 이후 상세 수집 구간별 처리량·잔여·중단 사유."),
    tool("get_geo_status", "GEO 자동 갱신·승인 상태와 재고. 옵션 조회 그룹은 첫차 추천 매물 최대 6대의 대조 결과도 받습니다. 비용 조회 권한이 있으면 AWS 비용 및 운영 지표도 요약합니다."),
    tool("run_batch", "사용자가 명시적으로 승인한 경우에만 운영 차량 목록 1회 수집. 매물을 변경하며 상세·업로드는 실행하지 않음. 재시도 시 같은 UUID 사용.",
         {"request_id": ID, "confirm": {"type": "string", "enum": ["collect-draft"]}}, ["request_id", "confirm"]),
]


def valid(schema, args):
    if not isinstance(args, dict) or not set(schema["required"]) <= args.keys() <= schema["properties"].keys():
        return False
    for key, value in args.items():
        spec = schema["properties"][key]
        if not isinstance(value, str) or ("enum" in spec and value not in spec["enum"]):
            return False
        if "pattern" in spec and not re.fullmatch(spec["pattern"], value):
            return False
    return not ("job_id" in args and "kind" in args)


def response(status, body=None, **headers):
    return {"statusCode": status, "headers": {"content-type": "application/json", "cache-control": "no-store", **headers},
            "body": "" if body is None else json.dumps(body, ensure_ascii=False)}


AGENT_READS = {"get_batch_status", "get_batch_logs", "get_batch_error_logs", "get_collection_stats", "get_geo_status"}


AGENT_ROLES = {"POST /agent/mcp": "AGENT_ROLE_ID", "POST /staff-agent/mcp": "STAFF_AGENT_ROLE_ID"}


def overview(allowed, actor):
    # Older MCP clients cache the tool catalogue. Resolve both read permissions
    # from the same allowlist as tools/call. Never include financials for agents.
    access = {"version": "1.5.0", "billing": "get_cost_summary" in allowed,
              "resources": "get_resource_status" in allowed}
    if actor:
        access["principal_ref"] = hashlib.sha256(("bcar-ops-v1/" + actor).encode()).hexdigest()
    if not access["billing"]:
        return {**operations.call("get_geo_status", {}), "access": access}

    def read(name):
        if name not in allowed:
            return {"unavailable": True}
        try:
            return operations.call(name, {})
        except Exception as exc:
            print("overview unavailable", name, type(exc).__name__)
            return {"unavailable": True}

    def compact(name):
        summary = read(name)
        result = {k: v for k, v in summary.items() if k not in ("current_month", "previous_month")}
        for period in ("current_month", "previous_month"):
            if period in summary:
                result[period] = {k: v for k, v in summary[period].items() if k != "daily"}
        return result

    # Separate, explicitly authorized projections. Never substitute the account for missing tags.
    with ThreadPoolExecutor(max_workers=3) as pool:
        project = pool.submit(compact, "get_cost_summary")
        resources = pool.submit(read, "get_resource_status")
        account = pool.submit(compact, "get_account_cost_summary") if "get_account_cost_summary" in allowed else None
        data = read("get_geo_status")
    aws = {"cost": project.result(), "resources": resources.result()}
    if account:
        aws["account_cost"] = account.result()
    return {**data, "access": access, "aws": aws}


def option_overview(allowed, actor):
    # Only the dedicated group opts into extra reads on clients with a cached catalogue.
    def picks():
        try:
            return option_trace.first_car_picks(operations.client("dynamodb"), os.environ["CARS_TABLE"])
        except Exception as exc:
            print("first car picks unavailable", type(exc).__name__)
            return {"status": "unavailable"}

    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(picks)
        return {**overview(allowed, actor), "first_car_options": pending.result()}


def rpc(message, operator, agent=False, billing=False, actor=None, account_view=False, option_reader=False):
    if not isinstance(message, dict):
        message = {}
    rid, method, params = message.get("id"), message.get("method"), message.get("params", {})

    def send(**values):
        return response(200, {"jsonrpc": "2.0", "id": rid, **values})

    def error(code, reason):
        return send(error={"code": code, "message": reason})

    if message.get("jsonrpc") != "2.0" or not isinstance(method, str):
        return error(-32600, "Invalid request")
    if "id" not in message:
        return response(202) if method.startswith("notifications/") else error(-32600, "Missing request ID")
    if type(rid) not in (int, str) or not isinstance(params, dict):
        return error(-32600, "Invalid request")
    if method == "initialize":
        version = params.get("protocolVersion")
        return send(result={"protocolVersion": version if version in VERSIONS else VERSIONS[0],
                            "capabilities": {"tools": {"listChanged": False}},
                            "serverInfo": {"name": "bcar-ops", "version": "1.5.0"}})
    if method == "ping":
        return send(result={})
    if method in ("resources/list", "resources/templates/list", "prompts/list"):
        return send(result={("resourceTemplates" if "templates" in method else method.split("/")[0]): []})
    names = AGENT_READS.copy()
    if not agent and operator:
        names.update(WRITES | OPERATOR_READS)
    if not agent and option_reader:
        names.add("get_vehicle_option_trace")
    if not agent and billing:
        names.update(BILLING_READS)
        if account_view:
            names.add("get_account_cost_summary")
    allowed = [t for t in TOOLS if t["name"] in names]
    if method == "tools/list":
        return send(result={"tools": allowed})
    if method != "tools/call":
        return error(-32601, "Method not found")
    name, args = params.get("name"), params.get("arguments", {})
    spec = next((t for t in allowed if t["name"] == name), None)
    if not spec or not valid(spec["inputSchema"], args):
        return error(-32602, "Unknown tool or invalid parameters")
    if name in WRITES:
        print(json.dumps({"action": name, "subject": actor, "request": args["request_id"],
                          "target": args.get("job_id")}))
    try:
        if name == "get_geo_status" and not agent:
            data = option_overview(names, actor) if option_reader else overview(names, actor)
        else:
            data = operations.call(name, args)
        if name in WRITES:
            print(json.dumps({"action": name, "request": args["request_id"], "job": data.get("job_id")}))
        print("tool", name, "ok")
        return send(result={"content": [{"type": "text", "text": json.dumps(data)}],
                            "structuredContent": data, "isError": False})
    except operations.Rejected as exc:
        reason = str(exc)
    except Exception as exc:
        print("tool", name, "failed", type(exc).__name__)
        reason = "AWS operation unavailable. Check job status before retrying."
    return send(result={"content": [{"type": "text", "text": reason}], "isError": True})


def handler(event, context):
    resource = os.environ["RESOURCE"]
    if event["routeKey"] in ("GET /.well-known/oauth-protected-resource/mcp", "GET /.well-known/oauth-protected-resource"):
        return response(200, {"resource": resource, "authorization_servers": [os.environ["ISSUER"]],
                              "scopes_supported": [SCOPE], "bearer_methods_supported": ["header"]})
    if event["routeKey"] == "GET /mcp":
        # Stateless JSON transport doesn't open a server-initiated SSE stream.
        return response(405, allow="POST")
    # Only the API Gateway JWT authorizer populates these claims. Never decode a caller's headers as claims.
    claims = event.get("requestContext", {}).get("authorizer", {}).get("jwt", {}).get("claims", {})
    agent = event["routeKey"] in AGENT_ROLES
    if agent:
        # IAM session principal IDs start with the immutable execution role ID.
        iam = event.get("requestContext", {}).get("authorizer", {}).get("iam", {})
        role = os.environ.get(AGENT_ROLES[event["routeKey"]])
        if not role or not iam.get("userId", "").startswith(role + ":"):
            return response(403)
        claims = {}
    elif (event["routeKey"] != "POST /mcp" or claims.get("token_use") != "access"
            or claims.get("iss") != os.environ["ISSUER"] or claims.get("client_id") != os.environ["CLIENT_ID"]
            or claims.get("aud", resource) != resource or SCOPE not in claims.get("scope", "").split()):
        return response(403)
    headers = {k.lower(): v for k, v in event.get("headers", {}).items()}
    if headers.get("origin") not in (None, "https://chatgpt.com"):
        return response(403)
    if headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
        return response(415)
    if headers.get("mcp-protocol-version", VERSIONS[0]) not in VERSIONS:
        return response(400)
    body = event.get("body") or ""
    if len(body) > 32768:
        return response(413)
    try:
        message = json.loads(base64.b64decode(body, validate=True) if event.get("isBase64Encoded") else body)
    except (ValueError, RecursionError):
        return response(400, {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}})
    groups = claims.get("cognito:groups", "")
    if isinstance(groups, str):
        groups = re.split(r"[,\s]+", groups.strip("[]"))
    if not isinstance(groups, list) or not all(isinstance(g, str) for g in groups):
        return response(403)
    authorized = set()
    method = message.get("method") if isinstance(message, dict) else None
    if not agent and method in ("tools/list", "tools/call"):
        params = message.get("params", {})
        live_reads = BILLING_READS | {"get_geo_status", "get_account_cost_summary", "get_vehicle_option_trace"}
        if method == "tools/list" or (isinstance(params, dict) and params.get("name") in live_reads):
            authorized = operations.read_groups(claims)
    return rpc(message, "operators" in groups, agent=agent, billing="billing" in authorized,
               actor=claims.get("sub"), option_reader="option-readers" in authorized,
               account_view="billing-account" in authorized)
