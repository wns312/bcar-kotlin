import config from "./indexnow.json" with { type: "json" };

export const themeSlugs = config.themes;
export const themePath = new RegExp("^/cars/themes/(" + themeSlugs.join("|") + ")/?$");
export const themeCatalogPath = new RegExp("^/cars/themes/(" + themeSlugs.join("|") + ")/catalog\\.json$");
