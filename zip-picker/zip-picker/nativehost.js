// 연결 프로그램(저장소의 downloader/native_host.py)과 주고받는 창구.
// m4a·aac·mp4·avi 같은 파일을 저장한 뒤 검사하고 mp3로 바꾸는 일을 맡긴다 (브라우저 안에서는 못 하는 일).
// 연결 프로그램이 설치되어 있지 않으면 크롬이 바로 연결을 끊어서 hello가 실패한다 -> 그때는 변환 없이 그대로 저장한다.
(function (root) {
  "use strict";

  const HOST = "com.audiosniffer.downloader";
  let port = null;
  let info = null; // hello 답 {version, convRoot, ...}
  let seq = 0;
  const waits = new Map(); // 요청 번호 -> {resolve, reject, types}
  const listeners = new Set();

  function fireChange() {
    listeners.forEach((fn) => {
      try {
        fn();
      } catch (e) {}
    });
  }
  function failAll(msg) {
    const all = Array.from(waits.values());
    waits.clear();
    all.forEach((w) => w.reject(new Error(msg)));
  }
  function connect() {
    if (port) return true;
    try {
      port = chrome.runtime.connectNative(HOST);
    } catch (e) {
      port = null;
      return false;
    }
    port.onMessage.addListener((m) => {
      if (!m) return;
      const w = waits.get(m.id);
      if (!w) return;
      if (m.type === "error") {
        waits.delete(m.id);
        w.reject(Object.assign(new Error(m.message || "연결 프로그램 오류"), { code: m.code }));
      } else if (w.types.includes(m.type)) {
        waits.delete(m.id);
        w.resolve(m);
      }
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      port = null;
      info = null;
      failAll("연결 프로그램과 연결이 끊겼어요");
      fireChange();
    });
    return true;
  }
  // 요청을 보내고 답을 기다린다. types: 성공으로 치는 답의 종류
  function call(msg, types, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!connect()) return reject(new Error("연결 프로그램을 찾을 수 없어요"));
      const id = ++seq;
      let t = null;
      const done = (fn) => (v) => {
        clearTimeout(t);
        fn(v);
      };
      waits.set(id, { resolve: done(resolve), reject: done(reject), types });
      if (timeoutMs) {
        t = setTimeout(() => {
          waits.delete(id);
          reject(new Error("연결 프로그램이 답하지 않아요"));
        }, timeoutMs);
      }
      try {
        port.postMessage(Object.assign({}, msg, { id }));
      } catch (e) {
        waits.delete(id);
        done(reject)(e);
      }
    });
  }
  // 연결 프로그램이 있는지 확인한다. 반환: {ok, convRoot, reason}
  async function hello() {
    try {
      const m = await call({ type: "hello" }, ["hello"], 5000);
      info = m;
      fireChange();
      return { ok: !!m.ok, convRoot: m.convRoot || "" };
    } catch (e) {
      info = null;
      if (port) {
        try {
          port.disconnect();
        } catch (x) {}
        port = null;
      }
      fireChange();
      return { ok: false, convRoot: "", reason: (e && e.message) || "" };
    }
  }
  // 윈도우 폴더 선택창을 띄운다. 반환: 고른 경로 ("" = 취소)
  async function pickDir() {
    const m = await call({ type: "pickdir" }, ["picked"]);
    if (info) info.convRoot = m.convRoot || "";
    fireChange();
    return m.path || "";
  }
  // 변환 폴더 안에 이 파일이 있는지 (저장 폴더와 같은 폴더인지 확인할 때 쓴다)
  async function exists(rel) {
    const m = await call({ type: "exists", rel }, ["exists"], 10000);
    return !!m.exists;
  }
  // 취소를 보낸 뒤 호스트가 답을 안 하면 스스로 "취소됨"으로 끝난다 (패널이 영영 잠기지 않게)
  function untilCancel(p, signal, id, graceMs) {
    if (!signal) return p;
    return new Promise((resolve, reject) => {
      let done = false;
      let timer = 0;
      const finish = (fn) => (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        fn(v);
      };
      const onAbort = () => {
        try {
          port && port.postMessage({ type: "cancel", id });
        } catch (e) {}
        timer = setTimeout(() => {
          waits.delete(id);
          finish(resolve)({ type: "cancelled" });
        }, graceMs);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      p.then(finish(resolve), finish(reject));
    });
  }
  // 변환 폴더 안의 파일(rel)을 검사하고 mp3(name)로 바꾼다. 반환: {rel, kbps, scan}. 취소되면 {cancelled: true}
  // signal이 중단되면 취소를 보내고, 답이 없으면 5초 뒤에 취소로 끝난다. 호스트 자체가 멈추면 30분에 오류로 끝난다
  async function convert(rel, name, kbps, signal) {
    const p = call({ type: "convert", rel, name, mp3: kbps }, ["converted", "cancelled"], 30 * 60 * 1000);
    const m = await untilCancel(p, signal, seq, 5000);
    return m.type === "cancelled" ? { cancelled: true } : { rel: m.rel, kbps: m.kbps, scan: m.scan };
  }

  // 저장 폴더(변환 폴더) 안에 그냥 저장한 파일들(rels)을 Defender로 검사한다. 파일은 바꾸지 않는다.
  // 반환: {total, clean, unavailable, threats:[rel…]}. signal이 중단되면 연결 프로그램에 취소를 보내고 {cancelled: true}
  async function scan(rels, signal) {
    const p = call({ type: "scan", rels, expectExists: true }, ["scanned", "cancelled"], 10 * 60 * 1000);
    const m = await untilCancel(p, signal, seq, 5000);
    return m.type === "cancelled" ? { cancelled: true } : { total: m.total, clean: m.clean, unavailable: m.unavailable, threats: m.threats || [] };
  }

  root.NativeHost = {
    hello,
    scan,
    pickDir,
    exists,
    convert,
    onChange: (fn) => listeners.add(fn),
    get info() {
      return info;
    },
  };
})(typeof self !== "undefined" ? self : this);
