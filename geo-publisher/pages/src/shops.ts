import {customerMode, error, type Env} from "./http.ts";
import {liveReleaseId} from "./inventory/legacy.ts";
import {marketId, shopImage} from "./inventory/market.ts";

export function shopsEnabled(env:Env) {
  return customerMode(env)==="live" && env.GEO_SHOP_MARKET_ENABLED==="true" && env.GEO_PARTNER_ENABLED==="true"
    && env.GEO_INBOX_ENABLED==="true" && env.GEO_INVENTORY_ENABLED==="true" && env.GEO_PLATFORM_RBAC==="true"
    && !!env.GEO_DB && !!env.GEO_PUBLIC_BUCKET;
}

// An approved owner alone is insufficient. Use the same current, eligible
// inventory as the list. A failed check must not take down the Suwon site.
export async function showShopMenu(env:Env):Promise<boolean> {
  if (!shopsEnabled(env)) return false;
  try {
    const release=await liveReleaseId(env.GEO_PUBLIC_BUCKET!);
    return !!await env.GEO_DB!.prepare("SELECT 1 FROM shop_public WHERE release_id=? LIMIT 1")
      .bind(release).first();
  } catch {
    console.error("GEO shop menu check failed");
    return false;
  }
}

type Row = {
  listing_id:string; shop_name:string; model_name:string; model_year:number; mileage_km:number;
  price_manwon:number; fuel:string; photo_hash:string; disclosure:string; version:number;
};
const escape = (v:string) => v.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;")
  .replaceAll('"',"&quot;").replaceAll("'","&#39;");
const number = (value:number) => value.toLocaleString("ko-KR");
const style = `
@font-face{font-family:Cha;src:url(/assets/chakey-ui.woff2);font-weight:100 900;font-display:swap}
*{box-sizing:border-box}body{margin:0;color:#162620;background:#fffcf5;font-family:Cha,system-ui,sans-serif;
letter-spacing:-.025em;word-break:keep-all;overflow-wrap:anywhere}a{color:inherit;text-decoration:none}
header{background:#ffe477}nav,main{width:min(1080px,92%);margin:auto}nav{display:flex;align-items:center;gap:22px;
height:76px;font-weight:750}nav a:first-child{margin-right:auto}nav img{width:150px;display:block}nav [aria-current]{border-bottom:3px solid}
main{padding:38px 0 68px}h1{display:flex;align-items:center;gap:8px;font-size:clamp(26px,4vw,38px);margin:6px 0 14px}
h1 img{width:38px}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(305px,100%),1fr));gap:20px}
article,section{background:white;border-radius:20px;overflow:hidden;border:1px solid #13271a21;box-shadow:0 4px 16px #50350908}
.picture{width:100%;aspect-ratio:1.5;display:block;object-fit:cover;background:#f4f4f4}
.copy,section{padding:22px}h2{font-size:21px;margin:12px 0 6px}strong{font-size:25px}p{color:#4d5e56;line-height:1.55;margin:8px 0 16px}
b{background:#fff1bd;padding:5px 9px;border-radius:6px;font-size:14px}article a{display:block}
a:hover{text-decoration:underline}.detail{display:grid;grid-template-columns:1.25fr 1fr;align-items:start;gap:24px;margin-top:18px}
.detail h1{font-size:25px}.detail small{white-space:pre-line;color:#53645a;line-height:1.55}section p strong{font-size:inherit}section h2{margin:0;display:flex;align-items:center;gap:8px}
label{display:block;font-size:15px;font-weight:700;margin:20px 0 8px}input,textarea,button{font:inherit;
border:1px solid #bdc8bf;border-radius:12px;padding:14px;width:100%;color:inherit}
textarea{resize:vertical;min-height:120px}button{background:#162620;color:white;cursor:pointer;font-weight:750}
button:disabled{opacity:.65}output{display:block;line-height:1.6;margin-top:12px;color:#046746}.next{display:inline-block;margin-top:22px}
@media(max-width:760px){nav{height:62px;gap:12px;font-size:14px}nav img{width:min(34vw,134px)}.detail{grid-template-columns:1fr;gap:16px}
main{padding-top:22px}.copy,section{padding:18px}h1 img{width:30px}.grid{gap:16px}}
`;
const script = `const f=document.querySelector('form');let key;
if(f)f.onsubmit=async event=>{
 event.preventDefault(); const b=f.querySelector('button'),o=f.querySelector('output');b.disabled=true;
 const data=Object.fromEntries(new FormData(f)); key??=crypto.randomUUID();
 try {
   const r=await fetch('/api/consultations',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key,'X-Shop-Version':f.dataset.version},body:JSON.stringify(data)});
   if(r.ok){o.textContent='상담을 접수했습니다. 접수번호 '+(await r.json()).receipt;f.reset();return}
   o.textContent=r.status===409?'매물 상태가 바뀌었습니다. 목록에서 다시 확인해 주세요.':'연락처와 문의 내용을 확인해 주세요.';
 }catch{o.textContent='연결을 확인하고 다시 시도해 주세요.'}
 b.disabled=false;
};if(f)f.oninput=()=>{key=undefined};`;

