// A tab reference only. Never put the source URL, inventory or account in history.
chrome.action.onClicked.addListener(tab => {
  const supported = /^https:\/\/(www\.)?carmodoo\.co\.kr\//.test(tab.url || "");
  chrome.tabs.create({ url: chrome.runtime.getURL("review.html#" + (supported ? tab.id : "start")) });
});
