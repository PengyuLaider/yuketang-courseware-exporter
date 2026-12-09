import { readPdfPageCount } from "./archive.mjs";
import { inspectSlides, restoreSlideCovers } from "./preview.mjs";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function deadline(promise, ms, message) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  })]).finally(() => clearTimeout(timer));
}

// Both functions run only in the print tab. window.name survives same-origin
// navigation and is cleared by print-input.js before the lesson is rendered.
function stageDeck(batch, token, data) {
  const url = new URL(location.href);
  if (url.pathname !== "/web/print" || url.searchParams.get("ykt_batch") !== batch) return false;
  window.name = "yuketang-pdf:" + token + "\n" + JSON.stringify(data);
  return true;
}

export class PreviewLoadError extends Error {}

function coverCandidates(data, pending, origin) {
  const candidates = [];
  for (const page of pending) {
    const slide = data.Slides[page - 1];
    if (!slide?.Cover || slide.Problem?.Type) continue;
    try {
      const url = new URL(slide.Cover, origin);
      if (["http:", "https:"].includes(url.protocol) || /^data:image\//i.test(url.href)) {
        candidates.push({ page, url: url.href });
      }
    } catch { /* Only use a cover supplied for this specific slide. */ }
  }
  return candidates;
}

function decodeBase64(data) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(data);
  const text = atob(data);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

export class CoursePrinter {
  constructor(origin, owner, controller) {
    this.owner = owner;
    this.controller = controller;
    this.batch = crypto.randomUUID();
    this.url = new URL("/web/print", origin);
    this.url.searchParams.set("ykt_owner", String(owner.id));
    this.url.searchParams.set("ykt_batch", this.batch);
    this.onReplaced = (added, removed) => {
      if (removed === this.tabId) {
        this.tabId = added;
        this.attached = false;
      }
    };
    this.onDetach = (target, reason) => {
      if (target.tabId !== this.tabId) return;
      this.attached = false;
      if (reason === "canceled_by_user") this.controller.abort();
    };
  }

  owns(href) {
    if (!href) return false;
    const url = new URL(href);
    return url.origin === this.url.origin && url.pathname === this.url.pathname &&
      url.searchParams.get("ykt_batch") === this.batch;
  }

  async open() {
    this.controller.signal.throwIfAborted();
    chrome.tabs.onReplaced.addListener(this.onReplaced);
    chrome.debugger.onDetach.addListener(this.onDetach);
    const tab = await chrome.tabs.create({
      windowId: this.owner.windowId, openerTabId: this.owner.id, active: false, url: this.url.href
    });
    this.tabId = tab.id;
    const until = Date.now() + 30000;
    do {
      this.controller.signal.throwIfAborted();
      const current = await this.tab();
      if (this.owns(current.url)) return;
      await delay(150);
    } while (Date.now() < until);
    throw new Error("雨课堂打印页加载超时，请检查课程登录和网络。");
  }

  async tab() {
    let tab = await chrome.tabs.get(this.tabId).catch(() => null);
    if (!tab) {
      const candidates = await chrome.tabs.query({
        windowId: this.owner.windowId, url: this.url.origin + "/web/print*"
      });
      tab = candidates.find(t => this.owns(t.url) || this.owns(t.pendingUrl));
      if (!tab) throw new Error("本批次的后台打印页已关闭。");
      this.tabId = tab.id;
      this.attached = false;
    }
    return tab;
  }

