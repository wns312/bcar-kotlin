"use strict";
window.createStockDesk = ({admin,el,node,action,date,run,confirmAction,send,session}) => {
  const endpoint = admin ? "/api/admin/inventory" : "/api/partner/inventory";
  const root = el("stock");
  const detail = el("vehicleDetail");
  detail.onclose = () => detail.replaceChildren();
  const labels = {pending:"검수 대기",available:"승인",reserved:"예약",paused:"광고 중지",blocked:"강제 중지",
    sold:"판매 완료",returned:"반환",withdrawn:"광고 종료"};
  const actions = {vehicle:"차량 정보 수정",register:"등록 신청",approve:"공개 승인",assign:"담당 변경",price:"가격 변경",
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
    detail.close();
    shop = plate = "";
    filter = "all";
    state = cards = null;
    root.replaceChildren();
  }
  reset();

  function vehicleFields(row={}) {
    const optional = (key,label,attrs) => [key,label,{required:false,attrs}];
    const fuels = ["가솔린","디젤","LPG","하이브리드","플러그인 하이브리드","전기","수소","기타"];
    const fields = [
      ["modelName","제조사 · 차명 · 등급",{attrs:{maxLength:80,value:row.modelName || "",placeholder:"예) 현대 아반떼 1.6 인스퍼레이션"}}],
      optional("modelYear","연식 (선택)",{type:"number",min:1886,max:new Date().getFullYear()+1,value:row.modelYear ?? "",placeholder:"예) 2022"}),
      optional("mileageKm","주행거리 (km, 선택)",{type:"number",min:0,max:9999999,value:row.mileageKm ?? "",placeholder:"예) 38200"}),
      ["fuel","연료 (선택)",{required:false,choices:[["","미입력"],...fuels.map(f=>[f,f])],attrs:{value:row.fuel || ""}}],
      optional("photo",row.hasPhoto?"대표 사진 교체 (선택)":"대표 사진 1장 (선택)",{type:"file",accept:"image/jpeg,image/png,image/webp"}),
    ];
    if (row.hasPhoto) fields.push(optional("removePhoto","기존 사진 삭제",{type:"checkbox"}));
    return fields;
  }

  // Draw pixels only. Do not send local filenames, GPS or other camera metadata.
  async function reviewPhoto(file) {
    let bitmap;
    try {
      if (file.size>12*1024*1024 || !["image/jpeg","image/png","image/webp"].includes(file.type)) throw Error();
      bitmap = await createImageBitmap(file);
      const canvas = node("canvas");
      const ctx = canvas.getContext("2d",{alpha:false});
      for (const size of [1024,800,640,480]) {
        const scale = Math.min(1,size/Math.max(bitmap.width,bitmap.height));
        canvas.width = Math.max(1,Math.round(bitmap.width*scale));
        canvas.height = Math.max(1,Math.round(bitmap.height*scale));
        ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
        const photo = canvas.toDataURL("image/jpeg",.8).split(",")[1];
        if (photo && photo.length<=131072) return photo;
      }
    } catch { /* Show a localized error without any file details. */ }
    finally { bitmap?.close(); }
    throw {code:"invalid_review_photo"};
  }

  async function readVehicle(v) {
    const vehicle = {modelName:v.modelName.trim(),modelYear:v.modelYear?Number(v.modelYear):null,
      mileageKm:v.mileageKm?Number(v.mileageKm):null,fuel:v.fuel || null};
    if (v.photo?.size && v.removePhoto) throw {code:"conflicting_photo"};
    if (v.photo?.size) vehicle.photo=await reviewPhoto(v.photo);
    else if (v.removePhoto) vehicle.photo=null;
    return vehicle;
  }

  function register() {
    const member = session();
    const requestId = crypto.randomUUID();
    confirmAction("등록 신청",member.shopName + " · 카모두에서 직접 확인한 매물만 등록하세요. 운영자 검수 후 공개할 수 있습니다.",
      [agency,["externalId","카모두 매물번호"],["presentation","제시번호"],
        ["plate","차량번호",{attrs:{maxLength:24}}],number,...vehicleFields(),
        confirm("자사 보유 직접매도 차량입니다. 정보와 사진을 사용할 권한이 있으며 개인정보가 포함되지 않았습니다.")],
      async v => {
        const url = endpoint+"/carmodoo";
        const data = {membershipId:member.membershipId,ownerAgencyKey:v.externalAgency.trim(),
          externalId:v.externalId.trim(),presentation:v.presentation.trim(),plate:v.plate,
          priceManwon:Number(v.priceManwon),confirmed:v.confirmed==="on",trade:"direct"};
        const vehicle = await readVehicle(v);
        const result = await send(url,{...data,action:"preview"});
        if (result.action !== "register") throw {code:"already_registered"};
        await send(url,{...data,vehicle,action:"register",requestId,bindingId:result.bindingId,listingId:null,version:0});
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
        confirmAction(title,[row.shopName,row.plate,row.modelName,money(row.priceManwon),info].filter(Boolean).join(" · "),fields,
          async input => send(endpoint,{action:kind,listingId:row.listingId,version:row.version,requestId,...await values(input)}));
      },cls));
    };
    if (admin) {
      if (row.state==="pending") {
        const transfer = row.brokerId && row.issue==="duplicate";
        if (!row.issue || (transfer && !row.ownerReviewed)) add(transfer?"reviewOwner":"approve",
          transfer?"보유 증빙과 광고 권리를 확인해 주세요. 자사 광고와 상담 연결이 준비될 때까지 수원 알선 광고가 유지됩니다."
            :"보유 상사·실차와 광고 권리를 증빙에 대조하세요. 차대번호 원문은 입력하지 마세요.",
          [["vehicleKey","검증된 실차 키 (영문 소문자 a~f와 숫자 64자리)",{attrs:{pattern:"[a-f0-9]{64}",maxLength:64}}],
            ["ownershipRef","보유 증빙 번호"],["rightsRef","광고 권한 증빙 번호"],
            confirm("차량번호, 제시번호, 판매가와 실제 보유 상사가 일치합니다.")],
          v => ({ownerId:row.dealershipId,vehicleKey:v.vehicleKey,ownershipRef:v.ownershipRef,rightsRef:v.rightsRef,
            ...(transfer?{brokerId:row.brokerId,sourceRelease:row.sourceRelease}:{})}),"",
          transfer?"보유 상사 전환 검수":"공개 승인");
        add("reject","반려 사유는 상사에 표시됩니다. 보완 후 운영자가 재검수로 전환합니다.",
          [["reason","반려 사유",{choices:[["","사유 선택"],...Object.entries(reasons)]}]],v=>v,"danger");
      }
      if (row.state==="blocked") add("unblock","보완 사항을 확인한 후 검수 대기로 전환합니다. 자동으로 공개되지 않습니다.",
        [["reasonRef","확인 기록 번호"]],v=>v);
      else add("block","즉시 공개 대상에서 제외됩니다. 상사가 임의로 해제할 수 없습니다.",
        [["reasonRef","중지 사유 기록 번호"]],v=>v,"danger");
    } else {
      if (row.issue!=="binding") {
        add("vehicle","승인 차량은 재검수합니다. 예약·중지 상태와 재고 유효기간은 유지됩니다.",
          [...vehicleFields(row),confirm("입력 정보와 사진을 사용할 권한이 있으며 개인정보가 포함되지 않았습니다.")],
          async v=>({vehicle:await readVehicle(v)}));
      }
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

  const mileage = row => row.mileageKm==null ? "" : row.mileageKm.toLocaleString("ko-KR")+" km";
  const year = row => row.modelYear ? row.modelYear+"년식" : "";
  const dealer = row => row.assignedId ? row.dealerName || "담당자 확인 필요" : "담당 미배정";

  function status(row) {
    const text = row.ownerReviewed?"전환 대기":row.reason?"반려":row.eligible?"공개 가능":row.state==="available"?"승인 · 비공개":labels[row.state];
    return node("span",text,"tag "+(row.eligible?"active":row.state==="blocked"?"rejected":row.state));
  }

  function photo(row, large=false) {
    const box = node("div","","vehicle-photo");
    if (!row.hasPhoto) {
      box.append(node("span","사진 미등록"));
      return box;
    }
    const img = node("img");
    img.alt = row.plate+" 대표 사진";
    img.loading = large ? "eager" : "lazy";
    img.onerror = () => box.replaceChildren(node("span","사진을 불러오지 못했습니다"));
    img.src = endpoint+"?photo="+row.listingId+"&version="+row.version;
    box.append(img);
    return box;
  }

  function facts(fields) {
    const list = node("dl");
    for (const [k,v] of fields) {
      const line = node("div");
      line.append(node("dt",k),node("dd",v || "미입력"));
      list.append(line);
    }
    return list;
  }

  function checks(row,now) {
    const messages = [];
    if (!row.modelName) messages.push(admin?"차명이 없습니다. 상사에 차량 정보 보완을 요청하세요.":"차량 정보 수정에서 차명을 입력해 주세요.");
    if (row.reason) messages.push("반려 사유 · "+reasons[row.reason]);
    if (admin && row.brokerId && row.issue==="duplicate") {
      messages.push(row.ownerReviewed
        ?"자사 광고와 상담 연결이 준비될 때까지 수원 알선 광고를 유지합니다."
        :"수원 알선 매물과 차량번호·제시번호·상사명이 일치합니다. 보유 증빙을 확인해 주세요.");
    } else if (row.issue) messages.push(issues[row.issue]);
    if (row.legacy==="duplicate" && row.issue!=="duplicate") messages.push(issues.duplicate);
    if (row.untilMs<=now && row.issue!=="expired") messages.push(issues.expired);
    else if (row.untilMs>now && row.untilMs-now<=86400000) messages.push("24시간 내 만료");
    const result = node("div","","checks");
    if (admin && row.legacy==="clear") result.append(node("p","수원 공개 차량번호와 중복 없음","clear"));
    if (messages.length) result.append(node("p",messages.join(" · "),"warning"));
    return result;
  }

  async function showVehicle(id) {
    const {row,now} = await send(endpoint+"?view=vehicle&listing="+id);
    const top = node("div","","row detail-top");
    const chips = node("div","","chips");
    chips.append(node("b","차량 상세"),status(row));
    top.append(chips,action("닫기",()=>detail.close(),"quiet"));
    const summary = node("div","","detail-main");
    const main = node("div","","detail-info");
    const title = node("h2",row.modelName || "차명 미입력");
    title.id="vehicleTitle";
    main.append(node("span",row.plate,"plate"),title,node("strong",money(row.priceManwon)),
      facts([["연식",year(row)],["주행거리",mileage(row)],["연료",row.fuel],
        ["판매 구분",row.trade==="direct"?"직접매도":"미확인"]]));
    summary.append(photo(row,true),main);
    const meta = node("div","","detail-meta");
    meta.append(node("h3","등록 정보"),facts([["등록 상사",row.shopName],["담당자",dealer(row)],
      ["전산",row.source==="carmodoo"?"카모두":"직접 입력"],["상사 코드",row.agency],
      ["매물번호",row.externalId],["제시번호",row.presentation],
      ["보유 확인",date(row.confirmedMs)],["유효기간",date(row.untilMs)]]));
    if (row.live) meta.append(checks(row,now));
    meta.append(history(row));
    detail.replaceChildren(top,summary,meta);
    if (row.live) detail.append(commands(row));
    detail.showModal();
    detail.scrollTop=0;
  }

  function card(row) {
    const item = node("article","","panel vehicle");
    const heading = node("div","","vehicle-main");
    const identity = node("div","","chips");
    identity.append(node("span",row.plate,"plate"),status(row));
    const info = node("div","","vehicle-info");
    const specs = [year(row),mileage(row),row.fuel].filter(Boolean);
    info.append(identity,node("h3",row.modelName || "차명 미입력"));
    if (specs.length) info.append(node("p",specs.join(" · "),"specs"));
    info.append(node("p",row.shopName+" · "+dealer(row)));
    const price = node("div","","vehicle-price");
    price.append(node("strong",money(row.priceManwon)));
    if (admin) price.append(action("차량 상세",()=>showVehicle(row.listingId)));
    heading.append(photo(row),info,price);
    item.append(heading);
    if (!admin) item.append(facts([["매물번호",row.externalId],["제시번호",row.presentation],
      ["보유 확인",date(row.confirmedMs)],["유효기간",date(row.untilMs)]]));
    if (row.live) {
      item.append(checks(row,state.now));
      if (!admin) item.append(commands(row));
    }
    if (!admin) item.append(history(row));
    return item;
  }

  async function load(append=false) {
    if (!append) {
      detail.close();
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
