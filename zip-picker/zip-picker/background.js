// ZIP 골라 받기 - 백그라운드(서비스 워커)
// 1) 탭에서 ZIP 응답이 오가면 주소를 기록한다 (사이드 패널이 읽어서 목록을 보여줌)
// 2) 사이트가 ZIP 통째 받기를 시작하면(설정이 켜져 있을 때) 그 받기를 취소한다
// 3) 패널의 요청 처리: 후보 지우기 / Referer 규칙

importScripts("errlog.js", "zipindex.js", "tracksource.js", "audio/background.js");
ErrLog.init("백그라운드");
// 진단 기록 중 실패를 뜻하는 줄은 오류 기록(껐다 켜도 남음)에도 남긴다
const ERR_NOTE = /실패|오류|거부|못해|못했|못 했|못 넣|끊/;

const MIN_ZIP_BYTES = 1024 * 1024; // 1MB 미만은 무시 (글꼴, 작은 압축 파일 등)
const MAX_PER_TAB = 20;
const REFERER_RULE_ID = 1;

let chain = Promise.resolve();
function enqueue(fn) {
  const p = chain.then(fn);
  chain = p.catch(() => {});
  return p;
}

function header(headers, name) {
  const h = (headers || []).find((x) => x.name.toLowerCase() === name);
  return h ? h.value || "" : "";
}

function filenameFromCD(cd) {
  let m = cd.match(/filename\*\s*=\s*[^']*'[^']*'([^;]+)/i);
  if (m) {
    try {
      return decodeURIComponent(m[1].trim().replace(/^"|"$/g, ""));
    } catch (e) {}
  }
  m = cd.match(/filename\s*=\s*"?([^";]+)"?/i);
  return m ? m[1].trim() : "";
}

function looksZip(url, ct, cd) {
  let path = "";
  try {
    path = new URL(url).pathname;
  } catch (e) {
    return null;
  }
  const name = filenameFromCD(cd);
  const byName = /\.zip$/i.test(name) || /\.zip$/i.test(path);
  const ctZip = /zip/i.test(ct);
  const generic = /^(application\/(octet-stream|force-download|binary|x-download)|binary\/octet-stream)/i.test(ct);
  if (ctZip || (byName && (generic || !/^text\//i.test(ct)))) {
    return { name: name || decodeURIComponentSafe(path.split("/").filter(Boolean).pop() || "") };
  }
  return null;
}
function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch (e) {
    return s;
  }
}

// 진단 기록: 감지가 안 될 때 무슨 일이 있었는지 패널에서 볼 수 있게 남긴다 (주소의 ? 뒤는 저장하지 않음)
function where(u) {
  try {
    const x = new URL(u);
    if (/^(blob|data|filesystem):/i.test(u)) return x.protocol + " (브라우저 안에서 만든 파일)";
    return x.host + x.pathname;
  } catch (e) {
    return String(u).slice(0, 80);
  }
}
function zlog(ev) {
  if (ev.kind === "오류" || ERR_NOTE.test(String(ev.note || "").replace(/실패 0(?!\d)/g, ""))) ErrLog.add([ev.where, ev.name, ev.note].filter(Boolean).join(" · "), ev.kind === "패널" ? "ZIP" : "백그라운드");
  return enqueue(async () => {
    const o = await chrome.storage.session.get("zlog");
    const list = o.zlog || [];
    // 사이트가 같은 요청을 연달아 두 번 보내면 같은 줄이 두 번 찍혀 기록 칸을 낭비한다 (3초 안의 똑같은 줄은 한 번만)
    const last = list[list.length - 1];
    if (last && Date.now() - last.t < 3000 && last.kind === ev.kind && last.where === ev.where && last.note === ev.note && last.name === ev.name) return;
    list.push(Object.assign({ t: Date.now() }, ev));
    while (list.length > 100) list.shift();
    await chrome.storage.session.set({ zlog: list });
  });
}

// 아이콘 하나: 이 탭에 ZIP이 있으면 "ZIP", 아니면 잡힌 곡 수 (audio/background.js도 이 함수를 쓴다)
async function showBadge(tabId) {
  const o = await chrome.storage.session.get(["z" + tabId, "t" + tabId]);
  const n = (o["t" + tabId] || []).length;
  const text = (o["z" + tabId] || []).length ? "ZIP" : n ? String(n) : "";
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
}
function setBadge(tabId) {
  showBadge(tabId);
}
chrome.action.setBadgeBackgroundColor({ color: "#111111" });

const recentZip = new Map(); // url -> time  (webRequest가 ZIP이라고 본 주소)

function addCand(tabId, c) {
  return enqueue(async () => {
    // 탭에 묶이지 않는 '가장 최근 감지'도 따로 남긴다 (탭이 바뀌거나 닫혀도 패널이 찾을 수 있게)
    await chrome.storage.session.set({ zlatest: Object.assign({ tabId }, c) });
    const key = "z" + tabId;
    const o = await chrome.storage.session.get(key);
    const list = o[key] || [];
    const i = list.findIndex((x) => x.url === c.url);
    if (i >= 0) {
      const old = list.splice(i, 1)[0];
      c = Object.assign({}, old, c, { size: c.size || old.size, name: old.name || c.name });
    }
    list.unshift(c);
    while (list.length > MAX_PER_TAB) list.pop();
    await chrome.storage.session.set({ [key]: list });
    setBadge(tabId, list.length);
  });
}

chrome.webRequest.onResponseStarted.addListener(
  (d) => {
    if (d.tabId < 0) return;
    if (d.statusCode !== 200) return; // 206은 우리가 보낸 부분 요청
    if (TracksSource.isTracksUrl(d.url) && d.type === "xmlhttprequest") {
      zlog({ kind: "파일 목록 응답 감지", where: where(d.url) });
      addCand(d.tabId, { kind: "tracks", url: d.url.split("#")[0], name: "파일 목록", size: 0, time: Date.now() });
      return;
    }
    const ct = header(d.responseHeaders, "content-type").split(";")[0].trim();
    const cd = header(d.responseHeaders, "content-disposition");
    const z = looksZip(d.url, ct, cd);
    const size = parseInt(header(d.responseHeaders, "content-length"), 10) || 0;
    if (!z) {
      if (size >= 20 * 1024 * 1024 || /attachment/i.test(cd)) {
        zlog({ kind: "큰 응답(ZIP으로 안 봄)", where: where(d.url), ct, name: filenameFromCD(cd), size });
      }
      return;
    }
    zlog({ kind: "ZIP 응답 감지", where: where(d.url), ct, name: z.name, size });
    if (size && size < MIN_ZIP_BYTES) return;
    recentZip.set(d.url.split("#")[0], Date.now());
    while (recentZip.size > 200) recentZip.delete(recentZip.keys().next().value);
    addCand(d.tabId, {
      url: d.url.split("#")[0],
      name: z.name,
      size,
      ranges: /bytes/i.test(header(d.responseHeaders, "accept-ranges")),
      time: Date.now(),
    });
  },
  { urls: ["<all_urls>"], types: ["main_frame", "sub_frame", "xmlhttprequest", "other"] },
  ["responseHeaders"]
);

// 사이트가 파일 목록을 부를 때 쓴 로그인 정보(Authorization)를 이 브라우저를 닫을 때까지만 기억한다
chrome.webRequest.onBeforeSendHeaders.addListener(
  (d) => {
    if (!TracksSource.isTracksUrl(d.url)) return;
    const a = header(d.requestHeaders, "authorization");
    if (!a) return;
    enqueue(async () => {
      const o = await chrome.storage.session.get("zauth");
      const m = o.zauth || {};
      m[new URL(d.url).host] = a;
      await chrome.storage.session.set({ zauth: m });
    });
  },
  { urls: ["<all_urls>"], types: ["xmlhttprequest"] },
  ["requestHeaders", "extraHeaders"]
);

// 페이지를 새로 열면 그 탭의 후보를 비운다
chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (d.tabId < 0) return;
    enqueue(async () => {
      await chrome.storage.session.remove("z" + d.tabId);
      setBadge(d.tabId, 0);
    });
  },
  { urls: ["<all_urls>"], types: ["main_frame"] }
);

