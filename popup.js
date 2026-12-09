import { discoverCourse, loadPrintData, parseCourseUrl, pdfFilename, zipFilename } from "./site.mjs";
import { CoursePrinter } from "./printer.mjs";
import { makeZip } from "./archive.mjs";
import { exportReport, renderCourseware } from "./exporter.mjs";

const el = id => document.getElementById(id);
const sourceId = Number(new URLSearchParams(location.search).get("source"));
const rows = new Map();
const transfers = new Map();
let course;
let controller;
let loading = false;
let archive;
let retryItems = [];

function status(message, mode = "ready") {
  if (el("status").textContent !== message) el("status").textContent = message;
  el("status").classList.toggle("error", mode === "error");
  el("indicator").dataset.mode = mode;
}

function controls() {
  const busy = loading || Boolean(controller);
  const selected = [...rows.values()].filter(row => row.box.checked);
  const count = selected.length;
  const pages = selected.reduce((sum, row) => sum + (row.item.expectedPages || 0), 0);
  const known = selected.filter(row => row.item.expectedPages).length;
  el("selected").textContent = String(count);
  el("selectionPages").textContent = known && count === known ? "共 " + pages + " 页 · 每份一个 PDF"
    : known ? "已知 " + pages + " 页 · 其余导出时核对" : "每份课件保存为独立 PDF";
  el("all").checked = rows.size > 0 && count === rows.size;
  el("all").indeterminate = count > 0 && count < rows.size;
  el("selection").hidden = !rows.size;
  el("all").disabled = busy;
  el("refresh").disabled = busy;
  el("download").disabled = busy || !count;
  el("stop").hidden = !controller;
  el("stop").disabled = Boolean(controller?.signal.aborted);
  el("retry").hidden = busy || !retryItems.length;
  el("retry").textContent = "重试未导出的 " + retryItems.length + " 份";
  for (const { box } of rows.values()) box.disabled = busy;
}

function setRow(item, state, message) {
  const row = rows.get(item.key);
  row.node.dataset.state = state;
  row.note.textContent = message;
}

function buildRows() {
  const items = document.createDocumentFragment();
  for (const item of course.items) {
    const node = document.createElement("li");
    const label = document.createElement("label");
    label.className = "lesson";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = true;
    box.addEventListener("change", controls);
    const title = document.createElement("span");
    title.className = "lesson-text";
    title.textContent = item.title;
    const note = document.createElement("span");
    note.className = "row-status";
    note.textContent = item.expectedPages ? item.expectedPages + " 页" : "页数待核对";
    label.append(box, title, note);
    node.append(label);
    items.append(node);
    rows.set(item.key, { item, node, note, box });
  }
  el("items").replaceChildren(items);
}

async function readList() {
  if (controller || loading) return;
  loading = true;
  retryItems = [];
  rows.clear();
  el("items").replaceChildren();
  el("empty").hidden = true;
  el("progress").hidden = true;
  el("meter").textContent = "";
  el("listInfo").textContent = "正在读取「未完成」列表";
  controls();
  status("正在读取课程的「未完成」列表…", "busy");
  try {
    course = await discoverCourse(sourceId);
    el("course").textContent = course.title;
    buildRows();
    el("listInfo").textContent = "未完成列表 · " + rows.size + " 份课件" +
      (course.unavailable ? " · " + course.unavailable + " 份不可用" : "");
    el("empty").hidden = rows.size > 0;
    status(rows.size ? "已就绪。选择课件后即可开始导出。" : "当前列表没有可导出的课件。");
  } catch (error) {
    course = null;
    el("course").textContent = "读取课程失败";
    el("listInfo").textContent = "请检查课程页后重新读取";
    status(error.message, "error");
  } finally {
    loading = false;
    controls();
  }
}

function updateDownload(file, state) {
  if (state !== "interrupted" && state !== "complete") return;
  file.terminal = true;
  transfers.delete(file.id);
  if (file !== archive) URL.revokeObjectURL(file.url);
  else el("downloadState").textContent = state === "complete" ? "已保存 · " + file.name : "下载中断，可点击上方链接再次保存。";
}

chrome.downloads.onChanged.addListener(change => {
  const file = transfers.get(change.id);
  if (file) updateDownload(file, change.state?.current);
});

async function offerArchive(blob, count) {
  if (archive?.terminal) URL.revokeObjectURL(archive.url);
  const file = { name: zipFilename(course.title, count), url: URL.createObjectURL(blob), terminal: false };
  archive = file;
  el("save").href = file.url;
  el("save").download = file.name;
  el("archive").hidden = false;
  el("downloadState").textContent = "正在保存 · " + file.name;
  try {
    const id = await chrome.downloads.download({
      url: file.url, filename: "雨课堂课件/" + file.name, conflictAction: "uniquify", saveAs: false
    });
    if (!Number.isInteger(id)) throw new Error("下载任务未创建");
    file.id = id;
    transfers.set(id, file);
    const [entry] = await chrome.downloads.search({ id });
    updateDownload(file, entry?.state);
  } catch {
    if (!file.id) file.terminal = true;
    if (file === archive) el("downloadState").textContent = "ZIP 已生成，可点击上方链接保存。";
    else if (file.terminal) URL.revokeObjectURL(file.url);
  }
}

