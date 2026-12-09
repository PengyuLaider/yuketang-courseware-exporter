import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { inspectSlides, restoreSlideCovers } from "../preview.mjs";
import { CoursePrinter, PreviewLoadError } from "../printer.mjs";
import { CourseResourceError, listCourseware, loadPrintData, makePrintData, parseCourseUrl, pdfFilename } from "../site.mjs";
import { exportReport, renderCourseware } from "../exporter.mjs";
import { makeZip, readPdfPageCount } from "../archive.mjs";

const base = "https://www.yuketang.cn";
const deck = {Title: "示例", Width: 1600, Height: 900, Slides: [{}, {}]};
const course = parseCourseUrl(base + "/v2/web/studentLog/7");
const item = {title:"示例", cardsId:"11", expectedPages:2};

function fixture(pages, options = {}) {
  let time = 0;
  const bodies = pages.map(images => ({
    style: {backgroundImage:""}, dataset:{}, images,
    querySelectorAll(selector) { return selector === "img" ? this.images : []; },
    replaceChildren(img) { this.images = [img]; }
  }));
  const doc = {
    title: "示例", readyState: "interactive", documentElement:{dataset:{yktPrintedDeck: "t"}},
    querySelectorAll(selector) {
      assert.equal(selector, ".J_cards .print-page.mode1");
      return bodies.map(body => ({querySelector: selector => selector === ".card-item" ? body : null}));
    }
  };
  const context = vm.createContext({URL, document:doc, location:{href:base + "/web/print?ykt_batch=b&ykt_deck=t"},
    performance:{now:()=>time}, setTimeout, clearTimeout, ...options});
  return {doc, bodies, setTime(value) { time = value; },
    inspect() { return vm.runInContext("(" + inspectSlides.toString() + ")('b','t','示例')", context); },
    async restore(covers) {
      context.covers = covers;
      return [...await vm.runInContext("(" + restoreSlideCovers.toString() + ")('b','t',covers,16/9)", context)];
    }
  };
}

