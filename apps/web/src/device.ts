// The hub runs the same WebApp under a device-specific route. Direct installs stay at /.
export const deviceRoot = typeof location === "undefined" ? "" :
  location.pathname.match(/^\/devices\/[a-z0-9_-]+(?=\/)/)?.[0] ?? "";
export const deviceUrl = (url: string) => url.startsWith("/api/") ? deviceRoot + url : url;
export const deviceKey = (key: string) => deviceRoot ? deviceRoot + ":" + key : key;
