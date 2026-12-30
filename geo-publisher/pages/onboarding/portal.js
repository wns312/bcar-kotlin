"use strict";
(() => {
  const el = id => document.getElementById(id);
  const admin = location.pathname.startsWith("/admin/");
  const directory = "/api/admin/dealerships";
  const account = "/partner/account";
  const team = "/api/partner/team";
  const states = { pending: "심사 대기", active: "승인", suspended: "정지", rejected: "반려",
    invited: "초대 중", cancelled: "초대 취소", ended: "소속 종료" };
  const errors = {
    reauth_required: "권한이 바뀌었거나 인증 후 15분이 지났습니다. 다시 인증해 주세요.",
    access_required: "이메일로 다시 인증해 주세요.", login_required: "상사에 다시 로그인해 주세요.",
    invalid_application: "입력 형식과 필수 항목을 확인해 주세요.",
    suwon_excluded: "이번 입점 신청은 수원 외 지역에 한해 받습니다.",
    application_changed: "처리할 수 없는 요청입니다. 상태를 새로 확인하고 초대 이후 다시 인증해 주세요.",
    application_conflict: "이미 접수된 등록 정보나 기존 소속이 있는지 확인해 주세요.",
    invalid_delegation: "이미 위임했거나 소속이 변경됐습니다. 새로고침해 주세요.",
    membership_required: "활성 소속을 확인할 수 없습니다. 승인 상태를 확인해 주세요.",
    inventory_conflict: "재고가 바뀌었거나 등록 정보가 중복됩니다. 새로고침 후 매물과 증빙을 다시 확인해 주세요.",
    invalid_vehicle: "차명과 연식, 주행거리, 연료를 확인해 주세요. 연락처나 차대번호는 입력할 수 없습니다.",
    conflicting_photo: "사진 교체와 삭제 중 하나만 선택해 주세요.",
    invalid_review_photo: "사진을 처리할 수 없습니다. 12MB 이하의 JPG, PNG, WebP 사진을 선택해 주세요.",
    inventory_not_found: "매물 또는 담당 권한이 변경됐습니다. 목록을 새로고침해 주세요.",
    invalid_inventory_command: "매물번호, 가격과 증빙 번호의 형식을 확인해 주세요.",
    inventory_snapshot_required: "최신 수원 재고를 확인할 수 없어 공개 승인을 보류했습니다.",
    inventory_denied: "지금은 이 재고를 처리할 권한이 없습니다. 소속과 담당자를 다시 확인해 주세요.",
    inventory_validity_unset: "재고 유효기간을 설정한 후 등록하거나 갱신할 수 있습니다.",
    unverified_agency: "운영자가 연결한 카모두 보유 상사 코드를 확인해 주세요.",
    membership_changed: "다른 탭에서 로그인한 상사가 바뀌었습니다. 입점과 소속에서 다시 확인해 주세요.",
    already_registered: "기존 매물입니다. 재고 목록에서 갱신하거나 가격을 변경해 주세요.",
    owner_required: "상사 대표만 처리할 수 있습니다.",
  };
  const node = (tag, text, cls) => {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    if (cls) element.className = cls;
    return element;
  };
  const action = (text, fn, cls = "") => {
    const button = node("button", text, cls);
    button.type = "button";
    button.onclick = () => run(fn);
    return button;
  };
  const date = ms => new Date(ms).toLocaleString("ko-KR", {timeZone:"Asia/Seoul",dateStyle:"medium",timeStyle:"short"});
  const target = row => ({ id: row.id, version: row.version });
  const role = row => row.role === "owner" ? "대표" : "딜러";
  let filter = "pending", cursor, busy = false, confirmTask;
  const dialog = el("confirm");
  dialog.oncancel = event => { if (busy) event.preventDefault(); };

  function notice(text, bad = false, auth = false) {
    const out = dialog.open ? el("problem") : el("notice");
    out.hidden = !text;
    out.classList.toggle("bad", bad);
    out.textContent = text;
    if (auth) {
      const link = node("a", "다시 인증");
      link.href = "/cdn-cgi/access/logout";
      out.append(link);
    }
  }
  async function run(task) {
    if (busy) return;
    busy = true;
    notice("");
    const controls = [...document.querySelectorAll("button:enabled")];
    controls.forEach(b => b.disabled = true);
    try { await task(); }
    catch (err) {
      notice(errors[err.code] || "처리에 실패했습니다. 연결과 권한을 확인한 뒤 다시 시도해 주세요.", true, err.auth || (!admin && err.code === "application_changed"));
    } finally {
      busy = false;
      controls.forEach(b => b.disabled = false);
    }
  }
  async function request(path, body, method = body ? "POST" : "GET", membership = null) {
    const response = await fetch(path, {
      method, cache: "no-store", credentials: "same-origin", redirect: "manual",
      headers: { "Content-Type": "application/json", "X-Chakey-Request": "partner",
        ...(membership ? {"X-Chakey-Membership":membership} : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      const auth = response.status === 401 || response.type === "opaqueredirect";
      throw { code: data?.error || (auth ? "access_required" : "failed"), auth };
    }
    return data;
  }
  function confirmAction(title, info, fields, perform) {
    el("confirmTitle").textContent = title;
    el("confirmInfo").textContent = info;
    el("problem").textContent = "";
    el("submit").textContent = title;
    el("fields").replaceChildren();
    for (const [key, title, options = {}] of fields) {
      const label = node("label", title);
      const input = node(options.choices ? "select" : "input");
      if (options.choices) {
        for (const [value,text] of options.choices) input.add(new Option(text,value));
      }
      input.name = key;
      input.required = options.required !== false;
      input.autocomplete = "off";
      if (!options.choices) input.maxLength = key === "reason" ? 200 : key === "applicant" ? 40 : 96;
      if (key.endsWith("Ref")) {
        input.pattern = "[A-Za-z0-9][A-Za-z0-9_.:\\-]*";
        input.placeholder = "증빙 보관 번호";
      }
      if (options.attrs) Object.assign(input, options.attrs);
      if (input.type === "checkbox") {
        label.className = "check";
        label.prepend(input);
      } else label.append(input);
      el("fields").append(label);
    }
    confirmTask = perform;
    dialog.showModal();
  }
  el("cancel").onclick = () => dialog.close();
  el("decision").onsubmit = event => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    run(async () => {
      await confirmTask(values);
      dialog.close();
      await reload();
      notice("변경 사항을 저장했습니다.");
    });
  };
  function badges(row) {
    const group = node("div", "", "chips");
    group.append(node("span", states[row.state], "tag " + row.state));
    if (row.role) group.append(node("span", role(row), "tag"));
    if (row.grantId) group.append(node("span","상사관리자","tag active"));
    return group;
  }
  function card(name, row, cls = "entry") {
    const item = node("article", "", cls);
    const head = node("div", "", "row");
    head.append(node("h3",name), badges(row));
    item.append(head);
    return item;
  }
  function reviewCard(row) {
    const item = card(row.shopName,row,"panel");
    const details = node("dl");
    const fields = [["신청자",row.applicant || "수락 대기"],["인증 이메일",row.email],
      ["사업자등록번호",row.businessNo],["등록 관청 · 지역",row.authority + " · " + row.region],
      ["매매업 등록번호",row.registration],["대표자",row.owner],["처리 시각",date(row.changedAt)]];
    if (row.identityRef) fields.push(["자격 확인",row.identityRef]);
    if (row.businessRef) fields.push(["사업자 확인",row.businessRef],["매매업 확인",row.registrationRef]);
    for (const [label, value] of fields) {
      const cell = node("div");
      cell.append(node("dt",label),node("dd",value));
      details.append(cell);
    }
    item.append(details);
    const actions = node("div","","actions");
    const decide = (label, cmd, cls = "") => action(label, () => {
      const fields = [];
      let info = row.shopName + " · " + row.applicant + " (" + role(row) + ")";
      if (cmd === "approve") {
        if (row.role === "owner") fields.push(["businessRef","사업자등록 확인"],["registrationRef","매매업 등록 확인"]);
        fields.push(["identityRef", role(row) + " 자격 확인"]);
        info += " · 증빙 서류를 대조한 후 보관 번호만 입력해 주세요. 승인해도 차량은 공개되지 않습니다.";
      }
      if (cmd === "suspend") info += row.role === "owner"
        ? " · 상사의 모든 세션과 위임이 종료됩니다." : " · 이 딜러의 세션과 위임이 종료됩니다.";
      fields.push(["reason","처리 사유"]);
      confirmAction(label,info,fields,values => request(directory,{action:cmd,...target(row),...values}));
    },cls);
    if (row.state === "pending") actions.append(decide("승인하기","approve"),decide("반려하기","reject","quiet"));
    if (row.state === "active") actions.append(decide(row.role === "owner" ? "상사 정지" : "딜러 정지","suspend","danger"));
    if (row.state === "suspended") actions.append(decide("복구하기","restore"));
    if (row.role === "dealer" && row.shopState !== "active") item.append(node("p","상사가 정지되어 접근할 수 없습니다."));
    const history = node("details");
    const summary = node("summary","처리 이력");
    const list = node("div");
    history.append(summary,list);
    history.ontoggle = () => {
      if (history.open && !list.childElementCount) run(async () => {
        const data = await request(directory + "?history=" + row.id);
        for (const evt of data.history) {
          const actor = {applicant:"신청자",owner:"대표",reviewer:"운영자"}[evt.actorKind];
          list.append(node("p",[date(evt.changedAt),actor,states[evt.state],evt.reason].join(" · ")));
        }
      });
    };
    item.append(actions,history);
    return item;
  }
  async function loadQueue(append = false) {
    const queue = el("queue");
    if (!append) queue.replaceChildren();
    el("more").hidden = true;
    for (const button of el("states").children) button.setAttribute("aria-pressed",String(button.dataset.state === filter));
    const data = await request(directory + "?state=" + filter + (append ? "&before=" + cursor : ""));
    queue.append(...data.applications.map(reviewCard));
    if (!queue.childElementCount) queue.append(node("p","해당 상태의 신청이 없습니다.","panel"));
    cursor = data.next;
    el("more").hidden = !cursor;
  }
  function myCard(row, session) {
    const item = card(row.shopName,row);
    const current = session?.membershipId === row.id;
    const actions = node("div","","actions");
    if (row.state === "invited") {
      actions.append(action("초대 수락",() => confirmAction("초대 수락",row.shopName + " 소속으로 딜러 심사를 신청합니다.",
        [["applicant","딜러 이름"]],values => request(account,{action:"accept",...target(row),...values}))));
    } else if (current) {
      item.append(node("p",row.role === "owner" ? "현재 이 상사의 대표로 로그인했습니다."
        : session.canManage ? "상사관리자로 로그인했습니다." : "담당 딜러로 로그인했습니다."));
    } else if (row.available) {
      actions.append(action("상사 로그인", async () => {
        await request(account,{action:"login",id:row.id});
        await loadPartner();
      }));
    } else if (row.state === "active") {
      item.append(node("p","현재 상사 또는 소속이 정지되어 있습니다."));
    }
    item.append(node("p","지역 " + row.region + " · " + date(row.changedAt)),actions);
    return item;
  }
  function dealerCard(row) {
    const item = card(row.applicant || row.email, row);
    if (row.applicant) item.append(node("p",row.email));
    const actions = node("div","","actions");
    if (row.state === "active") {
      const label = row.grantId ? "관리자 권한 회수" : "상사관리자 위임";
      const url = "/api/partner/dealers/" + row.id + "/manager-grants";
      actions.append(action(label,() => confirmAction(label,row.email + " · " + (row.grantId
        ? "본인이 담당하는 재고와 상담만 볼 수 있게 됩니다." : "이 상사의 모든 재고와 상담을 볼 수 있게 됩니다."),
        [],() => row.grantId ? request(url + "/" + row.grantId,undefined,"DELETE") : request(url,{})),"quiet"));
    }
    const cancel = ["invited","pending"].includes(row.state);
    const label = cancel ? "초대 취소" : "소속 종료";
    actions.append(action(label,() => confirmAction(label,row.email + " · 처리 후에는 다시 초대해야 합니다.",
      [["reason","처리 사유"]], values => request(team,{ action:cancel ? "cancel" : "end", ...target(row), ...values })),"danger"));
    item.append(actions);
    return item;
  }
  async function loadPartner() {
    stockSession = null;
    el("sections").hidden = true;
    el("team").hidden = true;
    el("members").replaceChildren();
    el("applications").replaceChildren();
    const data = await request(account);
    el("intro").textContent = data.email + " 계정으로 인증했습니다.";
    const session = await request("/api/partner/me").catch(err => {
      if (err.code === "login_required") return null;
      throw err;
    });
    const current = data.applications.find(row => row.id === session?.membershipId);
    el("sections").hidden = !desk || !current;
    if (current) stockSession = { ...session, shopName: current.shopName };
    el("applications").append(...data.applications.map(row => myCard(row,session)));
    if (!data.applications.length) el("applications").append(node("p","등록된 소속이나 초대가 없습니다.","empty"));
    if (current?.role === "owner") {
      const roster = await request(team);
      el("teamTitle").textContent = current.shopName + " · 소속 딜러";
      el("members").append(...roster.dealers.map(dealerCard));
      el("team").hidden = false;
    }
  }
  let stockSession = null;
  // An incomplete asset release must not take down existing onboarding.
  const desk = window.createStockDesk?.({ admin, el, node, action, date, run, confirmAction,
    send: (path,body) => request(path,body,undefined,stockSession?.membershipId),
    session: () => stockSession });
  const reload = () => desk && !el("stock").hidden ? desk.load() : admin ? loadQueue() : loadPartner();
  function section(inventory) {
    if (!desk || (inventory && !admin && !stockSession)) return;
    el("stock").hidden = !inventory;
    el(admin ? "admin" : "partner").hidden = inventory;
    el("directoryTab").setAttribute("aria-pressed",String(!inventory));
    el("stockTab").setAttribute("aria-pressed",String(inventory));
    el("title").textContent = inventory ? (admin ? "매물 검수" : "재고 관리") : admin ? "상사 관리" : "입점과 소속 관리";
    el("intro").textContent = inventory ? (admin ? "자사 보유와 광고 권한을 대조한 뒤 승인하세요. 승인은 소비자 광고 게시와 별개입니다."
      : stockSession.shopName + " · " + (stockSession.role === "owner" ? "대표" : stockSession.canManage ? "상사관리자" : "담당 딜러"))
      : admin ? "상사 입점과 딜러 소속을 심사하고 승인 이력을 확인합니다." : "";
    desk.reset();
    return reload();
  }
  el("stockTab").onclick = () => run(() => section(true));
  el("directoryTab").onclick = () => run(() => section(false));
  el("reload").onclick = () => run(reload);
  if (admin) {
    el("admin").hidden = el("back").hidden = false;
    el("sections").hidden = !desk;
    el("directoryTab").textContent = "입점 심사";
    el("stockTab").textContent = "매물 검수";
    el("back").href = "/admin/";
    el("role").textContent = "운영자";
    el("intro").textContent = "상사 입점과 딜러 소속을 심사하고 승인 이력을 확인합니다.";
    for (const [key,title] of Object.entries(states)) {
      const button = action(title,async () => { filter = key; await loadQueue(); });
      button.dataset.state = key;
      el("states").append(button);
    }
    el("more").onclick = () => run(() => loadQueue(true));
  } else {
    el("partner").hidden = el("logout").hidden = false;
    el("role").textContent = "상사 전용";
    el("title").textContent = "입점과 소속 관리";
    el("logout").onclick = () => run(async () => {
      await request(account,{action:"logout"});
      location.replace("/cdn-cgi/access/logout");
    });
    for (const id of ["apply","invite"]) {
      const form = el(id);
      form.onsubmit = event => {
        event.preventDefault();
        const values = Object.fromEntries(new FormData(form));
        if (id === "apply") values.directOnly = form.elements.directOnly.checked;
        run(async () => {
          await request(id === "apply" ? account : team,{action:id,...values});
          form.reset();
          await reload();
          notice(id === "apply" ? "입점 신청을 접수했습니다." : "초대를 등록했습니다. 해당 딜러에게 상사 페이지 주소를 전달해 주세요.");
          el("notice").scrollIntoView({block:"nearest"});
        });
      };
    }
  }
  window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
  run(reload);
})();
