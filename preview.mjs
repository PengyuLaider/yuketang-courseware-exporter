// These functions are serialized by chrome.scripting. Keep their helpers
// inside the function and keep image state in the extension's isolated world.
export function inspectSlides(batch, token, title) {
  const query = new URL(location.href).searchParams;
  if (query.get("ykt_batch") !== batch || query.get("ykt_deck") !== token) return null;
  const consumed = document.documentElement?.dataset.yktPrintedDeck === token;
  const pages = [...document.querySelectorAll(".J_cards .print-page.mode1")];
  const clean = value => String(value).replace(/\s+/g, " ").trim();
  const report = {
    consumed, titleMatches: clean(document.title) === clean(title), pages: pages.length,
    readyPages: 0, images: 0, available: 0, loaded: 0, retries: 0, pending: [], exhausted: false, revision: 0
  };
  if (!consumed || !report.titleMatches) return report;
  const state = globalThis.__yktSlideInspection ??= {
    records: new WeakMap(), backgrounds: new WeakMap(), revision: 0
  };
  const now = performance.now();
  let exhausted = 0;
  let waiting = 0;

  function usable(value) {
    return value && !/^(?:null|undefined|shape\.URL|#|about:blank)$/i.test(value.trim());
  }

  function inspectImage(img) {
    if (img.loading === "lazy") img.loading = "eager";
    const lazy = img.dataset.src || img.dataset.original;
    if (usable(lazy) && img.dataset.yktSrc !== lazy) {
      img.src = lazy;
      img.dataset.yktSrc = lazy;
    }
    if (img.dataset.srcset && img.srcset !== img.dataset.srcset) img.srcset = img.dataset.srcset;
    const source = img.getAttribute("src");
    const srcset = img.getAttribute("srcset");
    if (!usable(source) && !usable(srcset) && !img.currentSrc) return true;
    if (!usable(source) && !usable(srcset) && /\/(?:undefined|null)$/.test(img.currentSrc)) return true;
    const key = [source, srcset].join("\n");
    let record = state.records.get(img);
    if (!record || record.key !== key || (img.currentSrc && record.current && record.current !== img.currentSrc)) {
      record = { key, attempts: 0, retryAt: now + 900, decoded: false };
      state.records.set(img, record);
      state.revision++;
    }
    if (img.currentSrc) record.current = img.currentSrc;
    report.images++;
    if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      report.available++;
      if (!record.decoded) {
        // A background tab can defer decode() until it receives a paint.
        // Drawing a single pixel checks the native bitmap without reading or
        // exporting any cross-origin pixel data. Also works in a fresh realm.
        try {
          if (!state.paint) {
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = 1;
            state.paint = canvas.getContext("2d");
          }
          if (state.paint) {
            state.paint.drawImage(img, 0, 0, 1, 1);
            record.decoded = true;
          }
        } catch { /* Fall back to the browser's async decoder below. */ }
      }
      if (record.decoded) {
        report.loaded++;
        return true;
      }
      if (!record.decoding && !record.badDecode) {
        record.decoding = true;
        img.decode().then(() => { record.decoded = true; }, () => { record.badDecode = true; })
          .finally(() => { record.decoding = false; });
      }
    }
    waiting++;
    const broken = img.complete && (!img.naturalWidth || record.badDecode);
    if (broken && record.attempts < 2 && now >= record.retryAt) {
      record.attempts++;
      record.badDecode = false;
      record.retryAt = now + 2000 * record.attempts;
      // Reissue the original URL. Adding cache-busting query parameters can
      // invalidate signed slide images. Never switch hosts or strip a signature.
      if (srcset) img.setAttribute("srcset", srcset);
      if (usable(source)) img.setAttribute("src", source);
    }
    report.retries += record.attempts;
    if (broken && record.attempts >= 2 && now >= record.retryAt) exhausted++;
    return false;
  }

  function backgrounds(body) {
    const probes = [];
    for (const node of [body, ...body.querySelectorAll('[data-background], [style*="url("]')]) {
      if (node.tagName === "IMG") continue;
      const deferred = node.dataset.background;
      if (usable(deferred) && !node.style.backgroundImage) {
        try {
          const url = new URL(deferred, document.baseURI);
          if (["https:", "http:"].includes(url.protocol)) node.style.backgroundImage = "url(" + JSON.stringify(url.href) + ")";
        } catch { /* Keep inspecting the native slide's other resources. */ }
      }
      const value = node.style.backgroundImage;
      let cached = state.backgrounds.get(node);
      if (!cached || cached.value !== value) {
        const images = [];
        for (const match of value.matchAll(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^)'"]+))\s*\)/g)) {
          const img = new Image();
          img.src = (match[1] || match[2] || match[3]).trim();
          images.push(img);
        }
        cached = { value, images };
        state.backgrounds.set(node, cached);
      }
      probes.push(...cached.images);
    }
    return probes;
  }

  const fonts = document.fonts;
  const checkedFonts = new Map();
  function fontsReady(body) {
    if (!fonts || fonts.status !== "loading") return true;
    for (const node of body.querySelectorAll(".shape__text, .paragragh__line, .ptype")) {
      const sample = node.textContent.trim().slice(0, 48);
      if (!sample) continue;
      const css = getComputedStyle(node);
      const font = css.fontStyle + " " + css.fontWeight + " " + css.fontSize + " " + css.fontFamily;
      const key = font + sample;
      if (!checkedFonts.has(key)) checkedFonts.set(key, fonts.check(font, sample));
      if (!checkedFonts.get(key)) return false;
    }
    return true;
  }

  for (const [index, page] of pages.entries()) {
    const body = page.querySelector(".card-item");
    let ready = Boolean(body);
    if (body) {
      for (const img of [...body.querySelectorAll("img"), ...backgrounds(body)]) {
        if (!inspectImage(img)) ready = false;
      }
      if (!fontsReady(body)) ready = false;
    }
    if (ready) report.readyPages++;
    else report.pending.push(index + 1);
  }
  report.exhausted = waiting > 0 && exhausted === waiting;
  report.revision = state.revision;
  return report;
}

export async function restoreSlideCovers(batch, token, covers, aspect) {
  const query = new URL(location.href).searchParams;
  if (query.get("ykt_batch") !== batch || query.get("ykt_deck") !== token ||
      document.documentElement?.dataset.yktPrintedDeck !== token) return [];
  const pages = [...document.querySelectorAll(".J_cards .print-page.mode1")];
  const restored = [];
  // Limit additional image requests while the original deck is still open.
  const pending = covers.values();
  const deadline = Date.now() + 20000;
  async function restore() {
    for (const { page, url } of pending) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      const body = pages[page - 1]?.querySelector(".card-item");
      if (!body) continue;
      const img = new Image();
      img.alt = "第 " + page + " 页的雨课堂整页预览";
      let timer;
      try {
        await new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), Math.min(9000, remaining));
          img.onload = resolve;
          img.onerror = () => reject(new Error("image"));
          img.src = url;
          if (img.complete && img.naturalWidth > 0) resolve();
        });
        const ratio = img.naturalWidth / img.naturalHeight;
        if (Math.min(img.naturalWidth, img.naturalHeight) < 32 || Math.abs(ratio / aspect - 1) > 0.15) continue;
        img.style.cssText = "display:block;width:100%;height:100%;object-fit:contain";
        body.replaceChildren(img);
        restored.push(page);
      } catch { /* The PDF must still pass the ordinary page readiness check. */ }
      finally { clearTimeout(timer); img.onload = img.onerror = null; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, covers.length) }, restore));
  return restored.sort((a, b) => a - b);
}
