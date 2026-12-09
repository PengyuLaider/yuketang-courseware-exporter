import { parseCourseUrl } from "./site.mjs";

async function openExporter(clicked) {
  let source = clicked;
  if (!parseCourseUrl(source.url)) {
    const lists = await chrome.tabs.query({
      windowId: clicked.windowId, url: "https://*.yuketang.cn/v2/web/studentLog/*"
    });
    if (lists.length === 1) source = lists[0];
  }
  const url = chrome.runtime.getURL("popup.html") + "?source=" + source.id;
  const [existing] = chrome.runtime.getContexts ? await chrome.runtime.getContexts({
    contextTypes: ["TAB"], documentUrls: [url]
  }).catch(() => []) : [];
  if (existing?.tabId >= 0) {
    await chrome.tabs.update(existing.tabId, { active: true });
  } else {
    await chrome.tabs.create({ url, windowId: source.windowId, openerTabId: source.id });
  }
}

chrome.action.onClicked.addListener(tab => void openExporter(tab));

// A task tab owns just one background preview. Close that preview if the
// user closes the task itself, including while a PDF is being generated.
chrome.tabs.onRemoved.addListener((id, info) => {
  if (info.isWindowClosing) return;
  void chrome.tabs.query({ windowId: info.windowId, url: "https://*.yuketang.cn/web/print*" })
    .then(tabs => Promise.all(tabs.filter(tab => {
      const url = new URL(tab.url);
      return url.pathname === "/web/print" && url.searchParams.get("ykt_owner") === String(id) &&
        /^[\da-f-]{36}$/i.test(url.searchParams.get("ykt_batch") || "");
    }).map(tab => chrome.tabs.remove(tab.id).catch(() => {})))).catch(() => {});
});
