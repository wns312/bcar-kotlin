// Entire function is serialized by chrome.scripting. Only rendered, explicitly
// labelled cells are candidates. Never parse links, scripts, forms or hidden IDs.
export function capture() {
  if (!["https://carmodoo.co.kr", "https://www.carmodoo.co.kr"].includes(location.origin) ||
      /^\/member\//i.test(location.pathname) || document.querySelector("input[type=password]")) return [];
  const rows = [];
  const visible = el => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    el.getClientRects().length && el.offsetWidth && el.offsetHeight;
  const clean = s => s.normalize("NFC").replace(/\s/g, "");
  const labels = new Map(Object.entries({
    차량번호: "plate", 자동차등록번호: "plate", c_carNum: "plate",
    차명: "modelName", 차량명: "modelName", 연식: "modelYear", 주행거리: "mileage", 연료: "fuel",
    매물번호: "externalId", 매물ID: "externalId", c_no: "externalId", 제시번호: "presentation",
    보유상사: "shop", 상사명: "shop", s_name: "shop", 보유상사코드: "agency", 소유상사코드: "agency",
    판매유형: "trade", 매매유형: "trade", 매매구분: "trade", 거래유형: "trade", sellType: "trade",
    재고상태: "status", 판매상태: "status", 상태: "status", c_status: "status",
    가격: "price", 판매가: "price", 판매가격: "price", showPrice: "price", zPriceStr: "price",
    "가격(만원)": "manwon", "판매가(만원)": "manwon", "판매가격(만원)": "manwon",
  }));
  function read(cell) {
    return visible(cell) && !cell.querySelector("input, textarea, select, table") ? cell.innerText.trim() : "";
  }
  function take(pairs, text) {
    if (rows.length >= 100) return;
    const values = {};
    let ambiguous = false;
    for (const [k, value] of pairs) {
      if (!k || !value) continue;
      if (values[k] && values[k] !== value) ambiguous = true;
      values[k] = value;
    }
    const plate = clean(values.plate || "");
    if (!/^(?:[가-힣]{2})?\d{2,3}[가-힣]\d{4}$/u.test(plate)) return;
    let reason = "";
    if (/알선|위탁|중개|미동의|광고불가|광고금지|전재금지/.test(clean(text))) reason = "알선 또는 광고 제한";
    else if (/예약|판매완료|매도완료|계약완료|팔린매물|반환|출고완료|보류|판매중지|매각완료|판매종료/.test(clean(text))) reason = "판매 불가 상태";
    else if (values.trade && !/^(직접매도|직접판매|직영|자사보유)$/.test(clean(values.trade))) reason = "매매 구분 확인 필요";
    else if (values.status && !/^(판매중|보유중|재고|판매가능)$/.test(clean(values.status))) reason = "상태 확인 필요";
    else if (ambiguous || (values.price && values.manwon)) reason = "중복된 항목";
    const amount = (values.manwon || values.price || "").trim();
    const match = /^(\d+|\d{1,3}(?:,\d{3})+)\s*(만원|원)?$/.exec(amount);
    const price = match && (match[2] || values.manwon) ?
      Number(match[1].replaceAll(",", "")) / (match[2] === "원" ? 10000 : 1) : 0;
    if (amount && (!match || (match[2] === "원" && values.manwon))) reason ||= "판매가 확인 필요";
    const result = { plate, price: Number.isSafeInteger(price) && price > 0 && price <= 10000000 ? price : 0 };
    for (const k of ["agency", "externalId", "presentation", "shop"]) {
      const value = (values[k] || "").trim();
      const valid = k === "shop" ? /^[가-힣a-zA-Z0-9㈜(). &-]{1,64}$/u :
        k === "presentation" ? /^(?=.*\d)[가-힣a-zA-Z0-9-]{1,48}$/u : /^[a-zA-Z0-9_-][a-zA-Z0-9._:-]{0,95}$/;
      if (value && (!valid.test(value) || /01[016789]-?\d{3,4}-?\d{4}/.test(value))) reason ||= "식별 정보 확인 필요";
      else result[k] = value;
    }
    // These optional fields are shown for confirmation, never inferred from the plate.
    const modelName = (values.modelName || "").normalize("NFC").replace(/\s+/g," ").trim();
    if (/^[가-힣a-zA-Z0-9][가-힣a-zA-Z0-9 .()+&/-]{0,79}$/u.test(modelName) &&
        !/\d{9}|01[016789]-?\d{3,4}-?\d{4}|[a-hj-npr-z0-9]{17}/i.test(modelName.replaceAll(" ",""))) {
      const year = /^(\d{4})(?:년식|년)?$/.exec(clean(values.modelYear || ""));
      const km = /^(\d{1,7}|\d{1,3}(?:,\d{3})+)km$/i.exec(clean(values.mileage || ""));
      result.vehicle = {modelName};
      if (year && +year[1]>=1886 && +year[1]<=new Date().getFullYear()+1) result.vehicle.modelYear=+year[1];
      if (km && +km[1].replaceAll(",","")<=9999999) result.vehicle.mileageKm=+km[1].replaceAll(",","");
      if (["가솔린","디젤","LPG","하이브리드","플러그인 하이브리드","전기","수소","기타"].includes(values.fuel)) {
        result.vehicle.fuel=values.fuel;
      }
    }
    rows.push(reason ? { plate, reason } : result);
  }

  for (const table of document.querySelectorAll("table")) {
    if (!visible(table) || rows.length >= 100) continue;
    const detail = [];
    let headers = [];
    let detailText = "";
    for (const tr of table.rows) {
      if (!visible(tr) || rows.length >= 100) continue;
      const cells = [...tr.cells];
      const keys = cells.map(cell => labels.get(clean(read(cell))));
      if (keys.includes("plate") && keys.filter(Boolean).length >= 2 &&
          cells.every(c => c.tagName === "TH" || !read(c) || labels.has(clean(read(c)))) ) {
        headers = keys;
      } else if (headers.length) {
        if (cells.length === headers.length && cells.every(cell => cell.colSpan === 1 && cell.rowSpan === 1)) {
          take(cells.map((c, i) => [headers[i], headers[i] ? read(c) : ""]), tr.innerText);
        }
      } else {
        for (let i = 0; i + 1 < cells.length; i += 2) {
          if (keys[i] && cells[i].tagName === "TH" && cells[i+1].tagName === "TD") {
            detail.push([keys[i], read(cells[i+1])]);
          }
        }
        detailText += tr.innerText;
      }
    }
    if (!headers.length && detail.length) take(detail, detailText);
  }
  // Some list layouts use field names instead of column headings.
  for (const marker of document.querySelectorAll(".c_carNum,[data-field='c_carNum']")) {
    const card = marker.closest("li, article, [role=row]");
    if (!card || card.closest("table") || !visible(marker) || rows.length >= 100) continue;
    const pairs = [];
    for (const [name, field] of labels) {
      if (!/^[a-zA-Z_]+$/.test(name)) continue;
      for (const cell of card.querySelectorAll("." + name + ",[data-field='" + name + "']")) {
        pairs.push([field, read(cell)]);
      }
    }
    take(pairs, card.innerText);
  }
  return rows;
}
