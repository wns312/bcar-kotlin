import { capture } from "./capture.js";
import { partner } from "./bridge.js";
import { blocked, valid, patterns, proposal, commit } from "./review-model.js";
import { demoScope, examples, simulate } from "./demo.js";

const byId = id => document.getElementById(id);
const make = (tag, text="", style="") => {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = style;
  return node;
};
const demo = location.hash === "#demo";
const request = demo ? simulate : partner;
const start = Date.now();
const price = n => Number(n).toLocaleString("ko-KR") + "만 원";
const messages = {
  login_required: "상사 전용 탭에서 승인된 소속으로 로그인하고 이 창으로 돌아와 주세요.",
  membership_required: "대표의 입점 승인과 소속 활성화가 필요합니다.",
  membership_changed: "로그인한 소속이 변경됐습니다. 연결을 다시 확인하세요.",
  not_enabled: "차키캐치의 카모두 연동 기능이 아직 열리지 않았습니다.",
  inventory_validity_unset: "운영자가 재고 확인 유효기간을 설정한 후 등록할 수 있습니다.",
  unverified_agency: "보유 상사 코드를 확인하세요.",
  inventory_conflict: "재고 변경 또는 중복으로 제외",
  invalid_inventory_command: "매물 정보 확인 필요",
  inventory_denied: "재고 권한을 확인하세요.",
  unavailable: "응답을 확인하지 못했습니다.",
  expired: "화면을 읽은 지 15분이 지났습니다. 카모두에서 최신 매물을 다시 확인하세요.",
};
const description = key => messages[key] || "처리하지 못했습니다. 소속과 재고를 다시 확인하세요.";
const names = { register:"신규 등록", renew:"재고 갱신", price:"가격 변경" };
let scope = null, rows = [], plans = [], stage = 0, busy = false;
const eligible = () => scope?.linked && scope?.configured;
const selected = () => rows.filter(r => r.selected);
const ready = () => plans.filter(p => p.command && !p.result);
const expired = () => !demo && Date.now() - start >= 900000;

function header(labels) {
  const tr = make("tr");
  tr.append(...labels.map(text => make("th", text)));
  byId("columns").replaceChildren(tr);
  byId("rows").replaceChildren();
}

function field(row, k, title) {
  if (row.initial[k]) return make("td", k === "price" ? price(row[k]) : row[k]);
  const cell = make("td");
  const input = make("input");
  input.type = "text";
  input.autocomplete = "off";
  input.placeholder = title;
  input.spellcheck = false;
  input.maxLength = k === "presentation" ? 48 : k === "price" ? 8 : 96;
  input.setAttribute("aria-label", row.plate + " " + title);
  if (k === "price") input.inputMode = "numeric";
  input.value = row[k] || "";
  input.oninput = () => {
    row[k] = input.value.trim();
    byId("consent").checked = false;
    input.setAttribute("aria-invalid", String(!patterns[k].test(row[k])));
    update();
  };
  cell.append(input);
  return cell;
}

function specs(v) {
  return make("small",[v.modelName, v.modelYear && v.modelYear+"년식",
    v.mileageKm!=null && v.mileageKm.toLocaleString("ko-KR")+" km", v.fuel].filter(Boolean).join(" · "));
}

function renderRows() {
  header(["선택", "차량번호", "보유 상사 코드", "매물번호", "제시번호", "판매가 (만원)", "확인 상태"]);
  for (const row of rows) {
    const tr = make("tr");
    const select = make("td");
    row.box = make("input");
    row.box.type = "checkbox";
    row.box.checked = !!row.selected;
    row.box.setAttribute("aria-label", row.plate + " 선택");
    row.box.onchange = () => {
      row.selected = row.box.checked;
      byId("consent").checked = false;
      update();
    };
    select.append(row.box);
    const plate = make("td");
    plate.append(make("strong", row.plate));
    if (row.vehicle) plate.append(specs(row.vehicle));
    if (row.shop) plate.append(make("small", row.shop));
    tr.append(select, plate);
    if (row.reason) {
      const blanks = make("td", "—", "muted");
      blanks.colSpan = 4;
      tr.append(blanks);
    } else {
      tr.append(field(row,"agency","상사 코드"),field(row,"externalId","매물번호"),
        field(row,"presentation","제시번호"),field(row,"price","만원 단위"));
    }
    const state = make("td");
    row.status = make("span");
    state.append(row.status);
    tr.append(state);
    byId("rows").append(tr);
  }
}

