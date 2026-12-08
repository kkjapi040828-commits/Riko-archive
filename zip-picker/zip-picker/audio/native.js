// 연결 프로그램(native_host.py)과 주고받는 창구. 크롬 네이티브 메시징을 한 곳에 모아 둔다.
// 연결 프로그램이 설치되어 있지 않으면 크롬이 바로 연결을 끊어서 status가 "missing"이 된다.
(function (root) {
  "use strict";

  const HOST = "com.audiosniffer.downloader";
  let port = null;
  let status = "unknown"; // unknown | checking | ok | missing | lost
  let info = null; // hello 답 {version, tool, defaultOutdir, python}
  let helloWait = null; // 확인 중인 hello를 기다리는 함수들
  const listeners = new Set();

  function fire(m) {
    listeners.forEach((fn) => {
      try {
        fn(m);
      } catch (e) {}
    });
  }
  function settleHello(ok, reason) {
    const w = helloWait;
    helloWait = null;
    if (w) w.forEach((r) => r({ ok, info, reason }));
  }
  function connect() {
    if (port) return true;
    let p;
    try {
      p = chrome.runtime.connectNative(HOST);
    } catch (e) {
      port = null;
      status = "missing";
      return false;
    }
    port = p; // 아래 리스너들은 '이 연결(p)'의 것만 처리한다 (새 연결을 옛 연결의 끊김이 지우지 않게)
    p.onMessage.addListener((m) => {
      if (port !== p) return;
      if (m && m.type === "hello") {
        info = m;
        status = m.ok ? "ok" : "missing";
        settleHello(!!m.ok, "");
      }
      fire(m);
    });
    p.onDisconnect.addListener(() => {
      const msg = chrome.runtime.lastError ? chrome.runtime.lastError.message : "";
      if (port !== p) return; // 이미 새 연결로 바뀌었으면 옛 연결의 끊김은 무시한다
      port = null;
      const wasOk = status === "ok";
      status = wasOk ? "lost" : "missing";
      settleHello(false, msg);
      fire({ type: "disconnect", message: msg, wasOk });
    });
    return true;
  }
  // 연결 프로그램이 있는지 확인한다. 반환: {ok, info, reason}
  function hello() {
    return new Promise((resolve) => {
      if (status === "ok" && port) return resolve({ ok: true, info });
      status = "checking";
      if (!helloWait) helloWait = [];
      helloWait.push(resolve);
      if (!connect()) return settleHello(false, "연결할 수 없어요");
      try {
        port.postMessage({ type: "hello" });
      } catch (e) {
        settleHello(false, String(e));
      }
      setTimeout(() => {
        if (helloWait && helloWait.includes(resolve)) settleHello(false, "응답이 없어요");
      }, 5000);
    });
  }
  function send(m) {
    if (!port) return false;
    try {
      port.postMessage(m);
      return true;
    } catch (e) {
      return false;
    }
  }
  function reset() {
    const old = port;
    port = null; // 먼저 비운다 (옛 연결의 onDisconnect 가 새 연결을 지우지 않게)
    if (old) {
      try {
        old.disconnect();
      } catch (e) {}
    }
    status = "unknown";
    info = null;
  }

  root.NativeDL = {
    HOST,
    hello,
    reset,
    start: (m) => send(Object.assign({ type: "start" }, m)),
    cancel: (id) => send({ type: "cancel", id }),
    open: (path, id) => send({ type: "open", path, id }),
    finish: (m) => send(Object.assign({ type: "finish" }, m)),
    onMessage: (fn) => listeners.add(fn),
    get status() {
      return status;
    },
    get info() {
      return info;
    },
  };
})(typeof self !== "undefined" ? self : this);
