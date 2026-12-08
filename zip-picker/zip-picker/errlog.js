// 오류 기록 (ZIP 화면·음성 수집 화면·백그라운드 공용). chrome.storage.local에 남아서 브라우저를 껐다 켜도 보인다.
// 사용자가 복사해서 공유하므로 주소의 ? 뒤와 로그인 토큰은 저장하기 전에 지운다.
(function (root) {
  "use strict";

  const KEY = "errlog";
  const MAX = 200;
  const SAME_WITHIN = 20; // 최근 이 줄 수 안에 같은 오류가 있으면 줄을 늘리지 않고 횟수만 올린다
  let src = "";
  let chain = Promise.resolve();

  function clean(s) {
    return String(s === undefined || s === null ? "" : s)
      .replace(/((?:https?|wss?):\/\/[^\s?#"'<>)]+)[?#][^\s"'<>)]*/gi, "$1")
      .replace(/\?[\w.%~-]+=[^\s"'<>)]*/g, "")
      .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 …")
      .replace(/\beyJ[\w-]+\.[\w-]+(\.[\w-]+)?/g, "…")
      .replace(/\b(authorization|cookie|access_token|refresh_token|token|api[_-]?key|signature|password)(["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi, "$1$2…")
      .slice(0, 500);
  }

  // 화면 두 개와 백그라운드가 같이 쓰므로, 읽고-쓰기가 겹치지 않게 웹 락으로 줄을 세운다
  function locked(fn) {
    if (root.navigator && root.navigator.locks) return root.navigator.locks.request(KEY, fn);
    const p = chain.then(fn);
    chain = p.catch(() => {});
    return p;
  }

  function add(msg, from) {
    const m = clean(msg).trim();
    if (!m) return Promise.resolve();
    const s = from || src;
    return locked(async () => {
      const list = (await chrome.storage.local.get(KEY))[KEY] || [];
      let n = 1;
      for (let i = list.length - 1; i >= Math.max(0, list.length - SAME_WITHIN); i--) {
        if (list[i].m === m && list[i].s === s) {
          n = (list[i].n || 1) + 1;
          list.splice(i, 1);
          break;
        }
      }
      list.push({ t: Date.now(), s, m, n });
      await chrome.storage.local.set({ [KEY]: list.slice(-MAX) });
    }).catch(() => {}); // 기록에 실패해도 받기를 방해하지 않는다 (여기서 다시 기록하면 끝없이 돈다)
  }

  async function list() {
    return (await chrome.storage.local.get(KEY))[KEY] || [];
  }
  function clear() {
    return locked(() => chrome.storage.local.set({ [KEY]: [] }));
  }
  // 최신 것이 위
  function format(items) {
    const pad = (n) => String(n).padStart(2, "0");
    return items
      .slice()
      .reverse()
      .map((x) => {
        const d = new Date(x.t);
        return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()) + " [" + x.s + "] " + x.m + (x.n > 1 ? " (" + x.n + "번)" : "");
      })
      .join("\n");
  }

  // 이 화면(또는 서비스 워커)에서 잡히지 않은 오류도 기록한다
  function init(name) {
    src = name;
    root.addEventListener("error", (e) => {
      const at = e.filename ? " (" + String(e.filename).split("/").pop() + ":" + e.lineno + ")" : "";
      add("잡히지 않은 오류: " + ((e.error && e.error.message) || e.message || "알 수 없음") + at);
    });
    root.addEventListener("unhandledrejection", (e) => {
      const r = e.reason;
      add("잡히지 않은 오류: " + ((r && (r.name && r.name !== "Error" ? r.name + " " : "") + (r.message || "")) || String(r)));
    });
  }

  const api = { init, add, list, clear, format, clean, MAX };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ErrLog = api;
})(typeof self !== "undefined" ? self : this);