class Picture {
  constructor(src = "https://example.invalid/signed?test=1") {
    this.src = src;
    this.srcset = "";
    this.dataset = {};
    this.style = {};
    this.complete = false;
    this.naturalWidth = 0;
    this.naturalHeight = 0;
    this.reissued = [];
  }
  get currentSrc() { return this.src; }
  getAttribute(key) { return this[key] || null; }
  setAttribute(key, value) { this[key] = value; this.reissued.push(value); }
  decode() { return Promise.resolve(); }
  finish() { this.complete = true; this.naturalWidth = 1600; this.naturalHeight = 900; }
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test("正文已就绪即可导出，纯文字及未结束的页面 load 均可处理", () => {
  const f = fixture([[], []]);
  assert.equal(f.inspect().readyPages, 2);
  f.doc.documentElement.dataset.yktPrintedDeck = "different";
  assert.equal(f.inspect().consumed, false);
  f.doc.documentElement.dataset.yktPrintedDeck = "t";
  f.doc.title = "上一份课件";
  assert.equal(f.inspect().titleMatches, false);
});

test("激活懒加载并等待解码，延迟中的图片只影响所属页", async () => {
  const img = new Picture("");
  img.loading = "lazy";
  img.dataset.src = "https://example.invalid/late?signature=abc";
  let decoded;
  img.decode = () => new Promise(resolve => { decoded = resolve; });
  const f = fixture([[], [img]]);
  assert.deepEqual([...f.inspect().pending], [2]);
  assert.equal(img.src, img.dataset.src);
  assert.equal(img.loading, "eager");
  img.finish();
  assert.equal(f.inspect().loaded, 0);
  decoded();
  await flush();
  assert.equal(f.inspect().readyPages, 2);
});

test("临时坏图重取相同签名 URL，持续损坏只报告具体页码", async () => {
  const img = new Picture();
  img.complete = true;
  const f = fixture([[img], []]);
  f.inspect();
  for (const t of [1000, 3100, 7200]) { f.setTime(t); f.inspect(); }
  assert.deepEqual(img.reissued, [img.src, img.src]);
  const broken = f.inspect();
  assert.equal(broken.exhausted, true);
  assert.deepEqual([...broken.pending], [1]);
  img.finish();
  f.inspect();
  await flush();
  assert.equal(f.inspect().loaded, 1);
});

test("后台标签即使推迟 decode 或重建隔离环境，也能确认已可绘制的图片", () => {
  const img = new Picture();
  img.finish();
  img.decode = () => new Promise(() => {});
  for (let i = 0; i < 2; i++) {
    const f = fixture([[img]]);
    f.doc.createElement = type => {
      assert.equal(type, "canvas");
      return {getContext: () => ({drawImage(node) { assert.equal(node, img); }})};
    };
    const state = f.inspect();
    assert.equal(state.available, 1);
    assert.equal(state.loaded, 1);
    assert.equal(state.readyPages, 1);
  }
});

test("只恢复匹配尺寸的同页预览，保留其他页", async () => {
  class Cover {
    style = {};
    set src(value) {
      this.complete = true;
      this.naturalWidth = value.endsWith("icon") ? 16 : 1600;
      this.naturalHeight = 900;
      this.onload?.();
    }
  }
  const f = fixture([[], [], []], {Image:Cover});
  assert.deepEqual(await f.restore([{page:2,url:"https://example.invalid/cover"}, {page:3,url:"https://example.invalid/icon"}]), [2]);
  assert.equal(f.bodies[0].images.length, 0);
  assert.equal(f.bodies[1].images[0].alt, "第 2 页的雨课堂整页预览");
  assert.equal(f.bodies[2].images.length, 0);
  f.doc.documentElement.dataset.yktPrintedDeck = "expired";
  assert.deepEqual(await f.restore([{page:1,url:"https://example.invalid/cover"}]), []);
});

test("课程来源、所属课程、锁定状态与重复条目", () => {
  assert.equal(parseCourseUrl("https://yuketang.cn.example.org/v2/web/studentLog/7"), null);
  const path = "/v2/web/studentCards/7/11/99/ppt";
  const rows = [{name:"示例",type:7,link_url:path}, {type:7,link_url:path}, {type:7,link_url:path,is_locked:true},
    {type:7,link_url:"/v2/web/studentCards/8/13/23/ppt"}];
  const list = listCourseware({data:rows}, course, {"示例":2});
  assert.equal(list.items.length, 1);
  assert.equal(list.unavailable, 2);
  assert.equal(list.items[0].expectedPages, 2);
  assert.equal(pdfFilename({...item,title:"CON.pdf"}), "_CON.pdf");
});

test("打印未获准时不请求课件内容", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected fetch"); });
  const original = globalThis.chrome;
  t.after(() => { if (original === undefined) delete globalThis.chrome; else globalThis.chrome = original; });
  globalThis.chrome = { scripting:{ executeScript: async ({args}) => {
    calls.push(args.at(-1));
    return [{result:{value:{data:{allow_print:false}}}}];
  }}};
  await assert.rejects(loadPrintData(1, course, item), /权限/);
  assert.deepEqual(calls, ["/cards/view_permission/11/"]);
});

test("预览失败后重新取得本份的课件数据与权限，禁止打印时立即结束", async () => {
  const modes = [];
  let reads = 0;
  const printer = {render:async (data, stage, retry) => {
    modes.push([data.id, retry]);
    if (!retry) throw new PreviewLoadError("第 2 页缺图");
    return {pages:2};
  }};
  const signal = new AbortController().signal;
  const result = await renderCourseware(printer, async () => ({id:++reads}), () => {}, signal);
  assert.equal(result.pages, 2);
  assert.deepEqual(modes, [[1,false],[2,true]]);
  let attempts = 0;
  await assert.rejects(renderCourseware(printer, async () => {
    attempts++; throw new Error("权限已关闭");
  }, () => {}, signal), /权限/);
  assert.equal(attempts, 1);
  assert.throws(() => makePrintData({data:{...deck, Slides:[{}]}}, item), CourseResourceError);
  assert.throws(() => makePrintData({data:{...deck, allow_print:false}}, item), /打印权限/);
});

