import { CourseResourceError } from "./site.mjs";
import { PreviewLoadError } from "./printer.mjs";

// Retry just this deck, with fresh permission, metadata and signed asset URLs.
export async function renderCourseware(printer, fetchDeck, stage, signal) {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    try {
      stage(attempt ? "重新读取课件并恢复缺页" : "读取课件");
      const data = await fetchDeck();
      signal.throwIfAborted();
      stage("等待正文排版和图片");
      return await printer.render(data, stage, attempt > 0);
    } catch (error) {
      signal.throwIfAborted();
      if (attempt || !(error instanceof CourseResourceError || error instanceof PreviewLoadError)) throw error;
    }
  }
}

export function exportReport(outcomes) {
  const notes = [];
  for (const { title, state, message, fallbackPages } of outcomes) {
    if (fallbackPages?.length) notes.push(title + " ｜ 第 " + fallbackPages.join("、") + " 页使用雨课堂整页预览，清晰度取决于原图。");
    else if (state === "failed") notes.push(title + " ｜ 导出失败。" + message);
    else if (state !== "done") notes.push(title + " ｜ 未处理。");
  }
  return notes.length ? new Blob(["\uFEFF雨课堂课件导出记录\r\n\r\n" + notes.join("\r\n") + "\r\n"], {type:"text/plain;charset=utf-8"}) : null;
}
