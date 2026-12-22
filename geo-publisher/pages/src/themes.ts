export const themeSlugs = ["first-car", "weekend-suv", "family-carnival", "work-porter"] as const;
export const themePath = new RegExp("^/cars/themes/(" + themeSlugs.join("|") + ")/?$");
export const themeCatalogPath = new RegExp("^/cars/themes/(" + themeSlugs.join("|") + ")/catalog\\.json$");