function renderPlans() {
  header(["차량번호", "매물번호", "제시번호", "판매가", "작업", stage === 1 ? "검토" : "처리 결과"]);
  for (const plan of plans) {
    const { data, command, previousPrice, error, result } = plan;
    const tr = make("tr");
    const amount = (command?.action === "price" ? price(previousPrice) + " → " : "") + price(data.priceManwon);
    const status = make("td");
    const label = error ? description(error) : !result ? "확인 필요" : demo ? "연습 완료" :
      result.replayed ? "이미 접수됨" : "접수 완료";
    status.append(make("span", label, error ? "badge block" : "badge"));
    const plate = make("td",data.plate);
    if (command?.vehicle) plate.append(specs(command.vehicle));
    tr.append(plate,make("td",data.externalId),make("td",data.presentation),make("td",amount),
      make("td",command ? names[command.action] : "제외"),status);
    byId("rows").append(tr);
  }
}

function update() {
  const next = byId("next");
  const consent = byId("consent").checked;
  const tip = byId("feedback");
  next.disabled = true;
  if (busy) return;
  tip.textContent = "";
  if (!stage) {
    for (const row of rows) {
      const reason = blocked(row,rows,scope);
      if (reason) row.selected = row.box.checked = false;
      row.box.disabled = !!reason;
      row.status.textContent = reason || (valid(row) ? "선택 가능" : "입력 필요");
      row.status.className = "badge" + (reason ? " block" : !valid(row) ? " muted" : "");
    }
    const picks = selected();
    byId("count").textContent = picks.length + "대 선택 / 최대 20대";
    next.textContent = "변경 확인";
    if (!eligible()) tip.textContent = "상사 연결을 먼저 확인하세요.";
    else if (!picks.length) tip.textContent = "등록하거나 갱신할 자사 매물을 선택하세요.";
    else if (picks.length > 20) tip.textContent = "한 번에 최대 20대까지 선택할 수 있습니다.";
    else if (!picks.every(valid)) tip.textContent = "선택한 매물의 빈칸과 입력 형식을 확인하세요.";
    else if (!consent) tip.textContent = "자사 보유와 광고 권한을 확인해 주세요.";
    else next.disabled = false;
  } else {
    const n = ready().length;
    const ok = plans.filter(p => p.result).length;
    byId("count").textContent = stage === 1 ? n + "대 반영 가능" : ok + "대 완료 / " + plans.length + "대 선택";
    next.textContent = stage === 1 ? n + (demo ? "대 연습하기" : "대 반영하기") :
      n ? "응답 미확인 " + n + "대 재시도" : "검토 마치기";
    next.disabled = stage === 1 && (!n || !consent);
    if (stage === 1 && !n) tip.textContent = "반영할 수 있는 매물이 없습니다. 선택을 수정하세요.";
    else if (stage === 2 && n) tip.textContent = "응답 미확인 건만 같은 요청 번호로 다시 보냅니다.";
    else if (stage === 2 && plans.some(p => p.error)) tip.textContent = "제외된 매물은 원본과 차키캐치 재고를 확인하세요.";
  }
  if (expired() && !(stage === 2 && !ready().length)) {
    tip.textContent = messages.expired;
    next.disabled = true;
  }
}

function render() {
  byId("consent").checked = false;
  [...byId("steps").children].forEach((step,i) => {
    if (i === stage) step.setAttribute("aria-current","step");
    else step.removeAttribute("aria-current");
  });
  byId("back").hidden = stage !== 1;
  byId("connectActions").hidden = demo || stage !== 0;
  byId("consentLabel").hidden = stage === 2;
  byId("sectionTitle").textContent = ["화면에서 읽은 매물 " + rows.length + "대", "변경할 재고", "처리 결과"][stage];
  byId("subtitle").textContent = [
    "선택한 정보만 차키캐치에 보내 현재 재고와 비교합니다. 이 단계에서는 저장되지 않습니다.",
    "차량 정보는 신규 등록에만 반영합니다. 가격 변경은 유효기간을 연장하지 않습니다.",
    demo ? "연습을 마쳤습니다. 실제 재고에는 반영하지 않았습니다." : "상사 재고 관리에서 차량 정보와 사진을 보완할 수 있습니다. 공개 전 운영자 검수가 필요합니다.",
  ][stage];
  byId("agreement").textContent = stage === 0 ?
    "선택한 차량은 모두 현재 판매 중인 자사 보유 직접매도 차량이며, 정보 이용과 광고 권한이 있습니다." :
    "변경 내용을 확인했습니다. 기존 공개 매물도 다시 검수할 때까지 공개가 중지됩니다.";
  byId("hint").textContent = [
    "빈칸은 원본에서 확인한 값만 입력하세요. 보유 상사 코드와 매물번호를 모르면 해당 차량은 제외하세요." +
      (rows.length === 100 ? " 화면에서 처음 인식한 100대만 표시됩니다." : ""),
    "제외된 항목은 반영되지 않습니다. 기존 판매가와 변경 후 금액을 확인하세요.",
    "이 탭을 닫으면 검토한 목록이 사라집니다.",
  ][stage];
  if (!stage) renderRows(); else renderPlans();
  update();
}