test("已停止任务不会读取下一份课件", async () => {
  const ctrl = new AbortController();
  ctrl.abort();
  let read = false;
  await assert.rejects(renderCourseware({}, () => { read = true; }, () => {}, ctrl.signal), {name:"AbortError"});
  assert.equal(read, false);
});

test("样式或网络继续加载时，必须连续观察到正确预览和全部页就绪", async () => {
  const printer = new CoursePrinter(base, {id:42}, new AbortController());
  printer.tab = async () => ({url:printer.url.href});
  const reports = [
    {consumed:false,titleMatches:false,pages:2, readyPages:2},
    {consumed:true,titleMatches:true,pages:1,readyPages:1,loaded:0,images:0,revision:0},
    {consumed:true,titleMatches:true,pages:2,readyPages:2,loaded:0,images:0,revision:0}
  ];
  let calls = 0;
  printer.execute = async () => reports[Math.min(calls++, 2)];
  assert.deepEqual(await printer.waitForPreview("token", deck, () => {}, false), []);
  assert.equal(calls, 4);
});

test("消耗重试次数后不能把不完整预览标记为已导出", async () => {
  const printer = new CoursePrinter(base, {id:43}, new AbortController());
  printer.tab = async () => ({url:printer.url.href});
  const data = {...deck, Slides:[{}, {Problem:{Type:"exercise"}, Cover:"https://example.invalid/icon"}]};
  printer.execute = async fn => {
    assert.equal(fn, inspectSlides);
    return {consumed:true,titleMatches:true,pages:2,readyPages:1,images:1,loaded:0,pending:[2],exhausted:true};
  };
  await assert.rejects(printer.waitForPreview("token", data, () => {}, true), /第 2 页/);
});

test("ZIP 保留独立 PDF 与恢复说明，重名文件按序编号", async () => {
  const pdf = pages => new Blob(["%PDF-1.4\n1 0 obj\n<</Type /Pages /Count " + pages + ">>\nendobj\n%%EOF\n"]);
  assert.equal(await readPdfPageCount(pdf(2)), 2);
  await assert.rejects(readPdfPageCount(new Blob(["partial"])), /不完整/);
  const note = exportReport([{title:"已恢复",state:"done",fallbackPages:[2]}, {title:"有缺图",state:"failed",message:"第 3 页缺图"}, {title:"稍后",state:"queued"}]);
  assert.match(await note.text(), /第 2 页使用雨课堂整页预览/);
  assert.match(await note.text(), /第 3 页缺图/);
  assert.match(await note.text(), /稍后.*未处理/);
  assert.equal(exportReport([{title:"完成",state:"done"}]), null);
  const zip = await makeZip([{name:"讲义.pdf",pdf:pdf(2)}, {name:"讲义.pdf",blob:pdf(3)}, {name:"导出说明.txt",blob:note}]);
  const data = Buffer.from(await zip.arrayBuffer());
  let pos = 0;
  const names = [];
  const counts = [];
  while (data.readUInt32LE(pos) === 0x04034b50) {
    const size = data.readUInt32LE(pos+18);
    const start = pos+30, end = start+data.readUInt16LE(pos+26);
    const name = data.toString("utf8",start,end);
    names.push(name);
    if (name.endsWith(".pdf")) counts.push(await readPdfPageCount(new Blob([data.subarray(end,end+size)])));
    pos = end+size;
  }
  assert.deepEqual(names, ["讲义.pdf","讲义 (2).pdf","导出说明.txt"]);
  assert.deepEqual(counts, [2,3]);
});
