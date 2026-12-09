// End-to-end test of the unpacked extension against a synthetic, offline course.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { chromium } from "playwright";
import { readPdfPageCount } from "../archive.mjs";

const root = resolve(import.meta.dirname, "..");
const profile = await mkdtemp(join(tmpdir(), "courseware-test-"));
const out = join(root, "test-results");
await mkdir(out, {recursive:true});
const sourceUrl = "https://www.yuketang.cn/v2/web/studentLog/7";
const lessons = [
  ["11","观察与提问",5], ["12","从问题到假设",3], ["13","阅读数据图表",4],
  ["14","整理实验记录",2], ["15","撰写研究摘要",6]
];
const list = lessons.map(([id,name]) => ({name,type:7,link_url:"/v2/web/studentCards/7/" + id + "/90/ppt"}));
const image = '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="#719c7c"/></svg>';
const bitmap = await readFile(join(root,"icons","48.png"));
const nativePreview = `<!doctype html><meta charset="utf-8"><style>
@page{size:240mm 135mm;margin:0}*{box-sizing:border-box}body{margin:0}
.print-page{height:134mm;break-after:page;overflow:hidden}.print-page:last-child{break-after:auto}
.card-item{width:235mm;height:122mm}.card-item img{width:50mm;height:28mm}
</style><main class="J_cards"></main><script>
const payload = localStorage.getItem("rain_print");
if (payload) {
  const deck = JSON.parse(payload);
  document.title = deck.Title;
  for (const [index,slide] of deck.Slides.entries()) {
    const page = document.createElement("section"); page.className="print-page mode1";
    const body = document.createElement("div"); body.className="card-item";
    const text = document.createElement("h2"); text.textContent = deck.Title + " / " + (index+1);
    const logo = document.createElement("img"); logo.src="/fixture/shared.png";
    body.append(text, logo);
    if (slide.asset) {
      const img = document.createElement("img"); img.loading = "lazy"; img.dataset.src = slide.asset; body.append(img);
    }
    const footer = document.createElement("small"); footer.textContent = String(index+1);
    page.append(body,footer); document.querySelector("main").append(page);
  }
  const unrelated = new Image(); unrelated.hidden=true; unrelated.src="/fixture/footer"; document.body.append(unrelated);
}
</script>`;
let repaired = false;
const reads = [];
const headed = process.env.YKT_HEADED === "1";
const profileOptions = {
  channel:"chromium", headless:!headed, viewport:{width:1140,height:790}, deviceScaleFactor:1,
  ignoreDefaultArgs:["--disable-background-timer-throttling","--disable-renderer-backgrounding","--disable-backgrounding-occluded-windows"],
  args:["--disable-extensions-except=" + root, "--load-extension=" + root]
};
const context = await chromium.launchPersistentContext(profile, profileOptions);
let ui;
const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
try {
  await context.route(/^https:\/\/www\.yuketang\.cn\//, async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const html = body => route.fulfill({contentType:"text/html; charset=utf-8", body});
    const json = data => route.fulfill({json:{data}});
    if (path === "/v2/web/studentLog/7") {
      return html('<meta charset="utf-8">' + lessons.map(([,title,pages]) =>
        '<div class="unfinished-study__item"><span class="unfinished-study__item-title">' + title +
        '</span><span class="unfinished-study__item-status">0/' + pages + '页</span></div>').join(""));
    }
    if (path === "/v2/api/web/classrooms/7") return json({sku_id:9, course:{name:"科学写作工作坊"}});
    if (path.endsWith("/todo_list/")) return json(list);
    if (path.startsWith("/cards/view_permission/")) return json({allow_view:true,allow_print:true});
    if (path.startsWith("/v2/api/web/cards/detlist/")) {
      const id = path.split("/").pop();
      reads.push(id);
      const [,Title,pages] = lessons.find(row => row[0] === id);
      const Slides = Array.from({length:pages}, (_,i) => {
        if (id === "11" && i === 1) return {asset:"/fixture/delayed.svg"};
        if (id === "12" && i === 1) return {asset:"/fixture/repairable.svg"};
        if (id === "14" && i === 0) return {asset:"/fixture/broken.svg",Cover:"/fixture/cover.svg"};
        return {};
      });
      return json({Width:1600,Height:900,Title,Slides});
    }
    if (path === "/web/print") return html(nativePreview);
    if (path === "/fixture/shared.png") return route.fulfill({contentType:"image/png",body:bitmap});
    if (path === "/fixture/delayed.svg") await delay(850);
    if (path === "/fixture/footer") {
      await delay(9000);
      return route.fulfill({status:404, body:""}).catch(()=>{});
    }
    if (path === "/fixture/broken.svg" || (!repaired && path === "/fixture/repairable.svg")) {
      return route.fulfill({status:404,body:"missing",headers:{"cache-control":"no-store"}});
    }
    if (path.startsWith("/fixture/")) return route.fulfill({contentType:"image/svg+xml",body:image});
    return route.fulfill({status:404,body:""});
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const source = await context.newPage();
  await source.goto(sourceUrl);
  const sourceId = await worker.evaluate(async url => (await chrome.tabs.query({url}))[0].id, sourceUrl);
  ui = await context.newPage();
  await ui.goto(new URL("/popup.html?source=" + sourceId, worker.url()).href);
  await ui.bringToFront();
  await ui.waitForSelector("#download:not([disabled])");
  assert.equal(await ui.locator("#items li").count(), lessons.length);
  // Capture the gallery once. The Xvfb run exercises a visible task tab and
  // a background print tab, independent of X11's screenshot compositor.
  if (!headed) await ui.screenshot({path:join(out,"dashboard.png")});
  await ui.setViewportSize({width:375,height:800});
  assert.equal(await ui.evaluate(()=>document.documentElement.scrollWidth <= innerWidth), true);
  if (!headed) await ui.screenshot({path:join(out,"mobile.png"),fullPage:true});
  await ui.setViewportSize({width:1140,height:790});
  await ui.locator("#download").click();

  async function files(expected) {
    await ui.waitForFunction(()=>document.querySelector("#status").textContent.includes("已打包"),
      null, {timeout:150000,polling:250});
    assert.ok((await ui.locator("#status").innerText()).includes(expected), expected);
    const bytes = await ui.evaluate(async () => {
      const r = await fetch(document.querySelector("#save").href);
      return [...new Uint8Array(await r.arrayBuffer())];
    });
    const buffer = Buffer.from(bytes);
    const result = new Map();
    let pos = 0;
    while (buffer.readUInt32LE(pos) === 0x04034b50) {
      const head = pos+30;
      const end = head + buffer.readUInt16LE(pos+26);
      const name = buffer.toString("utf8",head,end);
      const size = buffer.readUInt32LE(pos+18);
      result.set(name, new Blob([buffer.subarray(end,end+size)]));
      pos = end+size;
    }
    return result;
  }
  const batch = await files("已打包 4 / 5 份");
  for (const [id,title,pages] of lessons) {
    if (id === "12") assert.equal(batch.has(title+".pdf"), false);
    else assert.equal(await readPdfPageCount(batch.get(title+".pdf")),pages);
  }
  assert.equal(batch.size,5);
  const report = await batch.get("导出说明.txt").text();
  assert.match(report,/从问题到假设.*第 2 页/);
  assert.match(report,/整理实验记录.*第 1 页使用雨课堂整页预览/);
  assert.deepEqual(reads,["11","12","12","13","14","14","15"]);
  if (!headed) await ui.screenshot({path:join(out,"results.png")});
  repaired = true;
  await ui.locator("#retry").click();
  const retry = await files("已打包 1 / 1 份");
  assert.equal(retry.size,1);
  assert.equal(await readPdfPageCount(retry.get("从问题到假设.pdf")),3);
  assert.deepEqual(reads.slice(7),["12"]);
  console.log("PASS · five synthetic decks, recovered cover, partial ZIP, targeted retry and responsive UI");
} catch (error) {
  if (ui) {
    console.error(await ui.locator("body").innerText().catch(()=>""));
    await ui.screenshot({path:join(out,"failure.png")}).catch(()=>{});
  }
  throw error;
} finally {
  await context.close();
  await rm(profile,{recursive:true,force:true});
}