  async execute(func, args, world = "ISOLATED") {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: this.tabId }, world, injectImmediately: true, func, args
    });
    return frame?.result;
  }

  async waitForPreview(token, data, stage, allowCovers) {
    const total = data.Slides.length;
    const hardEnd = Date.now() + 240000;
    let idleEnd = Date.now() + 30000;
    let progress = "";
    let stable = "";
    let fallbackPages = [];
    let last;
    while (Date.now() < hardEnd) {
      this.controller.signal.throwIfAborted();
      const current = await this.tab();
      if (!this.owns(current.url) && !this.owns(current.pendingUrl)) throw new Error("后台打印页已切换。");
      try {
        last = await this.execute(inspectSlides, [this.batch, token, data.Title]);
      } catch (error) {
        if (!/frame|context|navigat|No tab with given id/i.test(error.message)) throw error;
        last = null;
      }
      const correct = last?.consumed && last.titleMatches;
      if (correct) {
        const signature = [last.pages, last.readyPages, last.available, last.loaded, last.images, last.revision].join("/");
        if (progress !== signature) {
          progress = signature;
          idleEnd = Date.now() + 30000;
          stage("已就绪 " + last.readyPages + "/" + total + " 页 · 图片 " + last.loaded + "/" + last.images);
        }
        if (last.pages === total && last.readyPages === total) {
          if (stable === signature) return fallbackPages;
          stable = signature;
        } else stable = "";
      } else stable = "";
      if (Date.now() >= idleEnd || (correct && last.exhausted)) {
        if (allowCovers && correct && last.pages === total && last.pending.length) {
          allowCovers = false;
          const covers = coverCandidates(data, last.pending, this.url.origin);
          if (covers.length) {
            stage("正在恢复第 " + last.pending.slice(0, 6).join("、") + " 页的整页预览");
            fallbackPages = await this.execute(restoreSlideCovers, [this.batch, token, covers, data.Width / data.Height]);
            if (fallbackPages?.length) {
              idleEnd = Date.now() + 6000;
              continue;
            }
          }
        }
        break;
      }
      await delay(400);
    }
    const pending = last?.pending || [];
    if (pending.length) {
      throw new PreviewLoadError("第 " + pending.slice(0, 10).join("、") +
        (pending.length > 10 ? " 等 " + pending.length : "") + " 页仍缺少可打印内容。" +
        (last.images ? "图片已到达 " + last.available + "/" + last.images + "，可绘制 " + last.loaded + " 张。" : ""));
    }
    if (last && (!last.consumed || !last.titleMatches)) throw new PreviewLoadError("打印页尚未切换到本份课件。");
    throw new PreviewLoadError("已排版 " + (last?.pages || 0) + "/" + total + " 页，预览尚未完整。");
  }

  command(method, params, ms = 20000) {
    return deadline(chrome.debugger.sendCommand({ tabId: this.tabId }, method, params),
      ms, "浏览器后台打印超时（" + method + "）。");
  }

  async attach() {
    if (this.attached) return;
    await deadline(chrome.debugger.attach({ tabId: this.tabId }, "1.3"), 15000, "连接后台打印页超时。");
    this.attached = true;
  }

  async render(data, stage, retry = false) {
    this.controller.signal.throwIfAborted();
    const current = await this.tab();
    if (!this.owns(current.url)) throw new Error("后台打印页已切换。");
    const token = crypto.randomUUID();
    if (retry) {
      await this.attach();
      await this.command("Network.setCacheDisabled", { cacheDisabled: true });
    }
    let fallbackPages;
    try {
      if (!await this.execute(stageDeck, [this.batch, token, data], "MAIN")) throw new Error("无法准备本份课件。");
      this.url.searchParams.set("ykt_deck", token);
      await chrome.tabs.update(this.tabId, { url: this.url.href });
      fallbackPages = await this.waitForPreview(token, data, stage, retry);
    } finally {
      if (retry && this.attached) await this.command("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => {});
    }
    this.controller.signal.throwIfAborted();
    stage("生成 PDF");
    await this.attach();
    const { stream } = await this.command("Page.printToPDF", {
      landscape: Number(data.Width) > Number(data.Height), preferCSSPageSize: true,
      printBackground: true, displayHeaderFooter: false, generateTaggedPDF: false,
      marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0,
      transferMode: "ReturnAsStream"
    }, 90000);
    if (!stream) throw new Error("浏览器未返回 PDF。");
    const chunks = [];
    try {
      while (true) {
        this.controller.signal.throwIfAborted();
        const part = await this.command("IO.read", { handle: stream, size: 768 * 1024 });
        if (part.data) {
          if (!part.base64Encoded) throw new Error("PDF 数据格式异常。");
          chunks.push(decodeBase64(part.data));
        }
        if (part.eof) break;
        if (!part.data) throw new Error("PDF 数据流不完整。");
      }
    } finally {
      await this.command("IO.close", { handle: stream }).catch(() => {});
    }
    const pdf = new Blob(chunks, { type: "application/pdf" });
    const pages = await readPdfPageCount(pdf);
    if (pages !== data.Slides.length) throw new PreviewLoadError("PDF 实际 " + pages + " 页，课件为 " + data.Slides.length + " 页。");
    return { pdf, pages, fallbackPages };
  }

  async close() {
    chrome.tabs.onReplaced.removeListener(this.onReplaced);
    chrome.debugger.onDetach.removeListener(this.onDetach);
    if (!this.tabId) return;
    if (this.attached) await chrome.debugger.detach({ tabId: this.tabId }).catch(() => {});
    const current = await this.tab().catch(() => null);
    if (current && (this.owns(current.url) || this.owns(current.pendingUrl))) {
      await chrome.tabs.remove(current.id).catch(() => {});
    }
  }
}
