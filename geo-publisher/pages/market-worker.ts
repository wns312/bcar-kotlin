import { prepareShopTransfers, syncShopRelease, stageShopCard, type ApprovedCard } from "./src/inventory/market.ts";

// Private scheduled worker only. Bind to the same R2 and D1 as Pages.
// No external endpoint or per-dealership login.
export default {
  async scheduled(_event:ScheduledController, env:{
    GEO_DB:D1Database; GEO_PUBLIC_BUCKET:R2Bucket;
    GEO_SHOP_SYNC_ENABLED?:string; GEO_SHOP_MARKET_ENABLED?:string;
  }) {
    if (env.GEO_SHOP_SYNC_ENABLED!=="true") return;
    const release=await syncShopRelease(env.GEO_DB,env.GEO_PUBLIC_BUCKET);
    if (env.GEO_SHOP_MARKET_ENABLED!=="true") return;
    // Only the trusted publisher has write access to this private prefix.
    const input=await env.GEO_PUBLIC_BUCKET.get("geo-private/owner-market/approved/"+release);
    let rejected=0;
    if (input) {
      const cards=await input.json<ApprovedCard[]>();
      if (!Array.isArray(cards)) throw Error("invalid_market_input");
      for (const card of cards) {
        if (card.untilMs<=Date.now()) continue;
        try {
          await stageShopCard(env.GEO_DB,env.GEO_PUBLIC_BUCKET,release,card);
        } catch (e) {
          if (!(e instanceof Error && ["invalid_shop_card","shop_card_unavailable"].includes(e.message))) throw e;
          rejected++;
        }
      }
    }
    await prepareShopTransfers(env.GEO_DB,env.GEO_PUBLIC_BUCKET);
    if (rejected) throw Error("shop_cards_rejected="+rejected);
  }
};
