"use strict";
window.createStockDesk = ({admin,el,node,action,date,run,confirmAction,send,session}) => {
  const endpoint = admin ? "/api/admin/inventory" : "/api/partner/inventory";
  const root = el("stock");
  const labels = {pending:"검수 대기",available:"승인",reserved:"예약",paused:"광고 중지",blocked:"강제 중지",
    sold:"판매 완료",returned:"반환",withdrawn:"광고 종료"};
  const actions = {register:"등록 신청",approve:"공개 승인",assign:"담당 변경",price:"가격 변경",
    renew:"재고 갱신",reject:"반려",pause:"광고 중지",block:"강제 중지",unblock:"재검수 전환",reserve:"예약",
    sold:"판매 완료",return:"반환",withdraw:"광고 종료"};
  const reasons = {ownership:"자사 보유 증빙 부족",rights:"광고 권한 확인 필요",
    identity:"실차 정보 불일치",duplicate:"중복 매물",price:"가격 확인 필요"};
  const issues = {snapshot:"수원 재고 대조 대기",duplicate:"수원 매물 중복",dealer:"담당자 재배정 필요",
    binding:"전산 연결 확인 필요",expired:"재고 확인 만료"};
  const filters = {all:"전체",pending:"검수 대기",eligible:"공개 가능",reserved:"예약",
    sold:"판매 완료",expiry:"만료·임박",issues:"확인 필요",held:"반려·중지",closed:"반환·종료"};
  const money = n => n.toLocaleString("ko-KR")+"만 원";
  const confirm = title => ["confirmed",title,{attrs:{type:"checkbox"}}];
  const agency = ["externalAgency","카모두 보유 상사 코드",{attrs:{placeholder:"전산에서 대조한 코드"}}];
  const number = ["priceManwon","판매가 (만원)",{attrs:{type:"number",min:1,max:10000000,step:1}}];
  let shop, plate, filter, state, cards;
  function reset() {
    shop = plate = "";
    filter = "all";
    state = cards = null;
    root.replaceChildren();
  }
  reset();

  function register() {
    const member = session();
    const requestId = crypto.randomUUID();
    confirmAction("등록 신청",member.shopName + " · 카모두에서 직접 확인한 매물만 등록하세요. 운영자 검수 후 공개할 수 있습니다.",
      [agency,["externalId","카모두 매물번호"],["presentation","제시번호"],
        ["plate","차량번호",{attrs:{maxLength:24}}],number,confirm("판매 중인 자사 보유 직접매도 차량이며, 정보 이용과 광고 권한이 있습니다.")],
      async v => {
        const url = endpoint+"/carmodoo";
        const data = {membershipId:member.membershipId,ownerAgencyKey:v.externalAgency.trim(),
          externalId:v.externalId.trim(),presentation:v.presentation.trim(),plate:v.plate,
          priceManwon:Number(v.priceManwon),confirmed:v.confirmed==="on",trade:"direct"};
        const result = await send(url,{...data,action:"preview"});
        if (result.action !== "register") throw {code:"already_registered"};
        await send(url,{...data,action:"register",requestId,bindingId:result.bindingId,listingId:null,version:0});
        plate = ""; filter = "all";
      });
  }

  function links() {
    const panel = node("div","","connections");
    const current = state.options.find(o => o.id === shop);
    if (!current) {
      panel.append(node("p","상사를 선택하면 카모두 상사 코드를 연결하거나 해지할 수 있습니다."));
      return panel;
    }
    const bar = node("div","","row");
    bar.append(node("h3",current.name+" · 카모두 연결"));
    if (current.state === "active") bar.append(action("상사 코드 연결",() => {
      const bindingId = crypto.randomUUID();
      confirmAction("상사 코드 연결",current.name+" · 지역 "+current.region+" · 연락처나 증빙 원문은 입력하지 마세요.",
        [agency,["contactRef","상담 수신처 확인 번호"],["evidenceRef","전산·광고 이용 증빙 번호"],
          ["expiry","연결 만료일 (한국 시간 23시 59분까지)",{attrs:{type:"date"}}],
          confirm("보유 상사와 상담 수신처, 이용 허가를 모두 대조했습니다.")],
        v => send(endpoint,{action:"bind",source:"carmodoo",bindingId,dealershipId:current.id,
          externalAgency:v.externalAgency.trim(),contactRef:v.contactRef,evidenceRef:v.evidenceRef,
          expiresMs:Date.parse(v.expiry+"T23:59:59.999+09:00")}));
    },"quiet"));
    panel.append(bar);
    if (!state.bindings.length) panel.append(node("p","연결된 카모두 코드가 없습니다."));
    for (const link of state.bindings) {
      const line = node("div","","row linkline");
      line.append(node("p",link.agency+" · "+date(link.expiresMs)+(link.expiresMs<=state.now?" 만료됨":" 만료")),
        action("연결 해지",() => confirmAction("연결 해지",current.name+" · "+link.agency+
          " · 연결된 차량 전체가 공개 대상에서 제외됩니다. 기존 연결은 복원할 수 없습니다.",[],
          () => send(endpoint,{action:"revoke",bindingId:link.id})),"danger"));
      panel.append(line);
    }
    return panel;
  }

  function controls() {
    const panel = node("div","","panel stock-tools");
    const form = node("form","","stock-search");
    form.method = "post";
    const input = node("input");
    input.maxLength = 12;
    input.value = plate;
    input.placeholder = "차량번호 또는 뒷자리";
    input.autocomplete = "off";
    input.setAttribute("aria-label","차량번호 검색");
    if (admin) {
      const picker = node("select");
      picker.setAttribute("aria-label","상사 선택");
      picker.add(new Option("전체 상사",""));
      for (const o of state.options) picker.add(new Option(o.name+" · "+o.region+(o.state==="active"?"":" (정지)"),o.id));
      picker.value = shop;
      picker.onchange = () => run(async () => { shop=picker.value; plate=""; filter="all"; await load(); });
      form.append(picker);
    }
    form.append(input,node("button","검색","quiet"));
    form.onsubmit = event => {
      event.preventDefault();
      run(async () => { plate=input.value.trim(); await load(); });
    };
    if (plate) form.append(action("초기화",async () => { plate=""; filter="all"; await load(); },"quiet"));
    if (!admin && state.linked && state.canRenew) form.append(action("매물 등록",register,"primary"));
    panel.append(form);
    if (admin) panel.append(links());
    if (!state.canRenew) panel.append(node("p","재고 유효기간이 설정되지 않아 등록과 갱신을 사용할 수 없습니다.","warning"));
    if (!admin && !state.linked) panel.append(node("p","등록하려면 운영자의 카모두 상사 코드 연결이 필요합니다.","warning"));
    else if (!admin && state.canRenew) panel.append(node("p","카모두 확장 프로그램이나 매물 등록으로 직접 신청할 수 있습니다. 미선택 재고는 변경되지 않습니다."));
    return panel;
  }

  function overview() {
    const group = node("nav","","stock-counts");
    group.setAttribute("aria-label","재고 상태");
    for (const [key,title] of Object.entries(filters)) {
      const button = action(title,async () => { filter=key; await load(); });
      button.setAttribute("aria-pressed",String(filter===key));
      button.append(node("b",state.counts[key].toLocaleString("ko-KR")));
      group.append(button);
    }
    return group;
  }

  function history(row) {
    const box = node("details");
    const list = node("div");
    const more = action("이전 기록",append,"quiet");
    more.hidden = true;
    box.append(node("summary","변경 이력"),list,more);
    let before;
    async function append() {
      const result = await send(endpoint+"?history="+row.listingId+(before?"&before="+before:""));
      for (const evt of result.rows) {
        list.append(node("p",[date(evt.recordedMs),actions[evt.action],evt.priceManwon?money(evt.priceManwon):"",
          reasons[evt.reason]].filter(Boolean).join(" · ")));
      }
      before=result.next;
      more.hidden=!before;
    }
    box.ontoggle=() => { if (box.open && !list.childElementCount) run(append); };
    return box;
  }

  function commands(row) {
    const group = node("div","","actions");
    const add = (kind, info, fields=[], values=() => ({}), cls="quiet", title=actions[kind]) => {
      group.append(action(title,() => {
        const requestId=crypto.randomUUID();
        confirmAction(title,[row.shopName,row.plate,money(row.priceManwon),info].join(" · "),fields,
          input => send(endpoint,{action:kind,listingId:row.listingId,version:row.version,requestId,...values(input)}));
      },cls));
    };
    if (admin) {
      if (row.state==="pending") {
        if (!row.issue) add("approve","보유 상사·실차와 광고 권리를 증빙에 대조하세요. 차대번호 원문은 입력하지 마세요.",
          [["vehicleKey","검증된 실차 키 (영문 소문자 a~f와 숫자 64자리)",{attrs:{pattern:"[a-f0-9]{64}",maxLength:64}}],
            ["ownershipRef","보유 증빙 번호"],["rightsRef","광고 권한 증빙 번호"],
            confirm("차량번호, 제시번호, 판매가와 실제 보유 상사가 일치합니다.")],
          v => ({ownerId:row.dealershipId,vehicleKey:v.vehicleKey,ownershipRef:v.ownershipRef,rightsRef:v.rightsRef}),"");
        add("reject","반려 사유는 상사에 표시됩니다. 보완 후 운영자가 재검수로 전환합니다.",
          [["reason","반려 사유",{choices:[["","사유 선택"],...Object.entries(reasons)]}]],v=>v,"danger");
      }
      if (row.state==="blocked") add("unblock","보완 사항을 확인한 후 검수 대기로 전환합니다. 자동으로 공개되지 않습니다.",
        [["reasonRef","확인 기록 번호"]],v=>v);
      else add("block","즉시 공개 대상에서 제외됩니다. 상사가 임의로 해제할 수 없습니다.",
        [["reasonRef","중지 사유 기록 번호"]],v=>v,"danger");
    } else {
      if (row.state!=="blocked") {
        if (row.issue!=="binding") {
          if (state.canRenew) add("renew","재고 유효기간을 연장하고 검수 대기로 돌립니다. 예약 중이면 예약이 해제됩니다.",
            [confirm("현재 판매 가능한 자사 보유 직접매도 차량임을 확인했습니다.")],
            v=>({confirmed:v.confirmed==="on"}),"",row.state==="reserved"?"예약 해제 및 갱신":row.state==="paused"?"광고 재개 신청":"재고 갱신");
          add("price","변경 후 재검수가 필요합니다. 재고 유효기간은 연장되지 않습니다.",
            [number],v=>({priceManwon:Number(v.priceManwon)}));
        }
        if (row.state!=="reserved" && row.state!=="paused") {
          add("pause","공개 대상에서 즉시 제외됩니다. 재개를 신청하면 다시 검수합니다.");
          add("reserve","예약 중에는 공개 대상에서 제외됩니다.",[],undefined,"quiet","예약 처리");
        }
      }
      if (session().canManage && (row.assignedId || state.options.length)) {
        const choices = [["","미배정"],...state.options.map(o=>[o.id,o.name])].filter(([id])=>id!==(row.assignedId || ""));
        add("assign","기존 상담은 이전 담당자에게 남고, 공개 승인된 매물은 재검수를 거칩니다.",
          [["assignedId","새 담당자",{choices,required:false}]],v=>({assignedId:v.assignedId || null}));
      }
      for (const kind of ["return","withdraw","sold"]) {
        add(kind,"이 판매 회차가 종료되고 다시 열 수 없습니다. 재판매는 새 제시번호와 별도 검수가 필요합니다.",
          [],undefined,"danger",kind==="withdraw"?"광고 종료":actions[kind]);
      }
    }
    return group;
  }

  function card(row) {
    const item = node("article","","panel vehicle");
    const heading = node("div","","row");
    const identity = node("div","","chips");
    const status = row.reason?"반려":row.eligible?"공개 가능":row.state==="available"?"승인 · 비공개":labels[row.state];
    identity.append(node("h3",row.plate),node("span",status,"tag "+(row.eligible?"active":row.state==="blocked"?"rejected":row.state)));
    heading.append(identity,node("strong",money(row.priceManwon)));
    item.append(heading,node("p",row.shopName+" · "+(row.source==="carmodoo"?"카모두":"직접 입력")+
      (row.agency?" "+row.agency:"")+" · "+(row.assignedId?row.dealerName || "담당자 확인 필요":"담당 미배정")));
    const details = node("dl");
    for (const [k,v] of [["매물번호",row.externalId],["제시번호",row.presentation],["보유 확인",date(row.confirmedMs)],
      ["유효기간",date(row.untilMs)]]) {
      const line = node("div");
      line.append(node("dt",k),node("dd",v));
      details.append(line);
    }
    item.append(details);
    if (row.live) {
      const messages = [];
      if (row.reason) messages.push("반려 사유 · "+reasons[row.reason]);
      if (row.issue) messages.push(issues[row.issue]);
      if (row.legacy==="duplicate" && row.issue!=="duplicate") messages.push(issues.duplicate);
      if (row.untilMs<=state.now && row.issue!=="expired") messages.push(issues.expired);
      else if (row.untilMs>state.now && row.untilMs-state.now<=86400000) messages.push("24시간 내 만료");
      if (messages.length) item.append(node("p",messages.join(" · "),"warning"));
      if (admin && row.legacy==="clear") item.append(node("p","수원 공개 차량번호와 중복 없음","clear"));
      item.append(commands(row));
    }
    item.append(history(row));
    return item;
  }

  async function load(append=false) {
    if (!append) {
      root.replaceChildren(node("p","재고를 확인하고 있습니다."));
      state = cards = null;
    }
    const query = new URLSearchParams({view:"desk",filter});
    if (shop) query.set("shop",shop);
    if (plate) query.set("plate",plate);
    if (append) query.set("after",state.next);
    try {
      state = await send(endpoint+"?"+query);
    } catch (err) {
      reset();
      root.append(node("p","재고를 불러오지 못했습니다. 권한을 확인한 뒤 새로고침해 주세요.","panel"));
      throw err;
    }
    if (!append) {
      cards = node("div","","stack");
      const head = node("div","","row");
      head.append(node("h2",filters[filter]+" "+state.counts[filter].toLocaleString("ko-KR")+"대"),
        node("p","만료·임박은 만료된 재고와 24시간 이내 만료할 재고입니다."));
      root.replaceChildren(controls(),overview(),head,cards);
    }
    cards.append(...state.rows.map(card));
    if (!cards.childElementCount) cards.append(node("p","조건에 맞는 재고가 없습니다.","panel"));
    if (append) root.lastElementChild.remove();
    if (state.next) root.append(action("다음 30대 보기",()=>load(true),"quiet"));
  }
  return {reset,load};
};