async function exportSelected() {
  if (!course || controller || loading) return;
  const selected = course.items.filter(item => rows.get(item.key).box.checked);
  if (!selected.length) return;
  controller = new AbortController();
  const { signal } = controller;
  const entries = [];
  const outcomes = selected.map(item => ({ title: item.title, state: "queued" }));
  let batchError = "";
  let printer;
  retryItems = [];
  el("archive").hidden = true;
  const bar = el("progress");
  bar.max = selected.length;
  bar.value = 0;
  bar.hidden = false;
  el("meter").textContent = "0 / " + selected.length;
  controls();
  for (const item of selected) setRow(item, "queued", "等待导出");
  try {
    printer = new CoursePrinter(course.origin, await chrome.tabs.getCurrent(), controller);
    status("正在准备雨课堂打印页…", "busy");
    await printer.open();
    for (const [index, item] of selected.entries()) {
      signal.throwIfAborted();
      const outcome = outcomes[index];
      const stage = message => {
        setRow(item, "active", message);
        status("第 " + (index + 1) + " / " + selected.length + " 份 · " + item.title + " · " + message, "busy");
      };
      try {
        const result = await renderCourseware(printer, () => loadPrintData(sourceId, course, item), stage, signal);
        entries.push({ name: pdfFilename(item), blob: result.pdf });
        outcome.state = "done";
        outcome.fallbackPages = result.fallbackPages;
        const restored = result.fallbackPages?.length;
        setRow(item, restored ? "warning" : "done", "已生成 · " + result.pages + " 页" +
          (restored ? " · 第 " + result.fallbackPages.join("、") + " 页使用整页预览" : ""));
      } catch (error) {
        if (signal.aborted) break;
        outcome.state = "failed";
        outcome.message = error.message;
        setRow(item, "failed", error.message);
        const source = await chrome.tabs.get(sourceId).catch(() => null);
        const active = parseCourseUrl(source?.url);
        if (active?.origin !== course.origin || active?.classroomId !== course.classroomId) {
          throw new Error("原课程标签页已关闭或切换。");
        }
        if (/后台打印页已(关闭|切换)|printtopdf.*(not available|not implemented|wasn't found)|printing is not available/i.test(error.message)) throw error;
      } finally {
        if (outcome.state !== "queued") {
          bar.value = index + 1;
          el("meter").textContent = bar.value + " / " + selected.length;
        }
      }
    }
  } catch (error) {
    if (!signal.aborted) batchError = error.message;
  } finally {
    if (printer) await printer.close().catch(() => {});
  }
  try {
    for (const [index, item] of selected.entries()) {
      if (outcomes[index].state === "queued") setRow(item, "queued", "未处理");
    }
    if (entries.length) {
      status("正在打包 " + entries.length + " 份 PDF…", "busy");
      el("stop").disabled = true;
      const report = exportReport(outcomes);
      const files = report ? [...entries, { name: "导出说明.txt", blob: report }] : entries;
      const zip = await makeZip(files);
      void offerArchive(zip, entries.length);
    }
    retryItems = selected.filter((item, index) => outcomes[index].state !== "done");
    selected.forEach((item, index) => { rows.get(item.key).box.checked = outcomes[index].state !== "done"; });
    const failures = outcomes.filter(row => row.state === "failed").length;
    const pending = retryItems.length - failures;
    const restored = outcomes.filter(row => row.fallbackPages?.length).length;
    status((batchError ? batchError + " " : signal.aborted ? "已停止。 " : "") +
      "已打包 " + entries.length + " / " + selected.length + " 份" + (failures ? "，" + failures + " 份失败" : "") +
      (pending ? "，" + pending + " 份未处理" : "") + "。" + (restored ? "有 " + restored + " 份使用整页预览，页码见 ZIP 内的导出说明。" : ""),
      failures || batchError ? "error" : "ready");
  } catch (error) {
    retryItems = selected;
    if (archive) el("archive").hidden = false;
    status("打包失败。" + error.message, "error");
  } finally {
    if (!entries.length && archive) el("archive").hidden = false;
    controller = null;
    controls();
  }
}

el("all").addEventListener("change", () => {
  for (const row of rows.values()) row.box.checked = el("all").checked;
  controls();
});
el("retry").addEventListener("click", () => {
  const keys = new Set(retryItems.map(item => item.key));
  for (const row of rows.values()) row.box.checked = keys.has(row.item.key);
  void exportSelected();
});
el("refresh").addEventListener("click", readList);
el("download").addEventListener("click", exportSelected);
el("stop").addEventListener("click", () => {
  controller?.abort();
  el("stop").disabled = true;
  status("正在停止并保留已生成的课件…", "busy");
});
el("version").textContent = "v" + chrome.runtime.getManifest().version;
await readList();
