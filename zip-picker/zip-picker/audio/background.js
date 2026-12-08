// 결정 이유: zip-picker background.js와 전역을 같이 써서 이름이 겹치지 않게 통째로 감쌌다
(() => {
// 오디오 주소 수집기 - 백그라운드(서비스 워커)
// 탭마다 재생 중 오가는 mp3/wav/m4a/flac/ogg 및 HLS(.m3u8)/DASH(.mpd) 요청을 기록하고,
// 새 항목이 잡히면 파일 앞부분만 받아서 재생 길이를 계산해 둔다.

importScripts("audio/meta.js"); // 서비스 워커 기준 경로

const DIRECT_EXT = /\.(mp3|wav|m4a|aac|flac|ogg|opus)$/i;
const STREAM_EXT = /\.(m3u8|mpd)$/i;
const DIRECT_CT = /^(audio\/(mpeg|mp3|mp4|x-m4a|m4a|aac|x-aac|wav|x-wav|wave|ogg|flac|x-flac|opus)|application\/(ogg|mp4|x-m4a))/i;
const STREAM_CT = /^(application\/(vnd\.apple\.mpegurl|x-mpegurl|dash\+xml)|audio\/(x-)?mpegurl)/i;
const MIN_DIRECT_BYTES = 30 * 1024; // 효과음/조각 파일 제외
const MAX_PER_TAB = 100;
const HEAD_BYTES = 256 * 1024;

// storage 읽기-쓰기가 겹치지 않도록 순서대로 처리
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

function extFromCT(ct) {
  if (/mpeg|mp3/i.test(ct)) return "mp3";
  if (/wav|wave/i.test(ct)) return "wav";
  if (/ogg/i.test(ct)) return "ogg";
  if (/flac/i.test(ct)) return "flac";
  if (/opus/i.test(ct)) return "opus";
  if (/aac/i.test(ct)) return "aac";
  if (/m4a|mp4/i.test(ct)) return "m4a";
  return "mp3";
}

function classify(d) {
  let path = "";
  try {
    path = new URL(d.url).pathname;
  } catch (e) {
    return null;
  }
  const ct = header(d.responseHeaders, "content-type").split(";")[0].trim();
  if (STREAM_EXT.test(path) || STREAM_CT.test(ct)) {
    const dash = /\.mpd$/i.test(path) || /dash/i.test(ct);
    return { kind: "stream", label: dash ? "DASH" : "HLS", ext: dash ? "mpd" : "m3u8" };
  }
  if (DIRECT_EXT.test(path) || DIRECT_CT.test(ct)) {
    const m = path.match(DIRECT_EXT);
    const ext = m ? m[1].toLowerCase() : extFromCT(ct);
    return { kind: "direct", label: ext.toUpperCase(), ext };
  }
  return null;
}

function sizeOf(headers) {
  const cr = header(headers, "content-range");
  const m = cr.match(/\/(\d+)\s*$/);
  if (m) return parseInt(m[1], 10);
  const cl = parseInt(header(headers, "content-length"), 10);
  return isNaN(cl) ? 0 : cl;
}

function setBadge(tabId, n) {
  showBadge(tabId); // ZIP과 아이콘 하나를 같이 쓴다 (zip 쪽 background.js)
}

// ---- 길이 계산 (파일 앞부분만 읽는다) ----
async function readHead(url, maxBytes) {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 10000);
  let reader = null;
  try {
    const res = await fetch(url, { headers: { Range: "bytes=0-" + (maxBytes - 1) }, credentials: "include", signal: ctl.signal });
    if (!res.ok && res.status !== 206) throw new Error("status " + res.status);
    let total = 0;
    const cr = res.headers.get("content-range");
    const m = cr && cr.match(/\/(\d+)\s*$/);
    if (m) total = parseInt(m[1], 10);
    else if (res.status === 200) total = parseInt(res.headers.get("content-length") || "0", 10) || 0;
    reader = res.body.getReader();
    const parts = [];
    let got = 0;
    while (got < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
    }
    const out = new Uint8Array(Math.min(got, maxBytes));
    let o = 0;
    for (const p of parts) {
      const take = Math.min(p.length, out.length - o);
      out.set(p.subarray(0, take), o);
      o += take;
      if (o >= out.length) break;
    }
    return { bytes: out, total };
  } finally {
    clearTimeout(to);
    if (reader) reader.cancel().catch(() => {});
  }
}

let probing = 0;
const probeWait = [];
async function probeSlot() {
  if (probing >= 2) await new Promise((r) => probeWait.push(r));
  probing++;
}
function probeDone() {
  probing--;
  const n = probeWait.shift();
  if (n) n();
}

async function probeMeta(item) {
  await probeSlot();
  try {
    if (item.kind === "stream") {
      if (item.ext !== "m3u8") return null;
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 10000);
      try {
        const r = await fetch(item.url, { credentials: "include", signal: ctl.signal });
        return AudioMeta.parseM3u8Duration(await r.text());
      } finally {
        clearTimeout(to);
      }
    }
    if (item.ext !== "wav" && item.ext !== "mp3") return null;
    const { bytes, total } = await readHead(item.url, item.ext === "wav" ? 16 * 1024 : HEAD_BYTES);
    const size = total || item.size || 0;
    const r = item.ext === "wav" ? AudioMeta.parseWavDuration(bytes, size) : AudioMeta.parseMp3Duration(bytes, size);
    if (r && total) r.size = total;
    return r;
  } catch (e) {
    return null;
  } finally {
    probeDone();
  }
}