chrome.tabs.onRemoved.addListener((tabId) => {
  enqueue(() => chrome.storage.session.remove("z" + tabId));
});

// 사이트가 ZIP 통째 받기를 시작하면: 먼저 ZIP 안을 읽어 보고, 읽을 수 있을 때만 그 받기를 취소한다.
// 읽을 수 없으면(부분 받기 미지원, 접근 거부 등) 사이트의 받기는 그대로 진행되게 둔다.
chrome.downloads.onCreated.addListener(async (item) => {
  try {
    if (item.byExtensionId === chrome.runtime.id) return; // 우리가 시작한 받기는 건드리지 않음
    // 브라우저를 켜거나 확장을 다시 불러올 때 예전 받기가 한꺼번에 올라오는 일이 있어서, 방금 시작한 것만 본다
    const t0 = Date.parse(item.startTime || "");
    if (t0 && Date.now() - t0 > 20000) return;
    const url = (item.finalUrl || item.url || "").split("#")[0];
    const orig = (item.url || "").split("#")[0];
    if (/^(blob|data|filesystem):/i.test(url)) {
      if (url.includes("chrome-extension://" + chrome.runtime.id)) return; // 이 확장프로그램 패널이 저장하는 파일
      await zlog({ kind: "받기 시작", where: where(url), name: (item.filename || "").split(/[\\/]/).pop(), mime: item.mime, note: "브라우저 안에서 만든 파일이라 주소로 읽을 수 없어요. 그대로 둠" });
      return;
    }
    const known = recentZip.has(url) || recentZip.has(orig);
    const zipish = known || /zip/i.test(item.mime || "") || /\.zip(\?|#|$)/i.test(url) || /\.zip$/i.test(item.filename || "");
    const ev = { kind: "받기 시작", where: where(url), name: (item.filename || "").split(/[\\/]/).pop(), mime: item.mime, size: item.totalBytes > 0 ? item.totalBytes : 0 };
    if (!zipish) {
      await zlog(Object.assign(ev, { note: "ZIP으로 안 보여서 그대로 둠" }));
      return;
    }

    const cfg = await chrome.storage.local.get({ autoCancel: true });
    // 작은 창(팝업)이 맨 앞이면 "활성 탭"이 이 확장 화면 자신이라, 일반 창의 탭만 후보로 본다
    const tabs = (await chrome.tabs.query({ active: true, windowType: "normal" })).filter((x) => !/^chrome-extension:/i.test(x.url || ""));
    let ref = "";
    try {
      ref = new URL(item.referrer || "").origin;
    } catch (e) {}
    let t = (ref && tabs.find((x) => (x.url || "").startsWith(ref))) || null; // 받기를 누른 페이지(referrer)와 같은 사이트의 탭
    if (!t) {
      const w = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
      t = (w && tabs.find((x) => x.windowId === w.id)) || tabs[0];
    }
    if (t && t.id >= 0) {
      await addCand(t.id, {
        url,
        name: ev.name || decodeURIComponentSafe(new URL(url).pathname.split("/").filter(Boolean).pop() || ""),
        size: ev.size,
        time: Date.now(),
      });
    }
    if (!cfg.autoCancel) {
      await zlog(Object.assign(ev, { note: "ZIP 감지. 자동 취소 설정이 꺼져 있어 그대로 둠" }));
      return;
    }
    try {
      const r = await ZipIndex.list(url);
      // 풀 수 있는 파일이 하나도 없으면(암호·지원하지 않는 압축) 원본을 그대로 둔다 — 취소하면 사용자가 아무것도 못 받는다
      const usable = (r.entries || []).filter((e) => e.supported).length;
      if (!usable) {
        await zlog(Object.assign(ev, { note: "ZIP 안을 읽었지만 풀 수 있는 파일이 없어 통째 받기를 그대로 둠(파일 " + r.entries.length + "개)" }));
        return;
      }
      await chrome.downloads.cancel(item.id).catch(() => {});
      await chrome.downloads.erase({ id: item.id }).catch(() => {});
      await zlog(Object.assign(ev, { note: "ZIP 안을 읽었고(파일 " + r.entries.length + "개, 받을 수 있는 파일 " + usable + "개) 통째 받기는 취소함" }));
    } catch (e) {
      await zlog(Object.assign(ev, { note: "ZIP 안을 읽지 못해서 받기를 그대로 둠: " + ((e && e.message) || e) }));
    }
  } catch (e) {
    zlog({ kind: "오류", note: String((e && e.message) || e) });
  }
});

// 아이콘을 누르면 오른쪽에 사이드 패널이 열린다
function setupPanel() {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
}
setupPanel();
chrome.runtime.onInstalled.addListener(setupPanel);

// 패널의 요청
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;
  let job = null;
  if (msg.type === "zipRemove" && typeof msg.tabId === "number") {
    job = async () => {
      const key = "z" + msg.tabId;
      const o = await chrome.storage.session.get(key);
      const list = (o[key] || []).filter((x) => x.url !== msg.url);
      await chrome.storage.session.set({ [key]: list });
      setBadge(msg.tabId, list.length);
    };
  } else if (msg.type === "zipClear" && typeof msg.tabId === "number") {
    job = async () => {
      await chrome.storage.session.remove("z" + msg.tabId);
      setBadge(msg.tabId, 0);
    };
  } else if (msg.type === "zlogPanel") {
    zlog({ kind: "패널", note: String(msg.note || "") });
  } else if (msg.type === "zlogClear") {
    job = async () => {
      await chrome.storage.session.remove("zlog");
    };
  } else if (msg.type === "setReferer") {
    // 패널이 보내는 요청(확장 프로그램 발신)에만 Referer를 붙인다
    job = async () => {
      const rules = [];
      const hosts = [].concat(msg.hosts || (msg.host ? [msg.host] : [])).filter(Boolean).map((h) => String(h).replace(/:\d+$/, ""));
      if (msg.referer && hosts.length) {
        rules.push({
          id: REFERER_RULE_ID,
          priority: 1,
          action: { type: "modifyHeaders", requestHeaders: [{ header: "referer", operation: "set", value: msg.referer }] },
          condition: {
            requestDomains: hosts,
            resourceTypes: ["xmlhttprequest", "other"],
            initiatorDomains: [chrome.runtime.id],
          },
        });
      }
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [REFERER_RULE_ID], addRules: rules });
    };
  }
  if (!job) return;
  enqueue(job).then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: String(e && e.message) }));
  return true;
});

// 저장 완료 알림을 누르면 패널이 있는 창(또는 탭)으로 돌아간다
chrome.notifications.onClicked.addListener((id) => {
  const m = /^zpdone:(\d*):(\d*)$/.exec(id || "");
  if (!m) return;
  if (m[1]) chrome.windows.update(Number(m[1]), { focused: true }).catch(() => {});
  if (m[2]) chrome.tabs.update(Number(m[2]), { active: true }).catch(() => {});
  chrome.notifications.clear(id);
});
