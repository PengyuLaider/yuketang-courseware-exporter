// The official renderer reads rain_print once on startup. Give this one
// isolated print document its own input, then immediately restore getItem.
(() => {
  const url = new URL(location.href);
  const token = url.searchParams.get("ykt_deck");
  if (window !== top || url.pathname !== "/web/print" ||
      !/^[\da-f-]{36}$/i.test(token || "") || !url.searchParams.has("ykt_batch")) return;
  const prefix = "yuketang-pdf:" + token + "\n";
  if (!window.name.startsWith(prefix)) return;
  const input = window.name.slice(prefix.length);
  window.name = "";
  const native = Object.getOwnPropertyDescriptor(Storage.prototype, "getItem");
  Object.defineProperty(Storage.prototype, "getItem", {
    ...native,
    value(key) {
      if (this !== window.localStorage || key !== "rain_print") return native.value.call(this, key);
      Object.defineProperty(Storage.prototype, "getItem", native);
      document.documentElement.setAttribute("data-ykt-printed-deck", token);
      return input;
    }
  });
})();