function addItem(tabId, item) {
  return enqueue(async () => {
    const key = "t" + tabId;
    const o = await chrome.storage.session.get(key);
    const list = o[key] || [];
    const i = list.findIndex((x) => x.url === item.url);
    let isNew = false;
    if (i >= 0) {
      if (item.size > list[i].size) list[i].size = item.size;
    } else {
      list.push(item);
      if (list.length > MAX_PER_TAB) list.shift();
      isNew = true;
    }
    await chrome.storage.session.set({ [key]: list });
    setBadge(tabId, list.length);
    if (isNew) {
      probeMeta(item).then((meta) => {
        if (!meta) return;
        enqueue(async () => {
          const o2 = await chrome.storage.session.get(key);
          const l2 = o2[key] || [];
          const j = l2.findIndex((x) => x.url === item.url);
          if (j < 0) return;
          l2[j].dur = meta.dur;
          l2[j].durApprox = !!meta.approx;
          if (meta.size && meta.size > (l2[j].size || 0)) l2[j].size = meta.size;
          await chrome.storage.session.set({ [key]: l2 });
        });
      });
    }
  });
}


chrome.webRequest.onResponseStarted.addListener(
  (d) => {
    if (d.tabId < 0) return;
    // 결정 이유: 합친 뒤로는 이 확장의 탭·작은 창이 받는 mp3까지 보여서, 확장이 보낸 요청은 뺀다
    if (String(d.initiator || "").startsWith("chrome-extension:")) return;
    if (d.statusCode !== 200 && d.statusCode !== 206) return;
    const c = classify(d);
    if (!c) return;
    const size = sizeOf(d.responseHeaders);
    if (c.kind === "direct" && size && size < MIN_DIRECT_BYTES) return;
    addItem(d.tabId, {
      url: d.url.split("#")[0],
      kind: c.kind,
      label: c.label,
      ext: c.ext,
      size,
      ref: /^https?:/i.test(d.initiator || "") ? d.initiator + "/" : "", // 이 주소를 요청한 페이지(받을 때 출처로 붙인다)
      time: Date.now(),
    });
  },
  { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "other"] },
  ["responseHeaders"]
);

// 페이지를 새로 열거나 새로고침하면 그 탭의 목록과 이름 기록을 비운다
chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (d.tabId < 0) return;
    enqueue(async () => {
      await chrome.storage.session.remove(["t" + d.tabId, "n" + d.tabId, "f" + d.tabId]);
      setBadge(d.tabId, 0);
    });
  },
  { urls: ["<all_urls>"], types: ["main_frame"] }
);

chrome.tabs.onRemoved.addListener((tabId) => {
  enqueue(() => chrome.storage.session.remove(["t" + tabId, "n" + tabId, "f" + tabId]));
});

// 사이드 패널의 요청: 순서 바꾸기 / 지우기 / 비우기 (저장소 읽기-쓰기 충돌을 막으려고 여기서 처리)
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.tabId !== "number") return;
  const key = "t" + msg.tabId;
  let job = null;
  if (msg.type === "setOrder") {
    job = async () => {
      const o = await chrome.storage.session.get(key);
      const map = new Map((o[key] || []).map((x) => [x.url, x]));
      const out = [];
      (msg.urls || []).forEach((u) => {
        if (map.has(u)) {
          out.push(map.get(u));
          map.delete(u);
        }
      });
      map.forEach((v) => out.push(v));
      await chrome.storage.session.set({ [key]: out });
    };
  } else if (msg.type === "remove") {
    job = async () => {
      const gone = new Set(msg.urls || []);
      const o = await chrome.storage.session.get(key);
      const list = (o[key] || []).filter((x) => !gone.has(x.url));
      await chrome.storage.session.set({ [key]: list });
      setBadge(msg.tabId, list.length);
    };
  }
  if (!job) return;
  enqueue(job).then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
  return true;
});
})();
