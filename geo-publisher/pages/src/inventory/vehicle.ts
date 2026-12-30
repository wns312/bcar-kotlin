import { RequestError } from "../http.ts";

export const vehicleBodyLimit = 144 * 1024;
const fuels = ["가솔린","디젤","LPG","하이브리드","플러그인 하이브리드","전기","수소","기타"];

function invalid(): never { throw new RequestError(400, "invalid_vehicle"); }

// Accept only a bounded, single-scan baseline JPEG, as produced by the portal's canvas.
// No external URLs, original filenames, EXIF, comments or trailing payloads.
function jpeg(input: unknown) {
  const bad = (): never => { throw new RequestError(400, "invalid_review_photo"); };
  if (typeof input !== "string" || !input || input.length > 131072) return bad();
  let raw: string;
  try { raw = atob(input); } catch { return bad(); }
  if (btoa(raw)!==input || !raw.startsWith("\xff\xd8") || !raw.endsWith("\xff\xd9")) return bad();
  const word = (i:number) => raw.charCodeAt(i)*256+raw.charCodeAt(i+1);
  let frame = false;
  let cleaned = raw.slice(0,2);
  for (let i=2; i<raw.length-4;) {
    const marker = word(i);
    const size = word(i+2);
    if (size<2 || i+2+size>raw.length-2) return bad();
    // Chromium can attach its sRGB color profile. Strip it before storing.
    if (marker===0xffe2 && raw.startsWith("ICC_PROFILE\0",i+4)) {
      i+=size+2;
      continue;
    }
    if (marker===0xffc0) {
      if (frame || size<11 || !word(i+5) || !word(i+7) || Math.max(word(i+5),word(i+7))>1024) return bad();
      frame = true;
    } else if (marker===0xffda && frame) {
      const scan = raw.slice(i+2+size,-2);
      if (!scan || /\xff(?![\x00\xd0-\xd7])/.test(scan)) return bad();
      return Uint8Array.from(cleaned+raw.slice(i),c => c.charCodeAt(0));
    } else if (marker === 0xffe0) {
      if (size!==16 || !raw.startsWith("JFIF\0",i+4)) return bad();
    } else if (![0xffdb,0xffc4,0xffdd].includes(marker)) return bad();
    cleaned += raw.slice(i,i+size+2);
    i += size+2;
  }
  return bad();
}

export async function vehicleProfile(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const input = value as Record<string,unknown>;
  if (Object.keys(input).some(k=>!["modelName","modelYear","mileageKm","fuel","photo"].includes(k))) invalid();
  const { modelName, modelYear=null, mileageKm=null, fuel=null } = input;
  if (typeof modelName!=="string" || !/^[가-힣a-zA-Z0-9][가-힣a-zA-Z0-9 .()+&/-]{0,79}$/u.test(modelName) ||
      /\d{9}|01[016789]-?\d{3,4}-?\d{4}|[a-hj-npr-z0-9]{17}/i.test(modelName.replaceAll(" ","")) ||
      modelName!==modelName.trim() ||
      modelYear!==null && (typeof modelYear!=="number" || !Number.isInteger(modelYear) ||
        modelYear<1886 || modelYear>new Date().getUTCFullYear()+1) ||
      mileageKm!==null && (typeof mileageKm!=="number" || !Number.isInteger(mileageKm) || mileageKm<0 || mileageKm>9999999) ||
      fuel!==null && (typeof fuel!=="string" || !fuels.includes(fuel))) invalid();
  const photo = input.photo==null ? null : jpeg(input.photo);
  const fields = {modelName, modelYear, mileageKm, fuel};
  const bytes = new TextEncoder().encode(JSON.stringify({...fields,photo:input.photo}));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
  return { ...fields, photo, keepPhoto: !Object.hasOwn(input,"photo"),
    hash:Array.from(digest,x=>x.toString(16).padStart(2,"0")).join("") };
}

type Profile = Awaited<ReturnType<typeof vehicleProfile>>;

// Append to the journal batch. A registration gets a newly generated ID. For edits
// match the exact authorized decision, even if a colliding request was ignored.
export function saveVehicle(db:D1Database, vehicle:Profile, id:string,
  edit?: { digest:string; requestId:string; version:number }) {
  const guard = edit ? `AND EXISTS (SELECT 1 FROM inventory_decisions d
    JOIN active_partner_sessions a ON a.membership_id=d.actor_id AND a.digest=?
    JOIN listing_access x ON x.membership_id=a.membership_id AND x.dealership_id=a.dealership_id
      AND x.listing_id=d.listing_id
    WHERE d.listing_id=l.listing_id AND d.action='vehicle' AND d.request_id=?
      AND d.expected_version=l.version-1 AND d.vehicle_hash=?)` :
    `AND EXISTS (SELECT 1 FROM inventory_events e WHERE e.listing_id=l.listing_id AND e.action='register'
      AND e.data->>'vehicleHash'=?)`;
  return db.prepare(`INSERT INTO inventory_review_vehicle
      (listing_id,version,model_name,model_year,mileage_km,fuel,photo)
    SELECT l.listing_id,l.version,?,?,?,?,? FROM partner_listings l WHERE l.listing_id=? AND l.version=? ${guard}
    ON CONFLICT(listing_id) DO UPDATE SET version=excluded.version,
      model_name=excluded.model_name, model_year=excluded.model_year,
      mileage_km=excluded.mileage_km, fuel=excluded.fuel,
      photo=CASE WHEN ? THEN inventory_review_vehicle.photo ELSE excluded.photo END
    WHERE inventory_review_vehicle.version<excluded.version`)
    .bind(vehicle.modelName,vehicle.modelYear,vehicle.mileageKm,vehicle.fuel,vehicle.photo,
      id,edit ? edit.version+1 : 1,...(edit ? [edit.digest,edit.requestId,vehicle.hash] : [vehicle.hash]),Number(vehicle.keepPhoto));
}
