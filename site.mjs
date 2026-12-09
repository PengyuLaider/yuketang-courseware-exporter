const coursePath = /^\/v2\/web\/studentLog\/(\d+)\/?$/i;
const cardsPath = /^\/v2\/web\/studentCards\/(\d+)\/(\d+)\/(\d+)(?:\/ppt)?\/?$/i;

export class CourseResourceError extends Error {}

export function parseCourseUrl(href) {
  try {
    const url = new URL(href);
    const ids = coursePath.exec(url.pathname);
    if (url.protocol !== "https:" || url.port || !ids ||
        !/(^|\.)yuketang\.cn$/i.test(url.hostname)) return null;
    return {
      origin: url.origin,
      classroomId: ids[1],
      universityId: numericId(url.searchParams.get("university_id") || url.searchParams.get("uv_id")),
      platformId: numericId(url.searchParams.get("platform_id"))
    };
  } catch {
    return null;
  }
}

function numericId(value) {
  return /^\d+$/.test(String(value ?? "")) ? String(value) : "";
}

function responseData(body) {
  if (body == null || typeof body !== "object") throw new Error("雨课堂返回的数据格式无法识别。");
  if (body.success === false || (body.errcode != null && Number(body.errcode) !== 0)) {
    const message = String(body.errmsg || body.message || "请求未成功").slice(0, 100);
    throw new Error("雨课堂返回「" + message + "」。");
  }
  return body.data ?? body;
}

export function listCourseware(response, course, visiblePageCounts = {}) {
  const envelope = responseData(response);
  const data = envelope?.data ?? envelope;
  const rows = Array.isArray(data) ? data : data?.result ?? data?.results ?? data?.list ?? data?.items;
  if (!Array.isArray(rows)) throw new Error("无法识别「未完成」列表，请确认课程已打开并重新读取。");

  const items = [];
  const seen = new Set();
  let unavailable = 0;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const isCourseware = [7, 14].includes(Number(row.type ?? row.leaf_type ?? row.activity_type)) ||
      /^(课件|Courseware)$/i.test(row.type_name ?? row.activity_type_name ?? "");
    let link;
    if (typeof row.link_url === "string" && row.link_url.trim()) {
      try { link = new URL(row.link_url, course.origin); } catch { /* 无法打开的链接。 */ }
    }
    const ids = link?.origin === course.origin && cardsPath.exec(link.pathname);
    if (!ids || ids[1] !== course.classroomId || row.is_locked || row.locked) {
      if (isCourseware || ids) unavailable++;
      continue;
    }

    const key = ids[2] + "/" + ids[3];
    if (seen.has(key)) continue;
    seen.add(key);
    const title = String(row.name || row.title || "课件 " + ids[2]).trim();
    items.push({
      key,
      cardsId: ids[2],
      title,
      expectedPages: Number(visiblePageCounts[title]) || null
    });
  }
  return { items, unavailable };
}

function pageRequest(origin, classroomId, universityId, reference) {
  return (async () => {
    try {
      const currentPath = /^\/v2\/web\/studentLog\/(\d+)\/?$/i.exec(location.pathname);
      if (location.origin !== origin || currentPath?.[1] !== classroomId) {
        return { error: "课程标签页已切换。请回到原课程后再试。" };
      }
      const url = new URL(reference, location.origin);
      if (url.origin !== origin) return { error: "雨课堂接口地址与课程来源不一致。" };
      const headers = {
        Accept: "application/json, text/plain, */*",
        "X-Requested-With": "XMLHttpRequest",
        "classroom-id": classroomId,
        xtbz: "ykt"
      };
      const tenant = universityId || localStorage.getItem("uv_id");
      if (/^\d+$/.test(tenant || "")) {
        headers["uv-id"] = tenant;
        headers["university-id"] = tenant;
      }
      const result = await fetch(url, {
        headers,
        credentials: "same-origin",
        cache: "no-store",
        referrerPolicy: "same-origin",
        signal: AbortSignal.timeout(22000)
      });
      if (result.status === 401 || result.status === 403) {
        return { error: "雨课堂拒绝访问，请检查登录状态和课件权限。" };
      }
      if (!result.ok) return { error: "雨课堂请求失败（HTTP " + result.status + "）。",
        retryable: result.status === 408 || result.status === 429 || result.status >= 500 };
      if (new URL(result.url).origin !== origin || !/json/i.test(result.headers.get("content-type") || "")) {
        return { error: "请在当前浏览器登录雨课堂，再打开课程页。" };
      }
      return { value: await result.json() };
    } catch (error) {
      return { error: error.name === "TimeoutError" ? "雨课堂请求超时。" :
        "无法读取雨课堂数据。请确认课程页已登录且网络可用。", retryable: true };
    }
  })();
}

