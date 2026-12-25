import config from "./indexnow.json" with { type: "json" };

// Public IndexNow proof of site control. Serve only this exact file on the live origin.
export const indexNowKey = config.key;