function summary(r:Row, detail=false) {
  const h=detail?"h1":"h2";
  return `<img class="picture" alt="${escape(r.model_name)}" src="/shops/${r.listing_id}/photo.webp">
    <div class="copy"><b>직접매도</b>　${escape(r.shop_name)}
    <${h}>${escape(r.model_name)}</${h}><strong>${number(r.price_manwon)}만 원</strong>
    <p>${r.model_year}년식 · ${number(r.mileage_km)} km · ${escape(r.fuel)}</p>
    ${detail?`<small>${escape(r.disclosure)}</small>`:""}</div>`;
}

function vehicle(r:Row) {
  return `<a href="/shops/">← 상사 매물 목록</a><div class="detail"><article>${summary(r,true)}</article>
    <section><h2><img src="/assets/drive/pop.svg" width="29" alt="">구매 상담</h2>
    <p>차량을 보유한 <strong>${escape(r.shop_name)}</strong>에 직접 문의합니다.</p>
    <form data-version="${r.version}"><input type="hidden" name="listingId" value="${r.listing_id}">
    <label for="contact">연락처</label><input name="contact" id="contact" maxlength="180" required placeholder="전화번호 또는 이메일">
    <label for="message">문의 내용</label><textarea name="message" id="message" maxlength="1500" required placeholder="현재 구매 가능한가요?"></textarea>
    <p>연락처와 문의 내용이 상담을 위해 해당 상사에 전달됩니다.</p>
    <button>상담 요청하기</button><output aria-live="polite"></output></form></section></div>`;
}

export async function shops(request:Request, env:Env) {
  if (!shopsEnabled(env)) return error(404,"not_found");
  if (request.method!=="GET" && request.method!=="HEAD") return error(405,"method_not_allowed");
  const url=new URL(request.url), head=request.method==="HEAD";
  if (url.pathname==="/shops") return await showShopMenu(env)
    ? Response.redirect(url.origin+"/shops/",308) : error(404,"not_found");
  const match=/^\/shops\/(?:(p[0-9a-f]{21})\/(photo\.webp)?)?$/.exec(url.pathname);
  if (!match) return error(404,"not_found");
  const [,id,photo]=match;
  const after=url.searchParams.get("after")||"";
  if (after && !marketId.test(after)) return error(400,"invalid_cursor");
  const db=env.GEO_DB!,bucket=env.GEO_PUBLIC_BUCKET!;
  const release=await liveReleaseId(bucket);
  const {results}=await db.prepare(`SELECT listing_id,shop_name,model_name,model_year,mileage_km,price_manwon,
    fuel,photo_hash,disclosure,version FROM shop_public WHERE release_id=? AND listing_id${id?"=":">"}?
    ORDER BY listing_id LIMIT 25`).bind(release,id||after).all<Row>();
  if (!results.length) return error(404,id?"listing_unavailable":"not_found");
  const headers={"Cache-Control":"private, no-store","X-Robots-Tag":"noindex, nofollow","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer"};
  if (photo) {
    const file=await shopImage(bucket,results[0].photo_hash);
    return file?new Response(head?null:file,{headers:{...headers,"Content-Type":"image/webp"}}):error(404,"not_found");
  }
  const nonce=crypto.randomUUID();
  const body=id?vehicle(results[0]):`<h1>상사 매물 <img src="/assets/drive/find-mini.svg" alt=""></h1>
    <p>입점 상사가 직접 보유하고 판매하는 차량입니다.</p>
    <div class="grid">${results.slice(0,24).map(r=>`<article><a href="/shops/${r.listing_id}/">${summary(r)}</a></article>`).join("")}</div>
    ${results.length>24?`<a class="next" href="?after=${results[23].listing_id}">다음 매물 보기 →</a>`:""}`;
  return new Response(head?null:`<!doctype html><html lang="ko"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${id?escape(results[0].model_name):"상사 매물"} | 차키캐치</title>
    <style nonce="${nonce}">${style}</style><header><nav aria-label="주 메뉴">
    <a href="/"><img src="/assets/chakey-catch.svg" alt="차키캐치 홈"></a><a href="/cars/">매물 찾기</a>
    <a href="/shops/" aria-current="page">상사 매물</a></nav></header><main>${body}</main>
    <script nonce="${nonce}">${script}</script></html>`,{headers:{...headers,"Content-Type":"text/html; charset=utf-8",
    "Content-Security-Policy":`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`}});
}