function showScope() {
  byId("shop").textContent = scope ? scope.shopName + (demo ? " · 연습용" : scope.role === "dealer" ? " · 딜러" : " · 대표") : "상사 계정 연결";
  if (scope) byId("notice").textContent = !scope.linked ? "운영자의 카모두 상사 연결 승인이 필요합니다." :
    !scope.configured ? messages.inventory_validity_unset :
    demo ? "가상 차량으로 등록, 갱신, 가격 변경을 연습해 보세요." : "카모두 연결 확인 완료 · 상사 로그인 탭을 열어 두세요.";
}

byId("connect").onclick = async () => {
  if (busy || stage || demo) return;
  busy = true;
  byId("connect").disabled = byId("next").disabled = true;
  byId("notice").textContent = "로그인한 소속을 확인하고 있습니다.";
  const response = await partner();
  scope = response.membershipId && response.shopName ? response : null;
  if (!scope) byId("notice").textContent = description(response.error);
  showScope();
  byId("connect").disabled = busy = false;
  render();
};

byId("consent").onchange = update;
byId("back").onclick = () => {
  if (busy) return;
  stage = 0;
  plans = [];
  render();
};

byId("next").onclick = async () => {
  if (busy) return;
  update();
  if (byId("next").disabled) return;
  if (stage === 2 && !ready().length) return window.close();
  busy = true;
  for (const element of document.querySelectorAll("input,button")) element.disabled = true;
  if (!stage) plans = selected().map(row => ({ data: proposal(row,scope.membershipId), vehicle:row.vehicle }));
  const jobs = stage ? ready() : plans;
  for (const [i,plan] of jobs.entries()) {
    byId("feedback").textContent = (stage ? "처리 중 " : "비교 중 ") + (i+1) + " / " + jobs.length;
    const result = expired() ? {error:"expired"} : await request(stage ? plan.command : plan.data);
    if (!stage) {
      plan.command = result.error ? null : commit(plan.data,result,plan.vehicle);
      plan.previousPrice = result.previousPrice;
      plan.error = plan.command ? null : result.error || "unavailable";
    } else if (result.listingId && !result.error) {
      plan.result = result;
      plan.error = null;
    } else {
      plan.error = result.error || "unavailable";
      if (!["unavailable","temporarily_unavailable","inventory_unavailable"].includes(plan.error)) plan.command = null;
    }
  }
  busy = false;
  for (const element of document.querySelectorAll("input,button")) element.disabled = false;
  stage = stage ? 2 : 1;
  render();
  window.scrollTo(0,0);
};

async function startReview() {
  byId("demo").hidden = !demo;
  byId("try").hidden = demo;
  let data = [];
  if (demo) {
    scope = demoScope;
    data = examples;
    showScope();
  } else if (/^#\d+$/.test(location.hash)) {
    try {
      const [frame] = await chrome.scripting.executeScript({
        target: {tabId:Number(location.hash.slice(1))}, func:capture,
      });
      data = frame.result || [];
    } catch { /* No activeTab grant, or the source has navigated away. */ }
    if (!data.length) {
      byId("guideTitle").textContent = "읽을 수 있는 차량번호가 없습니다";
      byId("guideText").textContent = "로그인한 카모두 탭에서 차량번호가 표시된 목록이나 상세 화면을 열고 다시 실행하세요. 인식하지 못한 화면은 전송되지 않습니다.";
    }
  }
  if (!data.length) {
    byId("guide").hidden = false;
    return;
  }
  rows = data.map(initial => ({...initial,initial}));
  byId("workspace").hidden = false;
  render();
}
startReview();
