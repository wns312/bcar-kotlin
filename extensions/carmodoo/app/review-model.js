export const patterns = {
  agency: /^[a-zA-Z0-9_-][a-zA-Z0-9._:-]{0,95}$/,
  externalId: /^[a-zA-Z0-9_-][a-zA-Z0-9._:-]{0,95}$/,
  presentation: /^(?=.*\d)[가-힣a-zA-Z0-9-]{1,48}$/u,
  price: /^(?:[1-9]\d{0,6}|10000000)$/,
};

export function blocked(row, rows, scope) {
  if (row.reason) return row.reason;
  if (scope && row.shop && scope.shopName.replace(/\s/g, "") !== row.shop.replace(/\s/g, "")) return "다른 상사";
  if (rows.some(other => other !== row && (other.plate === row.plate ||
      (row.externalId && row.externalId === other.externalId)))) return "중복 매물";
  return "";
}

export function valid(row) {
  return Object.entries(patterns).every(([k, re]) => row[k] != null && re.test(row[k]) && !/01[016789]-?\d{3,4}-?\d{4}/.test(row[k]));
}

// Explicit allowlist. Local labels, unselected vehicles and the source page
// are not part of the API contract.
export function proposal(row, membershipId) {
  return {
    action: "preview", membershipId, ownerAgencyKey: row.agency, plate: row.plate,
    externalId: row.externalId, presentation: row.presentation, priceManwon: Number(row.price),
    trade: "direct", confirmed: true,
  };
}

export function commit(proposal, plan, vehicle) {
  if (!["register", "price", "renew"].includes(plan.action) || !plan.bindingId ||
      !Number.isSafeInteger(plan.version) || (plan.action === "register" ?
        plan.listingId !== null || plan.version !== 0 :
        !plan.listingId || plan.version < 1 || !Number.isSafeInteger(plan.previousPrice) ||
        (plan.action === "renew") !== (plan.previousPrice === proposal.priceManwon))) return null;
  const registration = {};
  if (plan.action==="register" && vehicle?.modelName) {
    const {modelName,modelYear,mileageKm,fuel} = vehicle;
    registration.vehicle = Object.freeze({modelName,modelYear,mileageKm,fuel});
  }
  return Object.freeze({ ...proposal, ...registration, action: plan.action, bindingId: plan.bindingId,
    listingId: plan.listingId, version: plan.version, requestId: crypto.randomUUID() });
}