async function getCourseData(tabId, course, reference) {
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId },
    func: pageRequest,
    args: [course.origin, course.classroomId, course.universityId, reference]
  });
  if (!frame?.result || frame.result.error) {
    if (frame?.result?.retryable) throw new CourseResourceError(frame.result.error);
    throw new Error(frame?.result?.error || "无法访问课程标签页。");
  }
  return frame.result.value;
}

function readVisiblePageCounts() {
  const counts = Object.create(null);
  for (const row of document.querySelectorAll(".unfinished-study__item")) {
    const title = row.querySelector(".unfinished-study__item-title")?.textContent.trim();
    const status = row.querySelector(".unfinished-study__item-status")?.textContent;
    const total = /\d+\s*\/\s*(\d+)\s*(?:页|pages?)?/i.exec(status || "");
    if (title && total) counts[title] = counts[title] === undefined ? Number(total[1]) : null;
  }
  return counts;
}

export async function discoverCourse(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const course = parseCourseUrl(tab.url);
  if (!course) throw new Error("请先打开雨课堂的课程页，再点扩展图标。");
  const classroom = responseData(await getCourseData(
    tabId, course, "/v2/api/web/classrooms/" + course.classroomId + "?role=5"
  ));
  const skuId = numericId(classroom?.sku_id || classroom?.free_sku_id);
  if (!skuId) throw new Error("该课程没有可读取的「未完成」列表。");
  course.universityId = numericId(classroom.uv_id || classroom.university_id) || course.universityId;
  course.platformId = numericId(classroom.platform_id) || course.platformId;
  const query = new URLSearchParams({ client_type: "web" });
  if (course.universityId) query.set("uv_id", course.universityId);
  if (course.platformId) query.set("platform_id", course.platformId);
  const path = "/c27/online_courseware/course/classroom/" + course.classroomId + "/" + skuId + "/todo_list/?" + query;
  const [response, frames] = await Promise.all([
    getCourseData(tabId, course, path),
    chrome.scripting.executeScript({ target: { tabId }, func: readVisiblePageCounts }).catch(() => [])
  ]);
  return {
    ...course,
    title: String(classroom.course?.name || classroom.course_name || classroom.name ||
      classroom.classroom_name || classroom.title || "课程 " + course.classroomId),
    ...listCourseware(response, course, frames[0]?.result)
  };
}

function denied(value) {
  return value === false || value === 0 || value === "0" || value === "false";
}

function requireViewPermission(permissionResponse) {
  const permission = responseData(permissionResponse);
  if (!permissionResponse.data || [permission, permission.allow_view, permission.can_view,
    permission.allow_print, permission.can_print].some(denied)) {
    throw new Error("雨课堂未开放这份课件的查看或打印权限。");
  }
}

export function makePrintData(response, item) {
  const deck = responseData(response);
  if (denied(deck.allow_print) || denied(deck.can_print)) throw new Error("此课件的打印权限已关闭。");
  if (!Array.isArray(deck.Slides) || !deck.Slides.length || !deck.Slides.every(slide => slide && typeof slide === "object") ||
      !(Number(deck.Width) > 0 && Number(deck.Height) > 0)) {
    throw new CourseResourceError("雨课堂没有返回完整的可打印课件。");
  }
  if (item.expectedPages && item.expectedPages !== deck.Slides.length) {
    throw new CourseResourceError("课程列表显示 " + item.expectedPages + " 页，雨课堂返回 " + deck.Slides.length + " 页。");
  }
  return { ...deck, Title: deck.Title || item.title, printType: 2 };
}

export async function loadPrintData(tabId, course, item) {
  if (!numericId(item.cardsId)) throw new Error("课件编号无法识别。");
  const permissionResponse = await getCourseData(tabId, course, "/cards/view_permission/" + item.cardsId + "/");
  requireViewPermission(permissionResponse);
  const path = "/v2/api/web/cards/detlist/" + item.cardsId + "?classroom_id=" + course.classroomId;
  return makePrintData(await getCourseData(tabId, course, path), item);
}

function safeFileSegment(value, limit) {
  let cleaned = String(value).replace(/[\u0000-\u001f<>:"/\\|?*]/g, " ").replace(/\s+/g, " ").trim();
  cleaned = Array.from(cleaned.replace(/^[. ]+/, "")).slice(0, limit).join("").replace(/[. ]+$/, "");
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(cleaned)) cleaned = "_" + cleaned;
  return cleaned || "课件";
}

export function pdfFilename(item) {
  const title = item.title.replace(/(?:\.pptx?|\.pdf)+$/i, "");
  return safeFileSegment(title, 96) + ".pdf";
}

export function zipFilename(courseTitle, count) {
  return safeFileSegment(courseTitle, 70) + "-课件-" + count + "份.zip";
}
