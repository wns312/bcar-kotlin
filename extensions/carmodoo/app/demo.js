// Completely local. These examples have no live membership or source credentials.
export const demoScope = { shopName: "용인 예시자동차", membershipId: "example", linked: true, configured: true };
export const examples = ["00가1001", "00나1002", "00다1003", "00라1004", "00마1005"].map((plate,i) => ({
  plate, agency: "DEMO", shop: demoScope.shopName, externalId: "CAR-" + (i+1),
  presentation: "제시-0" + (i+1), price: [1750,2400,1280,950,1160][i],
  reason: ["","","","알선 또는 광고 제한","판매 불가 상태"][i],
}));

export function simulate(data) {
  const previousPrice = ({ "CAR-2":2400, "CAR-3":1350 })[data.externalId] || null;
  if (data.action !== "preview") return { state:"pending", listingId:"example", version:data.version+1 };
  return { action: !previousPrice ? "register" : previousPrice === data.priceManwon ? "renew" : "price",
    previousPrice, bindingId:"example", listingId:previousPrice ? "example" : null, version:previousPrice ? 1 : 0 };
}
