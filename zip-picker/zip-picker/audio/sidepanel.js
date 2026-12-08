(function () {
  "use strict";

  ErrLog.init("음성");
  if (window.parent !== window) document.body.classList.add("embedded"); // 합친 화면 안: 위쪽 줄과 아래 링크는 ZIP 쪽 것을 쓴다
  const $ = (id) => document.getElementById(id);
  const forcedTab = new URLSearchParams(location.search).get("tab"); // 탭으로 열었을 때
  const isMini = new URLSearchParams(location.search).has("mini"); // 작은 창: 탭에 고정하지 않고 일반 창에서 보고 있는 탭을 따라간다
  const DEFAULTS = { fmtMode: "auto", kbps: 320, numStyle: "full", script: "", referer: false, tourDone: false };

  let cfg = Object.assign({}, DEFAULTS);
  let engineOK = false;
  let tab = null; // 현재 보고 있는 탭
  let items = []; // 이 탭에서 감지된 목록 (오래된 것이 앞)
  let itemsTab = 0; // items가 어느 탭의 것인지
  let names = {}; // 직접 고치거나 붙여넣은 이름 {url: 이름}
  let savedFolder; // 사용자가 직접 정한 폴더 이름 (없으면 undefined)
  let pageNames = {}; // 페이지에서 읽은 곡 이름 {정리한 주소: 이름} (저장하지 않고 탭마다 다시 읽는다)
  let pageNamesKey = "";
  function normUrl(u) {
    try {
      return new URL(u).href;
    } catch (e) {
      return String(u);
    }
  }
  // 페이지의 <video>/<audio>에 적힌 곡 이름(title + descr 속성, 없으면 바로 앞 글자)을 읽어 주소와 짝지어 둔다
  async function readPageNames() {
    if (!tab || !/^https?:/i.test(tab.url || "") || !directs().length) return;
    const key = tab.id + "|" + tab.url + "|" + directs().length;
    if (pageNamesKey === key) return;
    pageNamesKey = key;
    let found = {};
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const out = {};
          document.querySelectorAll("video, audio").forEach((m) => {
            let name = [m.getAttribute("title"), m.getAttribute("descr")].map((x) => (x || "").trim()).filter(Boolean).join(" ");
            if (!name) {
              const p = m.previousElementSibling;
              const t = p ? (p.textContent || "").trim() : "";
              if (t && t.length <= 100) name = t;
            }
            if (!name) return;
            const srcs = [m.currentSrc, m.src].concat(Array.from(m.querySelectorAll("source")).map((s) => s.src));
            srcs.filter(Boolean).forEach((u) => (out[u] = name.slice(0, 200)));
          });
          return out;
        },
      });
      const r = res && res[0] && res[0].result;
      found = r && typeof r === "object" ? r : {};
    } catch (e) {}
    const hadNames = Object.keys(pageNames).length > 0;
    pageNames = {};
    Object.keys(found).forEach((u) => (pageNames[normUrl(u)] = found[u]));
    const hasNames = Object.keys(pageNames).length > 0;
    if (hasNames) diagNote("페이지에서 곡 이름 " + Object.keys(pageNames).length + "개 읽음");
    if (hasNames || hadNames) renderAll();
  }
  // 받기 작업(곡 묶음 하나 = 작품 하나) 대기열. 패널 안에만 있다 (패널을 닫으면 사라진다)
  // job: {id, kind: "direct"|"stream", tabId, tabUrl, folder, status: wait|run|done|fail|stop, ...}
  const jobs = [];
  let jobSeq = 0;
  let dragging = false;
  let dragUrl = null;
  let rafId = 0;
  let pendingFix = null; // 경로 입력 후 명령어를 복사할 곡
  const selected = new Set();
  const seen = new Set();
  const rowState = new Map(); // url -> {text, cls, pct}
  const rowEls = new Map(); // url -> {meta, bar, fill} (부분 DOM 갱신용)
  const blockedHosts = new Set(); // 파이썬 접속이 막힌 호스트 (다음 곡부터 바로 크롬 우회)
  const dlMap = new Map(); // 다운로드 id -> {url, blobUrl}

  // ---------- 유틸 ----------
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }
  function sanitize(s) {
    return (
      String(s || "")
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[. ]+$/, "")
        .slice(0, 80) || "audio"
    );
  }
  function numLabel(n, total) {
    return Tracks.numLabel(n, total, cfg.numStyle);
  }
  function fmtSize(b) {
    if (!b) return "";
    if (b >= 1048576) return Math.round(b / 1048576) + "MB";
    return Math.max(1, Math.round(b / 1024)) + "KB";
  }
  function fmtDur(sec, approx) {
    if (sec === undefined || sec === null || !isFinite(sec)) return "";
    const s = Math.round(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const t = h ? h + "시간 " + m + "분" : m ? m + "분" + (r ? " " + r + "초" : "") : r + "초";
    return (approx ? "약 " : "") + t;
  }
  function shortName(url) {
    try {
      const seg = new URL(url).pathname.split("/").filter(Boolean).pop() || url;
      return decodeURIComponent(seg);
    } catch (e) {
      return url;
    }
  }
  function q(s) {
    return '"' + String(s).replace(/"/g, "") + '"';
  }
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } catch (e2) {}
      document.body.removeChild(ta);
      return ok;
    }
  }
  function say(id, text, cls) {
    const n = $(id);
    n.textContent = text || "";
    n.className = "msg" + (cls ? " " + cls : "");
    if (cls === "err" && id === "goMsg") ErrLog.add(text);
  }

  // ---------- 이름 / 폴더 ----------
  function directs() {
    return items.filter((i) => i.kind === "direct");
  }
  // 주소 경로에서 DLsite식 작품 코드(RJ/BJ/VJ + 숫자)를 찾는다. 가장 안쪽(마지막) 것을 쓴다.
  // 보고 있는 페이지 주소를 먼저, 없으면 곡 주소에서 찾는다. 끝의 확장자(.html, .m3u8)는 무시한다.
  function detectCode() {
    const urls = [tab && tab.url].concat(items.map((i) => i.url));
    for (const u of urls) {
      try {
        const segs = new URL(u).pathname.split("/").filter(Boolean);
        for (const s of segs) {
          const m = s.replace(/\.[a-z0-9]{2,5}$/i, "");
          if (/^[RBV][JE]\d{6,8}$/i.test(m)) return m.toUpperCase();
        }
      } catch (e) {}
    }
    return "";
  }
  // "품번 제목" 형태 (ZIP 받기 탭과 같은 규칙: DLsite에서 찾은 제목, 저장 못 하는 글자 바꾸기, 100자).
  // DLsite에서 못 찾으면 탭 제목을 쓰되 끝의 사이트 이름(" – Japanese ASMR", " _ DLsite …")은 뺀다 (사용자 요청 2026-10-15)
  const titles = new Map(); // 품번 -> DLsite 제목 ("" = 아직 없음)
  function fillTitle(code) {
    if (!code || titles.has(code)) return;
    titles.set(code, "");
    SaveDir.lookupTitle(code).then(
      (t) => {
        if (!t) return;
        titles.set(code, t);
        renderFolder();
      },
      () => {}
    );
  }
  function folderDefault() {
    const code = detectCode();
    let title = titles.get(code) || String((tab && tab.title) || "").replace(/\s+[-–—|·_:]\s*(Japanese\s*ASMR|Hentai\s*ASMR|DLsite\b|乙女声|Otome\s*Koe).*$/i, "").trim();
    // 제목에 들어 있는 품번은 몇 번이든 [BJ150158] 같은 괄호째로 뺀다 (앞에 "품번 "을 따로 붙이므로)
    if (code) title = title.replace(new RegExp("[\\[【(]?\\s*" + code + "\\s*[\\]】)]?", "gi"), " ").replace(/\s+/g, " ").replace(/^[\s\-–—|·_:]+/, "").trim();
    return SaveDir.workName(((code ? code + " " : "") + title).trim() || "audio");
  }
  function folderName() {
    // 직접 정한 값이 비어 있으면(칸을 다 지움) 자동 이름(품번 제목)으로 돌아간다. "audio"로 굳지 않게 한다
    if (savedFolder !== undefined && savedFolder.trim()) return SaveDir.workName(savedFolder);
    return folderDefault();
  }
  function posOf(item) {
    return directs().findIndex((x) => x.url === item.url);
  }
  function baseName(item) {
    const custom = names[item.url];
    if (custom && custom.trim()) return sanitize(custom);
    // 페이지에 적힌 곡 이름이 있으면 그것만 쓴다 (번호 같은 건 붙이지 않는다. 사용자 요청 2026-10-15)
    const pn = pageNames[normUrl(item.url)];
    if (pn) return sanitize(pn);
    // 곡 제목을 모르면 파일 이름을 쓴다 (작품 폴더 이름은 붙이지 않는다)
    return sanitize(numLabel(posOf(item) + 1, directs().length) + shortName(item.url).replace(/\.[a-z0-9]{2,5}$/i, ""));
  }
  // 형식 "자동": mp3가 아닌 소리(wav·m4a)나 스트림이 있으면 mp3로 바꾸고, 전부 mp3면 그대로 받는다
  function effFmt() {
    if (cfg.fmtMode === "orig" || cfg.fmtMode === "mp3") return cfg.fmtMode;
    const need = items.some((i) => i.kind === "stream" || (i.kind === "direct" && selected.has(i.url) && i.ext !== "mp3"));
    return need ? "mp3" : "orig";
  }
  function needsConvert(item) {
    return item.kind === "direct" && item.ext === "wav" && effFmt() === "mp3";
  }
  function badge(item) {
    if (item.kind === "stream") return item.label;
    return needsConvert(item) ? "WAV → MP3" : item.label;
  }

  // ---------- 대기열 도우미 ----------
  const isActive = (j) => j.status === "wait" || j.status === "run";
  const anyActive = () => jobs.some(isActive);
  // 지금 보는 탭의 가장 최근 작업. 끝난 뒤 화면에서 치운(dismiss) 것은 없는 것으로 본다
  function tabJob(kind) {
    for (let i = jobs.length - 1; i >= 0; i--) {
      const j = jobs[i];
      if (tab && j.tabId === tab.id && j.kind === kind) return !isActive(j) && j.dismiss ? null : j;
    }
    return null;
  }
  function jobUrls(j) {
    return j.kind === "direct" ? j.entries.map((e) => e.url) : [j.req.url];
  }
  function activeUrls() {
    const s = new Set();
    jobs.filter(isActive).forEach((j) => jobUrls(j).forEach((u) => s.add(u)));
    return s;
  }
  // 스트림 작업의 진행률(0~100)과 상태 글자
  function streamProg(j) {
    if (j.status === "done") return { pct: 100, text: "저장 완료" };
    const stg = j.stage;
    if (j.status !== "run" || !stg) return { pct: 0, text: "" };
    const p = j.progress;
    if (stg.n === 1 && p) {
      const m = Math.floor(p.eta / 60);
      const left = p.total ? " · 남은 약 " + m + "분 " + (p.eta % 60) + "초" : "";
      return { pct: p.total ? Math.round((p.done / p.total) * 90) : 2, text: (p.direct ? "" : "조각 " + p.done + "/" + p.total + " · ") + p.mb + "MB · " + p.mbps + "MB/s" + left };
    }
    return { pct: { 1: 2, 2: 92, 3: 96, 4: 99 }[stg.n] || 0, text: (stg.n ? stg.n + "/" + stg.of + " " : "") + stg.text + "…" };
  }
  // 직접 받는 곡들의 전체 진행률 (곡 수 중 몇 번째 + 지금 곡의 진행)
  function directProg(j) {
    if (j.status === "done") return { pct: 100, text: "" };
    if (j.status !== "run") return { pct: 0, text: "" };
    const cur = Math.min(j.idx, j.total);
    const pct = Math.round(((cur - 1 + j.live.pct / 100) / j.total) * 100);
    return { pct, text: cur + "/" + j.total + "곡 · 전체 " + pct + "%" + (j.live.text ? " · " + j.live.text : "") };
  }
  const jobProg = (j) => (j.kind === "direct" ? directProg(j) : streamProg(j));

  // ---------- 저장소 ----------
  function sKey(p) {
    return p + (tab ? tab.id : "x");
  }
  async function loadTabData() {
    if (!tab) return;
    const keys = ["t" + tab.id, "n" + tab.id, "f" + tab.id];
    const o = await chrome.storage.session.get(keys);
    const fresh = o["t" + tab.id] || [];
    // 이 탭이 받는 중인데 저장소 목록이 비었으면(페이지가 새로고침됨) 받는 곡 줄이 사라지지 않게 지금 목록을 지킨다.
    // 곡을 지우는 동작은 removeUrls가 지금 목록에서도 바로 빼므로 여기서 되살아나지 않는다.
    const tabBusy = jobs.some((j) => j.tabId === tab.id && isActive(j));
    if (!(tabBusy && !fresh.length && items.length && itemsTab === tab.id)) items = fresh;
    itemsTab = tab.id;
    names = o["n" + tab.id] || {};
    savedFolder = o["f" + tab.id];
    if (!items.length) {
      seen.clear();
      selected.clear();
    }
    // 끝난 작업이 있는데 이 탭에 새 곡이 잡히면(다른 작품) "다 받았어요" 표시를 치운다
    jobs.forEach((j) => {
      if (j.tabId !== tab.id || isActive(j) || j.dismiss) return;
      const had = new Set(jobUrls(j));
      if (items.length && items.some((i) => !had.has(i.url))) j.dismiss = true;
    });
    for (const it of items) {
      if (!seen.has(it.url)) {
        seen.add(it.url);
        if (it.kind === "direct") selected.add(it.url);
      }
    }
    const urls = new Set(items.map((i) => i.url));
    for (const u of Array.from(selected)) if (!urls.has(u)) selected.delete(u);
  }
  function saveNames() {
    if (tab) chrome.storage.session.set({ [sKey("n")]: names });
  }
  function saveCfg() {
    chrome.storage.local.set({ audioCfg: cfg }); // 설정 이름(kbps·referer)이 ZIP 쪽과 겹쳐서 묶음 하나로
  }
  async function checkEngine() {
    try {
      const r = await fetch(chrome.runtime.getURL("audio/lame.min.js"));
      if (!r.ok) return false;
      const b = await r.arrayBuffer();
      return b.byteLength > 20000;
    } catch (e) {
      return false;
    }
  }

  // ---------- 저장 위치 (ZIP 받기 탭과 같은 폴더·같은 설정) ----------
  const SHARED = { saveMode: "folder", splitGroup: true }; // ZIP 쪽 설정을 그대로 읽는다
  let shared = Object.assign({}, SHARED);
  let saveDir = null; // 고른 저장 폴더 핸들
  let pair = ""; // 연결 프로그램이 보는 폴더와 저장 폴더: "" 모름 | "same" | "diff"
  let hostRoot = ""; // 연결 프로그램이 아는 폴더 경로
  const groupName = (exts) => (shared.splitGroup ? Organize.groupOf(exts.map((ext) => ({ ext }))) : "");
  const relDir = (job) => (job.save.group ? job.save.group + "/" : "") + job.folder;
  // 크롬은 고른 폴더의 경로를 안 알려줘서, 연결 프로그램이 아는 폴더와 같은지 시험 파일로 확인한다 (ZIP 쪽과 같은 방식)
  async function checkPair() {
    let next = "";
    try {
      if (shared.saveMode === "folder" && saveDir && (await saveDir.queryPermission({ mode: "readwrite" })) === "granted") {
        const r = await NativeHost.hello();
        hostRoot = r.ok ? r.convRoot : "";
        if (r.ok) next = hostRoot && (await SaveDir.probe(saveDir)) ? "same" : "diff";
      }
    } catch (e) {
      diagNote("저장 폴더와 연결 프로그램을 맞춰 보지 못했어요: " + ((e && e.message) || e));
      next = "fail";
    }
    pair = next;
    renderDest();
  }
  async function pickSave() {
    try {
      saveDir = await SaveDir.ensure(saveDir, true);
    } catch (e) {
      if (!(e && e.name === "AbortError")) say("goMsg", (e && e.message) || "폴더를 열지 못했어요", "err");
      return;
    }
    say("goMsg", "");
    await checkPair();
    if (nativeStatus === "ok" && pair === "diff") say("goMsg", "연결 프로그램도 같은 폴더를 알아야 해요. '변환 폴더 맞추기'를 눌러 주세요");
  }
  async function matchHost() {
    // ZIP이 받으면서 변환하는 중에 변환 폴더가 바뀌면 남은 파일이 실패한다
    if (window.parent.zipBusy && window.parent.zipBusy()) return say("goMsg", "ZIP을 받는 중에는 변환 폴더를 바꿀 수 없어요. 끝난 뒤에 눌러 주세요", "err");
    try {
      await NativeHost.pickDir(); // 윈도우 폴더 선택창
      await chrome.storage.local.set({ dirStamp: Date.now() }); // ZIP 화면도 다시 확인하게
    } catch (e) {
      say("goMsg", "변환 폴더를 고르지 못했어요: " + ((e && e.message) || e), "err");
      return;
    }
    await checkPair();
    if (pair === "same") say("goMsg", "✔ 저장 폴더와 변환 폴더가 같아요. 받기를 눌러 주세요", "ok");
    else say("goMsg", "⚠ 고른 변환 폴더가 저장 폴더와 달라요. 같은 폴더를 다시 골라 주세요", "err");
  }
  // 받기를 누른 직후에 저장 위치를 정한다 (폴더 고르는 창은 클릭이 있어야 뜬다). 받을 수 없으면 null
  async function prepareSave(kind, exts) {
    const group = groupName(exts);
    if (shared.saveMode !== "folder") return { mode: "downloads", viaPy: kind === "stream", dir: null, group, pyOut: "" };
    try {
      saveDir = await SaveDir.ensure(saveDir, false);
    } catch (e) {
      say("goMsg", e && e.name === "AbortError" ? "저장할 폴더를 고르지 않아서 받지 않았어요" : (e && e.message) || "저장 폴더를 열지 못했어요", "err");
      return null;
    }
    renderDest();
    if (nativeStatus !== "ok") return { mode: "folder", viaPy: false, dir: saveDir, group, pyOut: "" };
    await checkPair();
    if (pair !== "same") {
      say("goMsg", "연결 프로그램이 보는 폴더(" + (hostRoot || "아직 안 골랐어요") + ")와 저장 폴더(" + saveDir.name + ")가 같지 않아요. '변환 폴더 맞추기'를 눌러 같은 폴더를 골라 주세요", "err");
      return null;
    }
    return { mode: "folder", viaPy: true, dir: saveDir, group, pyOut: hostRoot.replace(/[\\/]+$/, "") + (group ? "\\" + group : "") };
  }

  // ---------- 화면 ----------
  function renderFolder() {
    const f = $("folder");
    if (document.activeElement !== f) f.value = savedFolder !== undefined ? savedFolder : folderDefault();
    $("codeChip").hidden = !(savedFolder === undefined && detectCode());
    $("saveName").textContent = folderName();
    $("saveBox").hidden = !items.length;
    fillTitle(detectCode());
    renderDest();
  }
  // 받기 버튼 위 한 줄: 실제로 저장될 곳 (ZIP 받기 탭의 "저장: 폴더이름"과 같다)
  function renderDest() {
    const folderMode = shared.saveMode === "folder";
    const host = folderMode && saveDir && nativeStatus === "ok";
    const mark = host ? (pair === "same" ? " · ✔ 변환 폴더와 같아요" : pair === "diff" ? " · ⚠ 변환 폴더와 달라요" : pair === "fail" ? " · ⚠ 변환 폴더를 확인 못 했어요" : "") : "";
    // 다운로드 방식이어도 스트림은 연결 프로그램이 받아서 자기 기본 폴더에 저장한다
    const pyDir = !folderMode && nativeStatus === "ok" && streamItem() ? (NativeDL.info || {}).defaultOutdir || "연결 프로그램 기본 폴더" : "";
    $("destLine").textContent = pyDir ? "저장: 스트림은 " + pyDir : !folderMode ? "저장: 브라우저 다운로드 폴더" : saveDir ? "저장: " + saveDir.name + mark : "저장: 아직 안 골랐어요";
    $("lnkPick").hidden = !folderMode;
    $("lnkPick").textContent = saveDir ? "바꾸기" : "저장 위치 고르기";
    $("lnkMatch").hidden = !(host && (pair === "diff" || pair === "fail"));
  }
  function renderFmt() {
    const fm = effFmt();
    $("fmtAuto").classList.toggle("s", cfg.fmtMode === "auto");
    $("fmtAuto").textContent = cfg.fmtMode === "auto" ? "자동 · " + (fm === "mp3" ? "MP3" : "그대로") : "자동";
    $("fmtOrig").classList.toggle("s", cfg.fmtMode === "orig");
    $("fmtMp3").classList.toggle("s", cfg.fmtMode === "mp3");
    $("kbps").value = String(cfg.kbps);
    $("kbpsRow").hidden = fm !== "mp3";
    $("engineNote").hidden = !(fm === "mp3" && !engineOK);
    $("numStyle").value = cfg.numStyle;
    if (document.activeElement !== $("script")) $("script").value = cfg.script;
    $("referer").checked = !!cfg.referer;
  }
  function renderHead() {
    const d = directs();
    const n = d.filter((i) => selected.has(i.url)).length;
    const all = $("all");
    $("selRow").hidden = d.length === 0;
    all.disabled = d.length === 0;
    all.checked = d.length > 0 && n === d.length;
    all.indeterminate = n > 0 && n < d.length;
    $("cnt").textContent = d.length ? "(" + n + "/" + d.length + ")" : "";
  }
  function renderGo() {
    const n = directs().filter((i) => selected.has(i.url)).length;
    const b = $("go");
    const j = tabJob("direct");
    if (j && j.status === "run") {
      b.textContent = j.stop ? "멈추는 중…" : "전체 중단 (남은 곡도 안 받아요)";
      b.disabled = !!j.stop;
    } else if (j && j.status === "wait") {
      b.textContent = "⏳ 대기 중 · 누르면 빼기";
      b.disabled = false;
    } else {
      b.textContent = n ? (anyActive() ? "⏳ " + n + "곡 대기열에 추가" : n + "곡 받기") : "곡을 선택하세요";
      b.disabled = n === 0;
    }
    if (!items.length) b.textContent = "곡을 기다리는 중"; // ZIP 화면의 "ZIP을 기다리는 중"과 같게
    b.hidden = !directs().length && !!streamItem(); // 스트림만 있을 때는 아래 [스트림 받기] 버튼을 쓴다
  }
  // 아래 고정 막대: 이 탭에서 직접 받는 곡들의 전체 진행률 (곡 수 중 몇 번째 + 지금 곡의 진행)
  function renderDlFoot() {
    const j = tabJob("direct");
    $("dlFoot").hidden = !(j && j.status === "run");
    if (!j || j.status !== "run") return;
    const p = directProg(j);
    $("dlBar").style.width = p.pct + "%";
    say("dlStatus", p.text);
  }
  function renderTop() {
    const hasItems = items.length > 0;
    if (hasItems) ensureNative(); // 곡만 있어도 연결 프로그램을 미리 확인한다 (있으면 파이썬으로 받는다)
    $("emptyBox").hidden = hasItems;
    $("main").hidden = !hasItems;
    $("titleCard").hidden = !directs().length; // 곡 제목 붙여넣기는 직접 받는 곡에만 쓴다
    const dn = directs().length;
    let big;
    const dj = tabJob("direct");
    const sj = tabJob("stream");
    const lastRun = dj && !isActive(dj) && dj.last ? dj.last : null;
    if (dj && dj.status === "run") {
      big = "받는 중이에요… " + Math.min(dj.idx, dj.total) + "/" + dj.total;
    } else if (sj && sj.status === "run") {
      big = "받는 중이에요…";
    } else if ((dj && dj.status === "wait") || (sj && sj.status === "wait")) {
      big = "⏳ 대기 중이에요";
    } else if (lastRun) {
      big = lastRun.fail ? lastRun.ok + "곡 받았어요\n" + lastRun.fail + "곡은 받지 못했어요" : "다 받았어요!";
    } else if (sj && sj.status === "done") {
      big = "다 받았어요!";
    } else if (hasItems) {
      big = dn ? dn + "곡을 찾았어요!" : "스트림 주소를 찾았어요";
    } else {
      big = "먼저, 듣고 싶은 곡을\n평소처럼 재생해 주세요 ▶";
    }
    $("big").textContent = big;
    $("doneBox").hidden = !(lastRun && lastRun.ok > 0);
    if (lastRun) {
      $("doneText").textContent = (lastRun.where || "다운로드 폴더 › " + relDir(dj)) + " 안에 있어요";
      // 크롬은 고른 폴더를 탐색기로 열 수 없다. 연결 프로그램이 저장했거나 다운로드 폴더일 때만 보여 준다
      $("lnkFolder").hidden = !(dj.out || dj.save.mode !== "folder");
    }
    renderDlFoot();
  }
  function renderList() {
    const box = $("list");
    const ae = document.activeElement;
    let focusUrl = null;
    let ss = 0;
    let se = 0;
    if (ae && ae.classList && ae.classList.contains("nm")) {
      focusUrl = ae.dataset.url;
      ss = ae.selectionStart;
      se = ae.selectionEnd;
    }
    box.textContent = "";
    rowEls.clear();
    const dj = tabJob("direct");

    items.forEach((it) => {
      const st = rowState.get(it.url);
      const row = el("div", "trk");
      const top = el("div", "trkTop tr");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = selected.has(it.url);
      cb.disabled = it.kind !== "direct";
      cb.setAttribute("aria-label", "선택");
      cb.addEventListener("change", () => {
        if (cb.checked) selected.add(it.url);
        else selected.delete(it.url);
        renderHead();
        renderGo();
      });
      top.appendChild(cb);

      const grip = el("span", "grip", "⠿");
      grip.title = "끌어서 순서 바꾸기";
      grip.addEventListener("mousedown", () => {
        row.draggable = true;
      });
      grip.addEventListener("mouseup", () => {
        row.draggable = false;
      });
      row.addEventListener("dragstart", (e) => {
        dragging = true;
        dragUrl = it.url;
        row.classList.add("dragging");
        try {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", it.url);
        } catch (err) {}
      });
      row.addEventListener("dragend", () => {
        dragging = false;
        dragUrl = null;
        row.draggable = false;
        renderList();
      });
      row.addEventListener("dragover", (e) => {
        if (!dragUrl || dragUrl === it.url) return;
        e.preventDefault();
        const r = row.getBoundingClientRect();
        const after = e.clientY > r.top + r.height / 2;
        row.classList.toggle("over-top", !after);
        row.classList.toggle("over-bottom", after);
        const sc = $("list").closest(".scroll");
        const box = sc.getBoundingClientRect();
        if (e.clientY < box.top + 40) sc.scrollBy(0, -14);
        else if (e.clientY > box.bottom - 40) sc.scrollBy(0, 14);
      });
      row.addEventListener("dragleave", () => row.classList.remove("over-top", "over-bottom"));
      row.addEventListener("drop", (e) => {
        e.preventDefault();
        const r = row.getBoundingClientRect();
        const after = e.clientY > r.top + r.height / 2;
        const from = dragUrl;
        dragging = false;
        dragUrl = null;
        if (from && from !== it.url) moveItem(from, it.url, after);
        else renderList();
      });
      if (it.kind === "direct") {
        const nm = document.createElement("input");
        nm.type = "text";
        nm.className = "nm";
        nm.dataset.url = it.url;
        nm.value = baseName(it);
        nm.title = "파일 이름 (눌러서 고칠 수 있어요)";
        nm.addEventListener("input", () => {
          names[it.url] = nm.value;
          saveNames();
        });
        top.appendChild(nm);
      } else {
        top.appendChild(el("div", "nmStatic", shortName(it.url)));
      }
      top.appendChild(grip);
      const del = el("button", "ib", "✕");
      del.title = "목록에서 지우기";
      del.setAttribute("aria-label", "목록에서 지우기");
      del.addEventListener("click", () => removeItem(it));
      top.appendChild(del);
      row.appendChild(top);

      let metaText;
      let metaCls = "meta";
      if (st && st.text) {
        metaText = st.text;
        if (st.cls) metaCls += " " + st.cls;
      } else if (it.kind === "stream") {
        metaText = it.label + " 스트림" + (nativeStatus === "ok" ? " · 아래에서 받아요" : " · 파이썬으로 받아요");
      } else {
        const parts = [];
        const du = fmtDur(it.dur, it.durApprox);
        if (du) parts.push(du);
        const sz = fmtSize(it.size);
        if (needsConvert(it)) {
          const est = it.dur ? fmtSize((it.dur * cfg.kbps * 1000) / 8) : "";
          parts.push((sz ? sz + " → " : "→ ") + (est || "MP3"));
        } else {
          parts.push(it.label + (sz ? " " + sz : ""));
        }
        metaText = parts.join(" · ");
      }
      const metaEl = el("div", metaCls, metaText);
      row.appendChild(metaEl);

      let barEl = null;
      let fillEl = null;
      if (st && typeof st.pct === "number") {
        barEl = el("div", "bar");
        fillEl = el("div");
        fillEl.style.width = Math.max(0, Math.min(100, st.pct)) + "%";
        barEl.appendChild(fillEl);
        row.appendChild(barEl);
      }
      const hasSkip = !!(dj && dj.status === "run" && dj.cur && dj.curUrl === it.url);
      rowEls.set(it.url, { meta: metaEl, bar: barEl, fill: fillEl, hasSkip });
      if (hasSkip) {
        // 지금 받는 곡만 멈추고 다음 곡으로 넘어간다 (위쪽 큰 버튼은 전체 중단)
        const skip = el("button", "fix sm", dj.skip ? "멈추는 중…" : "이 곡만 중단 (다음 곡으로)");
        skip.disabled = dj.skip || dj.stop;
        skip.addEventListener("click", () => {
          dj.skip = true;
          NativeDL.cancel(dj.cur);
          renderList();
        });
        row.appendChild(skip);
      }
      if ((it.kind === "stream" && nativeStatus !== "ok") || (st && st.cls === "err")) {
        const fix = el("button", "fix sm", "다른 방법으로 받기 ›");
        fix.addEventListener("click", () => copyCommand(it));
        row.appendChild(fix);
      }
      box.appendChild(row);
    });

    if (focusUrl) {
      for (const inp of box.querySelectorAll("input.nm")) {
        if (inp.dataset.url === focusUrl) {
          inp.focus();
          try {
            inp.setSelectionRange(ss, se);
          } catch (e) {}
          break;
        }
      }
    }
  }
  function renderAll() {
    renderTop();
    renderFolder();
    renderFmt();
    renderHead();
    renderList();
    renderGo();
    renderStream();
    renderStrip();
    if (qOpen) renderQueue();
  }
  function scheduleList() {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      if (!dragging) renderList();
    });
  }
  function setRow(url, text, cls, pct) {
    const prev = rowState.get(url);
    const nextCls = cls || "";
    rowState.set(url, { text, cls: nextCls, pct });
    if (nextCls === "err") ErrLog.add(shortName(url) + " · " + text);
    const h = rowEls.get(url);
    const dj = tabJob("direct");
    const wantSkip = !!(dj && dj.status === "run" && dj.cur && dj.curUrl === url);
    const needBtn = nextCls === "err" || (prev && prev.cls === "err") || (h && wantSkip !== h.hasSkip);
    const sameBar = h && (typeof pct === "number") === !!h.bar;
    if (h && !dragging && !needBtn && sameBar) {
      h.meta.textContent = text;
      h.meta.className = "meta" + (nextCls ? " " + nextCls : "");
      if (h.fill && typeof pct === "number") h.fill.style.width = Math.max(0, Math.min(100, pct)) + "%";
      return;
    }
    scheduleList();
  }

  // ---------- 동작 ----------
  function sendBg(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(Object.assign({ tabId: tab.id }, msg), () => {
          void chrome.runtime.lastError;
          resolve();
        });
      } catch (e) {
        resolve();
      }
    });
  }
  async function removeUrls(urls) {
    urls.forEach((u) => {
      delete names[u];
      selected.delete(u);
      rowState.delete(u);
    });
    saveNames();
    items = items.filter((i) => !urls.includes(i.url)); // 받는 중에는 저장소가 비어도 목록을 지키므로(loadTabData), 지운 것은 여기서도 바로 뺀다
    await sendBg({ type: "remove", urls });
  }
  function removeItem(it) {
    return removeUrls([it.url]);
  }
  async function clearAll() {
    await removeUrls(items.map((i) => i.url));
    jobs.forEach((j) => {
      if (tab && j.tabId === tab.id && !isActive(j)) j.dismiss = true; // 끝난 작업의 "다 받았어요" 표시를 치운다 (대기열 기록에는 남는다)
    });
    sb.ver++;
    say("goMsg", "");
    renderAll();
  }
  async function pruneUnselected() {
    const gone = items.filter((i) => !selected.has(i.url)).map((i) => i.url);
    if (!gone.length) {
      say("goMsg", "지울 곡이 없어요");
      return;
    }
    await removeUrls(gone);
    say("goMsg", gone.length + "곡을 목록에서 지웠어요");
  }
  function applyOrder(urls) {
    const map = new Map(items.map((i) => [i.url, i]));
    items = urls.map((u) => map.get(u)).filter(Boolean);
    renderAll();
    return sendBg({ type: "setOrder", urls });
  }
  function moveItem(from, to, after) {
    const urls = items.map((i) => i.url).filter((u) => u !== from);
    let idx = urls.indexOf(to);
    if (idx < 0) return;
    if (after) idx++;
    urls.splice(idx, 0, from);
    return applyOrder(urls);
  }
  function sortItems(kind) {
    const arr = items.slice();
    const direct = (x) => (x.kind === "direct" ? 0 : 1);
    if (kind === "name") arr.sort((a, b) => direct(a) - direct(b) || baseName(a).localeCompare(baseName(b), "ko", { numeric: true }));
    else if (kind === "time") arr.sort((a, b) => (a.time || 0) - (b.time || 0));
    else {
      const sgn = kind === "durAsc" ? 1 : -1;
      arr.sort((a, b) => {
        const da = a.dur === undefined ? Infinity : a.dur;
        const db = b.dur === undefined ? Infinity : b.dur;
        if (da === db) return 0;
        if (da === Infinity) return 1;
        if (db === Infinity) return -1;
        return (da - db) * sgn;
      });
    }
    return applyOrder(arr.map((x) => x.url));
  }
  function buildCmd(item) {
    const parts = ["python", q(cfg.script), q(item.url)];
    if (cfg.referer && tab && tab.url) parts.push("--referer", q(tab.url));
    // 폴더 이름은 패널의 "저장 폴더 이름", 파일 이름은 수집기가 평소 쓰던 이름 그대로 (곡 제목을 직접 넣었으면 그 제목)
    parts.push("--folder", q(folderName()));
    const own = names[item.url];
    parts.push("--name", q(item.kind === "direct" || (own && own.trim()) ? baseName(item) : folderName()));
    return parts.join(" ");
  }
  async function copyCommand(it) {
    if (!cfg.script) {
      pendingFix = it;
      $("pathCard").hidden = false;
      say("pathMsg", "");
      $("pathIn").focus();
      $("pathCard").scrollIntoView({ block: "center" });
      return;
    }
    const ok = await copyText(buildCmd(it));
    say(
      "goMsg",
      ok ? "복사했어요! 시작 메뉴에서 cmd를 열고 붙여넣기(우클릭) → Enter" : "복사하지 못했어요",
      ok ? "ok" : "err"
    );
  }
  async function savePath() {
    let v = $("pathIn").value.trim().replace(/^["']+|["']+$/g, "");
    if (!/\.py$/i.test(v)) {
      say("pathMsg", "audio_downloader.py 파일의 경로가 아닌 것 같아요. 다시 확인해 주세요.", "err");
      return;
    }
    cfg.script = v;
    saveCfg();
    $("pathCard").hidden = true;
    renderFmt();
    if (pendingFix) {
      const it = pendingFix;
      pendingFix = null;
      await copyCommand(it);
    }
  }

  // 일반 다운로드 (변환 없음)
  function startDirect(job, it) {
    return new Promise((resolve) => {
      const filename = relDir(job) + "/" + it.name + "." + it.ext;
      chrome.downloads.download({ url: it.url, filename, conflictAction: "uniquify", saveAs: false }, (id) => {
        if (chrome.runtime.lastError || id === undefined) {
          const m = chrome.runtime.lastError ? chrome.runtime.lastError.message : "알 수 없는 오류";
          setRow(it.url, "시작하지 못했어요: " + m, "err");
          resolve(false);
          return;
        }
        dlMap.set(id, { url: it.url, blobUrl: null, done: resolve });
        setRow(it.url, "다운로드 중…", "");
      });
    });
  }
  // 연결 프로그램이 없을 때: 브라우저가 받아서 고른 저장 폴더에 바로 쓴다 (ZIP 받기와 같은 방식, 다운로드 기록이 안 쌓인다)
  async function saveToFolder(job, it) {
    const ctl = new AbortController();
    const cancel = () => ctl.abort();
    job.stopWorker = cancel;
    job.live = { pct: 0, text: "" };
    try {
      setRow(it.url, "다운로드 중…", "", 0);
      const res = await fetch(it.url, { credentials: "include", signal: ctl.signal });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const total = Number(res.headers.get("content-length")) || it.size || 0;
      const chunks = (async function* () {
        const reader = res.body.getReader();
        let got = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          got += value.length;
          const pct = total ? Math.min(99, Math.floor((got / total) * 100)) : 0;
          job.live = { pct, text: (got / 1048576).toFixed(1) + "MB" };
          setRow(it.url, "다운로드 중… " + job.live.text, "", pct);
          renderDlFoot();
          yield value;
        }
      })();
      await SaveDir.writeStreamToDir(job.save.dir, relDir(job) + "/" + it.name + "." + it.ext, chunks);
      setRow(it.url, "저장 완료", "ok");
      return true;
    } catch (e) {
      if (ctl.signal.aborted) setRow(it.url, "중단했어요", "");
      else {
        job.lastErr = (e && e.message) || String(e);
        setRow(it.url, "받지 못했어요: " + job.lastErr, "err");
      }
      return false;
    } finally {
      if (job.stopWorker === cancel) job.stopWorker = null;
    }
  }
  // 연결 프로그램(파이썬)으로 한 곡 받기. 끝날 때까지 기다린다. 저장 위치는 고른 저장 폴더(연결 프로그램이 아는 같은 폴더).
  const pyJobs = new Map(); // 요청 번호 -> 알림이 올 때마다 부르는 함수
  let pyId = 100000;
  function startViaPython(job, it, last) {
    return new Promise((resolve) => {
      const id = ++pyId;
      job.cur = id;
      job.curUrl = it.url;
      job.skip = false;
      job.live = { pct: 0, text: "" };
      renderGo();
      const res = { saved: "", err: "", scan: "", code: 0 };
      pyJobs.set(id, (m) => {
        if (m.type === "event" && m.event) {
          const e = m.event;
          if (e.event === "done") {
            res.saved = e.folder || "";
            res.scan = e.scan || "";
            job.out = e.folder || job.out;
          } else if (e.event === "error") {
            res.err = e.message || "";
            res.code = e.code || 0;
          } else if (e.event === "progress") {
            const pct = e.total ? Math.min(99, Math.floor((e.done / e.total) * 100)) : undefined;
            const left = e.total && e.eta ? " · 남은 시간 약 " + (e.eta >= 60 ? Math.floor(e.eta / 60) + "분 " : "") + (e.eta % 60) + "초" : "";
            job.live = { pct: pct || 0, text: e.mb + "MB · " + e.mbps + "MB/s" + left };
            renderDlFoot();
            scheduleQueue();
            setRow(it.url, "다운로드 중… " + e.mb + "MB" + (e.total ? " / " + (e.total / 1048576).toFixed(1) + "MB (" + pct + "%)" : "") + " · " + e.mbps + "MB/s" + left, "", pct);
          }
          return;
        }
        if (m.type === "exit" || m.type === "error") {
          pyJobs.delete(id);
          if (job.cur === id) job.cur = 0;
          const good = m.type === "exit" && m.code === 0 && !!res.saved;
          if (m.cancelled) {
            setRow(it.url, job.skip && !job.stop ? "이 곡은 중단했어요 (받던 건 지웠어요)" : "중단했어요 (받던 건 지웠어요)", "");
            return resolve(false);
          }
          if (good) setRow(it.url, "저장 완료" + ({ clean: " · 바이러스 검사: 이상 없음", unavailable: " · 바이러스 검사: 못 했어요" }[res.scan] || ""), res.scan === "unavailable" ? "" : "ok");
          else {
            const why = res.err || m.message || "종료 번호 " + m.code;
            diagNote("파이썬 받기 실패: " + noQuery(it.url) + " · " + why);
            if (/연결하지 못했어요/.test(why)) {
              // 통신사가 파이썬의 접속만 끊는 경우(크롬은 VPN 등으로 열림): 호스트를 기억해 다음 곡부터 바로 우회한다
              try { blockedHosts.add(new URL(it.url).host); } catch (x) {}
              setRow(it.url, "파이썬 접속이 막혀서 크롬으로 받아요…", "");
              return viaChrome(job, it).then(resolve);
            }
            if (m.code === 4 || res.code === 4 || /위협/.test(why)) job.threat = true;
            setRow(it.url, "받지 못했어요: " + why, "err");
            job.lastErr = why;
          }
          resolve(good);
        }
      });
      setRow(it.url, "다운로드 중…", "");
      const ok = NativeDL.start({
        id,
        url: it.url,
        referer: it.ref || job.tabUrl || "",
        outdir: job.save.pyOut,
        folder: job.folder,
        name: it.name,
        mp3: job.mp3, // 설정이 MP3 변환이면 wav·m4a 등은 파이썬이 원본 음질에 맞춰 mp3로 바꾼다(이미 mp3면 그대로)
        threads: 12,
        popup: last, // 알림 창은 마지막 곡이 끝날 때 한 번만
      });
      if (!ok) {
        pyJobs.delete(id);
        setRow(it.url, "연결 프로그램에 요청을 보내지 못했어요", "err");
        resolve(false);
      }
    });
  }
  // 크롬이 받고(다운로드 폴더 안의 같은 이름 폴더), 다 받으면 연결 프로그램이 Defender 검사 후 고른 저장 폴더로 옮긴다
  function viaChrome(job, it) {
    return new Promise((resolve) => {
      const filename = job.folder + "/" + it.name + "." + it.ext;
      chrome.downloads.download({ url: it.url, filename, conflictAction: "uniquify", saveAs: false }, (id) => {
        if (chrome.runtime.lastError || id === undefined) {
          const m = chrome.runtime.lastError ? chrome.runtime.lastError.message : "알 수 없는 오류";
          diagNote("크롬 받기 시작 실패: " + noQuery(it.url) + " · " + m);
          setRow(it.url, "크롬으로도 시작하지 못했어요: " + m, "err");
          return resolve(false);
        }
        setRow(it.url, "크롬으로 받는 중…", "");
        dlMap.set(id, {
          url: it.url,
          blobUrl: null,
          after: (ok) => {
            if (!ok) {
              setRow(it.url, "크롬으로도 받지 못했어요 (사이트가 막고 있어요)", "err");
              return resolve(false);
            }
            chrome.downloads.search({ id }, (items) => {
              const d = items && items[0];
              if (!d || !d.filename) {
                setRow(it.url, "받았지만 파일 위치를 알 수 없어요 (다운로드 폴더를 확인하세요)", "err");
                return resolve(false);
              }
              const jid = ++pyId;
              pyJobs.set(jid, (m) => {
                if (m.type !== "finished" && m.type !== "error") return;
                pyJobs.delete(jid);
                if (m.type === "finished") {
                  job.out = m.folder || job.out;
                  setRow(it.url, "저장 완료 · 크롬으로 받음" + ({ clean: " · 바이러스 검사: 이상 없음", unavailable: " · 바이러스 검사: 못 했어요" }[m.scan] || ""), m.scan === "unavailable" ? "" : "ok");
                  return resolve(true);
                }
                if (m.code === 4 || /위협/.test(m.message || "")) job.threat = true;
                diagNote("크롬 받은 파일 옮기기 실패: " + (m.message || ""));
                setRow(it.url, "받았지만 옮기지 못했어요: " + (m.message || "") + " (파일: " + d.filename + ")", "err");
                resolve(false);
              });
              const sent = NativeDL.finish({ id: jid, path: d.filename, outdir: job.save.pyOut, folder: job.folder, name: it.name, size: d.totalBytes > 0 ? d.totalBytes : 0, mp3: job.mp3 });
              if (!sent) {
                pyJobs.delete(jid);
                setRow(it.url, "받았지만 연결 프로그램에 옮기기를 맡기지 못했어요 (파일: " + d.filename + ")", "err");
                resolve(false);
              }
            });
          },
        });
      });
    });
  }
  function saveBlob(job, it, blobUrl) {
    return new Promise((resolve) => {
      const filename = relDir(job) + "/" + it.name + ".mp3";
      chrome.downloads.download({ url: blobUrl, filename, conflictAction: "uniquify", saveAs: false }, (id) => {
        if (chrome.runtime.lastError || id === undefined) {
          URL.revokeObjectURL(blobUrl);
          const m = chrome.runtime.lastError ? chrome.runtime.lastError.message : "알 수 없는 오류";
          setRow(it.url, "저장하지 못했어요: " + m, "err");
          resolve(false);
          return;
        }
        dlMap.set(id, { url: it.url, blobUrl, done: resolve });
        setRow(it.url, "MP3 저장 중…", "");
      });
    });
  }
  // WAV -> MP3 변환 후 저장 (연결 프로그램이 없을 때만 브라우저에서 변환)
  function convertAndSave(job, it) {
    return new Promise((resolve) => {
      if (!engineOK) {
        setRow(it.url, "MP3 변환 엔진이 필요해요. 위의 '설치 방법'을 눌러 보세요.", "err");
        resolve(false);
        return;
      }
      let w;
      try {
        w = new Worker("convert-worker.js");
      } catch (e) {
        setRow(it.url, "변환을 시작하지 못했어요: " + e.message, "err");
        resolve(false);
        return;
      }
      let settled = false;
      const endWorker = () => {
        if (job.stopWorker === cancelWorker) job.stopWorker = null;
        try {
          w.terminate();
        } catch (e) {}
      };
      const cancelWorker = () => {
        if (settled) return;
        settled = true;
        endWorker();
        setRow(it.url, "중단했어요", "");
        resolve(false);
      };
      job.stopWorker = cancelWorker;
      setRow(it.url, "변환 준비 중…", "", 0);
      w.onmessage = (ev) => {
        if (settled) return;
        const m = ev.data || {};
        if (m.type === "progress") {
          setRow(it.url, "MP3로 줄이는 중 " + m.pct + "% · 창을 닫지 마세요", "", m.pct);
        } else if (m.type === "done") {
          settled = true;
          endWorker();
          if (job.stop) {
            setRow(it.url, "중단했어요", "");
            return resolve(false);
          }
          const blob = new Blob(m.parts, { type: "audio/mpeg" });
          if (job.save.mode !== "folder") return saveBlob(job, it, URL.createObjectURL(blob)).then(resolve);
          SaveDir.writeToDir(job.save.dir, relDir(job) + "/" + it.name + ".mp3", blob).then(
            () => {
              setRow(it.url, "저장 완료", "ok");
              resolve(true);
            },
            (e) => {
              setRow(it.url, (e && e.message) || "저장하지 못했어요", "err");
              resolve(false);
            }
          );
        } else if (m.type === "error") {
          settled = true;
          endWorker();
          setRow(it.url, "변환 실패: " + m.message, "err");
          resolve(false);
        }
      };
      w.onerror = () => {
        if (settled) return;
        settled = true;
        endWorker();
        setRow(it.url, "변환 엔진을 불러오지 못했어요 (lame.min.js 확인)", "err");
        resolve(false);
      };
      w.postMessage({ url: it.url, kbps: job.kbps, total: it.size || 0 });
    });
  }

  // ---------- 대기열: 작업 만들기 / 실행 ----------
  // 곡 묶음 하나(작품 하나)를 "작업"으로 만들어 그 순간의 폴더 이름·곡 이름·출처를 복사해 둔다.
  // 그래서 탭을 옮기거나 목록이 바뀌어도 작업은 영향을 받지 않는다. 작업은 한 번에 하나씩 차례로 받는다.
  const adding = new Set(); // 저장 위치를 정하는 중인 것 (두 번 눌러 두 번 담기지 않게)
  async function enqueueDirect() {
    const list = directs().filter((i) => selected.has(i.url));
    if (!list.length || !tab) return;
    const key = "direct" + tab.id;
    if (adding.has(key)) return;
    const job = {
      id: ++jobSeq,
      kind: "direct",
      code: detectCode(), // 품번 (받기가 끝나면 작업 현황 보드의 Yet 칸으로 보낸다)
      tabId: tab.id,
      tabUrl: tab.url || "",
      folder: folderName(),
      status: "wait",
      kbps: cfg.kbps,
      mp3: effFmt() === "mp3" ? cfg.kbps : 0, // 파이썬으로 받을 때 보내는 값(상한). 0이면 원본 그대로
      idx: 1,
      total: list.length,
      live: { pct: 0, text: "" },
      cur: 0,
      curUrl: "",
      skip: false,
      stop: false,
      threat: false,
      stopWorker: null,
      out: "",
      last: null,
      lastErr: "",
      entries: list.map((it) => ({ url: it.url, ext: it.ext, ref: it.ref || "", size: it.size || 0, name: baseName(it), conv: needsConvert(it), ok: false })),
    };
    say("goMsg", "");
    adding.add(key);
    try {
      job.save = await prepareSave("direct", job.entries.map((e) => e.ext));
    } finally {
      adding.delete(key);
    }
    if (!job.save) return;
    list.forEach((it) => setRow(it.url, WAIT_TEXT, ""));
    jobs.push(job);
    renderAll();
    pump();
  }
  async function execDirect(job) {
    let ok = 0;
    let fail = 0;
    const viaPy = job.save.viaPy && nativeStatus === "ok";
    const toFolder = job.save.mode === "folder";
    const list = job.entries;
    job.stop = false;
    job.threat = false;
    job.idx = 1;
    for (const it of list) {
      if (job.stop) break;
      if (it.ok) {
        // 다시 시도할 때는 이미 저장한 곡을 건너뛴다
        ok++;
        job.idx++;
        continue;
      }
      let host = "";
      try { host = new URL(it.url).host; } catch (x) {}
      // 연결 프로그램이 있으면 wav도 파이썬으로 받아서 변환·저장위치·Defender 검사를 함께 거친다
      const good = viaPy
        ? blockedHosts.has(host)
          ? await viaChrome(job, it)
          : await startViaPython(job, it, it === list[list.length - 1])
        : it.conv
          ? await convertAndSave(job, it)
          : toFolder
            ? await saveToFolder(job, it)
            : await startDirect(job, it);
      if (good) {
        ok++;
        it.ok = true;
      } else fail++;
      job.idx++;
      renderTop();
      scheduleQueue();
      if (!it.conv || viaPy) await sleep(300);
    }
    job.cur = 0;
    job.last = { ok, fail, where: viaPy && job.out ? job.out : toFolder ? job.save.dir.name + " › " + relDir(job) : "" };
    job.status = job.stop ? "stop" : fail > 0 || job.threat ? "fail" : "done";
  }
  async function enqueueStream() {
    const it = streamItem();
    if (!it || nativeStatus !== "ok" || !tab) return;
    const key = "stream" + tab.id;
    if (adding.has(key)) return;
    const rows = sb.tracks || [];
    const useTracks = sb.split && rows.some((r) => r.on);
    const folder = folderName();
    const name = sbFileName(it);
    const job = {
      id: ++jobSeq,
      kind: "stream",
      code: detectCode(),
      tabId: tab.id,
      tabUrl: tab.url || "",
      folder,
      nameIsFolder: name === folder, // 폴더 이름을 대기 중에 고치면 파일 하나로 받는 이름도 같이 바뀐다
      status: "wait",
      nTracks: useTracks ? rows.filter((r) => r.on).length : 1,
      stage: null,
      progress: null,
      note: "",
      err: "",
      errEv: null,
      done: null,
      cur: 0,
      cancelling: false,
      triedReferer: false,
      req: {
        url: it.url,
        referer: cfg.referer && tab.url ? tab.url : "",
        outdir: "",
        name,
        mp3: effFmt() === "mp3" ? cfg.kbps : 0,
        keepFull: useTracks && sb.keep,
        threads: 12,
        tracks: useTracks ? Tracks.toPayload(rows, cfg.numStyle) : undefined,
      },
    };
    say("goMsg", "");
    adding.add(key);
    try {
      job.save = await prepareSave("stream", ["mp3"]); // 스트림은 소리만 저장한다
    } finally {
      adding.delete(key);
    }
    if (!job.save) return;
    job.req.outdir = job.save.pyOut;
    jobs.push(job);
    sb.ver++; // 표를 다시 그려서 받는 동안 입력을 막는다
    renderAll();
    pump();
  }
  function execStream(job) {
    return new Promise((resolve) => {
      const finish = (status) => {
        job.status = status;
        job.cur = 0;
        job.cancelling = false;
        sb.ver++;
        resolve();
      };
      const attempt = (referer) => {
        const id = ++pyId;
        job.cur = id;
        Object.assign(job, { stage: { n: 0, of: 4, text: "연결 중" }, progress: null, err: "", errEv: null, done: null });
        pyJobs.set(id, (m) => {
          if (m.type === "event") {
            const e = m.event || {};
            if (e.event === "stage") {
              job.stage = e;
              if (e.n !== 1) job.progress = null;
            } else if (e.event === "progress") job.progress = e;
            else if (e.event === "resume") job.note = "이어받기: 이미 받은 조각 " + e.skipped + "/" + e.total + "개는 건너뛰었어요";
            else if (e.event === "done") job.done = e;
            else if (e.event === "error") job.errEv = e;
            renderStreamInfo();
            scheduleQueue();
          } else if (m.type === "exit") {
            pyJobs.delete(id);
            diagNote("받기 끝: 종료 번호 " + m.code + (m.cancelled ? " (중단)" : "") + (job.errEv ? " · 오류=" + job.errEv.message : ""));
            if (m.cancelled) {
              job.note = "멈췄어요. 받던 조각은 지웠어요. [받기]를 누르면 처음부터 받아요";
              return finish("stop");
            }
            if (m.code === 0 && job.done) {
              job.note = "";
              return finish("done");
            }
            const ev = job.errEv;
            if (ev && ev.http === 403 && !ev.referer && !job.triedReferer && job.tabUrl) {
              // 사이트가 출처(Referer)를 확인하는 경우: 한 번 자동으로 붙여서 다시 시도한다
              job.triedReferer = true;
              job.note = "사이트가 막아서 출처를 붙여 다시 시도해요…";
              return attempt(job.tabUrl);
            }
            job.err = (ev && ev.message) || "받지 못했어요 (종료 번호 " + m.code + ")";
            if (ev && ev.http === 403) job.err += " — 사이트 페이지를 새로고침하고 재생한 뒤 다시 받아 보세요.";
            finish("fail");
          } else if (m.type === "error") {
            pyJobs.delete(id);
            job.err = /연결이 끊겼어요/.test(m.message || "") ? "연결 프로그램과 연결이 끊겼어요. 받은 조각은 보관돼 있어서, 다시 연결한 뒤 받으면 이어서 받아요." : m.message || "받지 못했어요";
            finish("fail");
          }
        });
        const req = Object.assign({}, job.req, { id, referer, folder: job.folder, name: job.nameIsFolder ? job.folder : job.req.name });
        if (!NativeDL.start(req)) {
          pyJobs.delete(id);
          job.err = "연결 프로그램에 요청을 보내지 못했어요. [다시 확인]을 눌러 보세요.";
          nativeStatus = "lost";
          finish("fail");
        }
      };
      attempt(job.req.referer);
    });
  }
  let pumping = false;
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      for (;;) {
        const job = jobs.find((j) => j.status === "wait");
        if (!job) break;
        job.status = "run";
        renderAll();
        try {
          await (job.kind === "direct" ? execDirect(job) : execStream(job));
        } catch (e) {
          job.err = String((e && e.message) || e);
          diagNote("작업 오류: " + job.err);
        }
        if (job.status === "run") job.status = "fail";
        if (job.status === "fail" && job.err) ErrLog.add(job.folder + " · " + job.err);
        renderAll();
        if (job.status === "done" && !job.threat) sendToBoard(job); // 기다리지 않는다. 다음 작품을 바로 이어서 받는다
      }
    } finally {
      pumping = false;
    }
    renderAll();
  }
  // 다 받은 작품의 품번을 "작업 현황 보드"(다른 크롬 확장, Tool\RJ+Todo)의 Yet 칸으로 보낸다. 보드의 확장 ID는 이름으로 찾는다.
  // 보드는 RJ·BJ 품번만 받는다. 보드가 없거나 꺼져 있으면 건너뛰고 진단 기록에만 남긴다.
  const BOARD_NAME = "작업 현황 보드";
  async function sendToBoard(job) {
    if (!job.code || !/^(RJ|BJ)/.test(job.code)) return;
    try {
      const all = await chrome.management.getAll();
      const b = all.find((x) => x.name === BOARD_NAME && x.enabled);
      if (!b) {
        job.board = "none";
        diagNote("작업 현황 보드를 찾지 못해 Yet에 못 넣었어요 (" + job.code + ")");
      } else {
        const r = await chrome.runtime.sendMessage(b.id, { type: "yet", rj: job.code });
        job.board = r && r.ok ? "ok" : "fail";
        diagNote("작업 현황 보드 Yet: " + job.code + " → " + (r && r.ok ? (r.moved ? "옮김" : r.dup ? "이미 Yet" : "추가") : "실패 " + ((r && r.error) || "")));
      }
    } catch (e) {
      job.board = "fail";
      diagNote("작업 현황 보드에 보내지 못했어요 (" + job.code + "): " + ((e && e.message) || e));
    }
    scheduleQueue();
  }
  const WAIT_TEXT = "⏳ 대기 중";
  function clearWaitRows(j) {
    if (j.kind !== "direct") return;
    j.entries.forEach((e) => {
      const st = rowState.get(e.url);
      if (st && st.text === WAIT_TEXT) rowState.delete(e.url);
    });
  }
  function stopJob(j) {
    if (j.status !== "run") return;
    if (j.kind === "direct") j.stop = true;
    else j.cancelling = true;
    if (j.stopWorker) j.stopWorker();
    if (j.cur) NativeDL.cancel(j.cur);
    renderAll();
  }
  function removeJob(j) {
    if (j.status === "run") return;
    const i = jobs.indexOf(j);
    if (i >= 0) jobs.splice(i, 1);
    clearWaitRows(j);
    sb.ver++;
    renderAll();
  }
  function moveJob(j, d) {
    const w = jobs.filter((x) => x.status === "wait");
    const o = w[w.indexOf(j) + d];
    if (!o) return;
    const a = jobs.indexOf(j);
    const b = jobs.indexOf(o);
    jobs[a] = o;
    jobs[b] = j;
    renderAll();
  }
  async function retryJob(j) {
    if (isActive(j) || adding.has(j)) return;
    // 다시 누른 김에 저장 위치를 새로 확인한다 (폴더를 바꿨거나 권한이 풀렸을 수 있다)
    adding.add(j);
    let save;
    try {
      save = await prepareSave(j.kind, j.kind === "direct" ? j.entries.map((e) => e.ext) : ["mp3"]);
    } finally {
      adding.delete(j);
    }
    if (!save) return openQueue(false); // 이유는 아래 화면에 나온다
    j.save = save;
    if (j.kind === "stream") j.req.outdir = save.pyOut;
    if (j.kind === "direct") {
      Object.assign(j, { idx: 1, live: { pct: 0, text: "" }, cur: 0, skip: false, stop: false, last: null, lastErr: "" });
      j.entries.filter((e) => !e.ok).forEach((e) => setRow(e.url, WAIT_TEXT, ""));
    } else Object.assign(j, { stage: null, progress: null, note: "", err: "", errEv: null, done: null, triedReferer: false });
    j.board = "";
    j.status = "wait";
    j.dismiss = false;
    sb.ver++;
    renderAll();
    pump();
  }

  // ---------- 제목 붙여넣기 ----------
  function cleanLines(text) {
    const dur = /\d{1,2}:\d{2}(:\d{2})?/;
    return text
      .split(/\r?\n/)
      .map((s) => s.replace(/ /g, " ").trim())
      .filter(Boolean)
      .filter((s) => !new RegExp("^" + dur.source + "$").test(s) && !/^\d+$/.test(s))
      .map((s) =>
        s
          .replace(new RegExp("\\s+" + dur.source + "\\s*$"), "")
          .replace(new RegExp("^" + dur.source + "\\s+"), "")
          .trim()
      )
      .filter(Boolean);
  }
  function applyTitles() {
    const lines = cleanLines($("paste").value);
    const d = directs();
    if (!lines.length) {
      say("pasteMsg", "먼저 곡 목록을 붙여넣어 주세요.", "err");
      return;
    }
    if (!d.length) {
      say("pasteMsg", "아직 찾은 곡이 없어요.", "err");
      return;
    }
    const n = Math.min(lines.length, d.length);
    for (let i = 0; i < n; i++) {
      let line = lines[i];
      if (!/^[【\[(]/.test(line)) {
        line = line.replace(/^[0-9０-９]+[.)．、\-\s]+/, "");
        line = numLabel(i + 1, d.length) + line;
      }
      names[d[i].url] = line;
    }
    saveNames();
    let msg = n + "곡에 적용했어요.";
    let cls = "ok";
    if (lines.length !== d.length) {
      msg = "붙여넣은 줄 " + lines.length + "개, 찾은 곡 " + d.length + "개 — 확인해 주세요";
      cls = "";
    }
    say("pasteMsg", msg, cls);
    $("pasteMsg").className = "msg" + (cls ? " " + cls : "");
    renderList();
  }

  // ---------- 스트림 받기 (연결 프로그램: native_host.py -> audio_downloader.py) ----------
  // 지금 보는 탭의 트랙 표 상태. 받기 진행(단계·진행률·오류·완료)은 대기열의 작업(job)에 있고, 이 탭의 가장 최근 스트림 작업을 tabJob("stream")으로 본다
  const sb = { ver: 0, tracks: null, source: "", split: true, keep: false, pasteOpen: false, reading: false, readKey: "" };
  let nativeStatus = "unknown"; // unknown | checking | ok | missing | lost
  let tblBuilt = "";

  function streamItem() {
    for (let i = items.length - 1; i >= 0; i--) if (items[i].kind === "stream") return items[i];
    return null;
  }
  // 이 탭의 스트림 작업이 대기 중이거나 받는 중인가 (표를 고칠 수 없게 잠근다)
  function sbRunning() {
    const j = tabJob("stream");
    return !!j && isActive(j);
  }
  // 저장 파일 이름: 직접 고친 이름이 있으면 그것, 없으면 저장 폴더 이름
  function sbFileName(it) {
    const own = names[it.url];
    return own && own.trim() ? sanitize(own) : folderName();
  }
  function resetStream() {
    Object.assign(sb, { tracks: null, source: "", pasteOpen: false, reading: false, readKey: "" });
    sb.ver++;
  }
  // 진단 기록: 최근 일어난 일을 모아 두었다가 "진단 복사" 버튼으로 한 번에 복사한다
  const diagLog = [];
  function diagNote(text) {
    diagLog.push(new Date().toLocaleTimeString("ko-KR") + " " + text);
    if (diagLog.length > 40) diagLog.shift();
    if (/실패|오류|못|끊/.test(text) && !/^받기 끝/.test(text)) ErrLog.add(text); // 스트림 받기 실패는 pump가 남긴다
  }
  const noQuery = (u) => String(u || "").split("?")[0]; // 주소 뒤의 ?토큰은 복사하지 않는다
  function buildDiag() {
    const nat = NativeDL.info || {};
    const L = [
      "[오디오 주소 수집기 진단] v" + chrome.runtime.getManifest().version + " · " + new Date().toLocaleString("ko-KR"),
      "탭: " + noQuery(tab && tab.url),
      "연결 프로그램: " + nativeStatus + (nativeStatus === "ok" ? " (v" + (nat.version || "?") + ", python " + (nat.python || "?") + ")" : diagHello ? " · 이유: " + (diagHello || "없음") : ""),
      "설정: script=" + (cfg.script || "(비어 있음)") + " · referer=" + cfg.referer,
      "저장: " + shared.saveMode + " · 폴더=" + (saveDir ? saveDir.name : "(안 골랐음)") + " · 연결 프로그램 폴더=" + (hostRoot || "(모름)") + " (" + (pair || "확인 전") + ")",
      "저장 폴더 이름: " + folderName(),
      "목록 " + items.length + "개:",
    ];
    items.forEach((it) => L.push("  - " + it.kind + " " + noQuery(it.url) + " → " + ((rowState.get(it.url) || {}).text || "대기")));
    const sj = tabJob("stream");
    if (sj) L.push("스트림 받기: 상태=" + sj.status + (sj.stage ? " · 단계=" + sj.stage.n + "/" + sj.stage.of + " " + sj.stage.text : "") + (sj.progress ? " · " + sj.progress.mb + "MB " + sj.progress.mbps + "MB/s" : "") + (sj.err ? " · 오류=" + sj.err : ""));
    L.push("대기열 " + jobs.length + "개:");
    jobs.forEach((j) => L.push("  - #" + j.id + " " + j.kind + " " + j.status + " · " + j.folder + (j.err || j.lastErr ? " · 오류=" + (j.err || j.lastErr) : "")));
    L.push("최근 기록:");
    diagLog.forEach((s) => L.push("  " + s));
    return L.join("\n");
  }
  let diagHello = "";
  let lastHelloTry = 0;
  function ensureNative() {
    if (nativeStatus === "ok" || nativeStatus === "checking") return;
    // 끊긴 뒤(lost·missing)에는 10초에 한 번까지만 다시 확인한다: 연결 프로그램을 새로 켠 경우 [받기]만 눌러도 붙게.
    // (매번 다시 하면 hello 답 -> renderAll -> hello 로 끝없이 도는 고리가 된다)
    const now = Date.now();
    if (now - lastHelloTry < 10000) return;
    lastHelloTry = now;
    nativeStatus = "checking";
    NativeDL.hello().then((r) => {
      nativeStatus = r.ok ? "ok" : "missing";
      diagHello = r.reason || "";
      diagNote("연결 프로그램 확인: " + nativeStatus + (r.reason ? " (" + r.reason + ")" : ""));
      renderAll();
      if (r.ok) checkPair();
    });
  }
  async function recheckNative() {
    NativeDL.reset();
    nativeStatus = "checking";
    lastHelloTry = Date.now();
    say("sbSetupMsg", "확인 중…");
    const r = await NativeDL.hello();
    nativeStatus = r.ok ? "ok" : "missing";
    diagHello = r.reason || "";
    diagNote("연결 프로그램 다시 확인: " + nativeStatus + (r.reason ? " (" + r.reason + ")" : ""));
    say("sbSetupMsg", r.ok ? "연결됐어요!" : "아직 연결되지 않았어요. 설치.bat 실행 → 확장 새로고침 순서를 확인해 주세요.", r.ok ? "ok" : "err");
    renderAll();
  }

  // 페이지 글자에서 트랙 리스트(시간 + 제목)를 자동으로 찾는다
  async function readPageTracks(force) {
    if (!streamItem() || !tab || !/^https?:/i.test(tab.url || "")) return;
    const key = tab.id + "|" + tab.url;
    if (!force && sb.readKey === key) return;
    sb.readKey = key;
    sb.reading = true;
    let rows = [];
    try {
      const res = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => (document.body ? document.body.innerText : "").slice(0, 400000) });
      rows = Tracks.extractFromPageText((res && res[0] && res[0].result) || "");
    } catch (e) {}
    if (sb.readKey !== key) return;
    sb.reading = false;
    if (rows.length && (force || sb.source !== "paste")) {
      sb.tracks = rows.map((r) => ({ start: r.start, title: r.title, on: true }));
      sb.ver++;
      sb.source = "page";
      sb.pasteOpen = false;
    } else if (!sb.tracks) {
      sb.source = "none";
    }
    renderStream();
  }
  function applyPaste() {
    const rows = Tracks.parseText($("sbPaste").value);
    if (rows.length < 2) {
      $("sbNote").textContent = "시간이 적힌 줄을 2개 이상 찾지 못했어요. 예: 00:00:00 Track01";
      return;
    }
    sb.tracks = rows.map((r) => ({ start: r.start, title: r.title, on: true }));
    sb.ver++;
    sb.source = "paste";
    sb.pasteOpen = false;
    renderStream();
  }

  function renderTable() {
    const box = $("sbTable");
    const rows = sb.tracks || [];
    box.hidden = !rows.length;
    const sig = sb.ver + "|" + (sbRunning() ? 1 : 0);
    if (tblBuilt === sig) return; // 구조가 같으면 다시 그리지 않는다 (입력 중인 칸의 커서가 날아가지 않게)
    tblBuilt = sig;
    box.textContent = "";
    rows.forEach((r) => {
      const row = el("div", "tr trow" + (r.on ? "" : " off"));
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = r.on;
      cb.disabled = sbRunning();
      cb.setAttribute("aria-label", "이 곡 저장");
      cb.addEventListener("change", () => {
        r.on = cb.checked;
        row.classList.toggle("off", !r.on);
        renderStreamInfo();
      });
      const ti = document.createElement("input");
      ti.type = "text";
      ti.value = r.title;
      ti.disabled = sbRunning();
      ti.title = "눌러서 제목을 고칠 수 있어요";
      ti.addEventListener("input", () => {
        r.title = ti.value;
      });
      row.append(cb, el("span", "tm", Tracks.fmtTime(r.start)), ti);
      box.appendChild(row);
    });
  }
  // 아래 고정 막대: 진행 막대, 상태 줄, 받기/중단 버튼
  function renderStreamInfo() {
    const rows = sb.tracks || [];
    const missing = nativeStatus === "missing" || nativeStatus === "lost";
    const running = sbRunning();
    const sj = tabJob("stream");
    $("sbInfo").hidden = !rows.length;
    if (rows.length) $("sbInfo").textContent = "✓ " + Tracks.summary(rows) + " · 제목은 눌러서 고쳐요";
    $("sbSplitRow").hidden = !rows.length;
    $("sbKeepRow").hidden = !rows.length || !sb.split;
    $("sbSplit").checked = sb.split;
    $("sbKeep").checked = sb.keep;
    $("sbSplit").disabled = running;
    $("sbKeep").disabled = running;

    const nOn = rows.filter((r) => r.on).length;
    const useTracks = sb.split && nOn > 0;
    const go = $("sbGo");
    const waiting = !!sj && sj.status === "wait";
    go.hidden = running;
    $("sbCancel").hidden = !running;
    $("sbCancel").disabled = !!sj && !!sj.cancelling;
    $("sbCancel").textContent = waiting ? "⏳ 대기 중 · 누르면 빼기" : sj && sj.cancelling ? "멈추는 중…" : "중단 (받은 조각은 지워요)";
    if (missing) {
      go.textContent = "설치가 필요해요";
      go.disabled = true;
    } else if (nativeStatus !== "ok") {
      go.textContent = "연결 확인 중…";
      go.disabled = true;
    } else if (rows.length && sb.split && nOn === 0) {
      go.textContent = "곡을 선택하세요";
      go.disabled = true;
    } else {
      // 다른 작품이 받는 중이면 이 작업은 줄을 선다
      go.textContent = (sj && sj.status === "done" ? "다시 " : "") + (anyActive() ? "⏳ " : "") + (useTracks ? nOn + "곡으로 잘라서 받기" : "받기 (파일 하나로)");
      go.disabled = false;
    }

    const showBar = (running && !waiting) || (!!sj && sj.status === "done");
    $("sbBar").parentElement.hidden = !showBar;
    const p = sj ? streamProg(sj) : { pct: 0, text: "" };
    $("sbBar").style.width = p.pct + "%";
    say("sbStatus", p.text);
    $("sbNote").textContent = (sj && sj.note) || "";
  }
  function renderStream() {
    const it = streamItem();
    $("streamBox").hidden = !it;
    $("sbFoot").hidden = !it;
    if (!it) return;
    ensureNative();
    readPageTracks(false);
    const missing = nativeStatus === "missing" || nativeStatus === "lost";
    $("sbName").textContent = "· " + shortName(it.url);
    $("sbSetup").hidden = !missing;
    $("sbTracks").hidden = missing;
    $("sbTrkLabel").textContent = sb.reading ? "트랙을 읽는 중…" : sb.source === "page" ? "트랙 (페이지에서 자동으로 읽었어요)" : sb.source === "paste" ? "트랙 (붙여넣은 것)" : "트랙 (시간표를 못 찾았어요 — 없어도 파일 하나로 받을 수 있어요)";
    $("sbPasteWrap").hidden = !sb.pasteOpen;
    const sj = tabJob("stream");
    const err = sj && sj.status === "fail" ? sj.err : "";
    $("sbErr").hidden = !err;
    $("sbErr").textContent = err;
    const d = sj && sj.status === "done" && sj.done;
    $("sbDone").hidden = !d;
    if (d) {
      const scan = { clean: "바이러스 검사: 이상 없음", unavailable: "바이러스 검사: 못 했어요", skipped: "" }[sj.done.scan] || "";
      $("sbDoneText").textContent = sj.done.saved.length + "개 저장했어요" + (scan ? " · " + scan : "") + " · " + sj.done.folder;
      if (!sj.shownDone) {
        sj.shownDone = true;
        try {
          $("sbDone").scrollIntoView({ block: "nearest" });
        } catch (e) {}
      }
    }
    renderTable();
    renderStreamInfo();
  }

  // 연결 프로그램의 알림: 작업(곡 받기·스트림 받기)이 요청 번호로 등록해 둔 함수(pyJobs)에게 넘긴다
  function handleNative(m) {
    if (!m) return;
    if (m.type === "disconnect") {
      Array.from(pyJobs.values()).forEach((fn) => fn({ type: "error", message: "연결 프로그램과 연결이 끊겼어요" }));
      nativeStatus = m.wasOk ? "lost" : "missing";
      renderAll();
    } else if (m.id !== undefined && pyJobs.has(m.id)) {
      pyJobs.get(m.id)(m);
    }
  }

  // ---------- 대기열 화면 ----------
  let qOpen = false;
  let qRaf = 0;
  function scheduleQueue() {
    if (qRaf) return;
    qRaf = requestAnimationFrame(() => {
      qRaf = 0;
      renderStrip();
      if (qOpen) renderQueue();
    });
  }
  const jobName = (j) => j.folder || "audio";
  const jobCount = (j) => (j.kind === "direct" ? j.entries.length + "곡" : j.nTracks > 1 ? j.nTracks + "곡" : "스트림");
  const jobFolderOut = (j) => (j.kind === "direct" ? j.out : j.done && j.done.folder) || "";
  // 위쪽 줄: 지금 받는 작업의 진행 + 대기 개수 + 대기열 열기
  function renderStrip() {
    const run = jobs.find((j) => j.status === "run");
    const waiting = jobs.filter((j) => j.status === "wait").length;
    $("qStrip").hidden = $("qNow").hidden = !run;
    if (run) {
      const p = jobProg(run);
      $("qName").textContent = jobName(run);
      $("qSub").textContent = run.kind === "direct" ? "▶ " + Math.min(run.idx, run.total) + "/" + run.total + "곡" : "▶ " + jobCount(run);
      $("qPct").textContent = p.pct + "%";
      $("qBar").style.width = p.pct + "%";
      $("qMeta").textContent = run.kind === "direct" ? run.live.text : p.text;
      $("qStop").disabled = !!(run.stop || run.cancelling);
    }
    $("qBadge").hidden = !waiting;
    $("qBadge").textContent = waiting || "";
  }
  function qBtn(label, title, fn, cls) {
    const b = el("button", "ib round" + (cls ? " " + cls : ""), label);
    b.title = title;
    b.setAttribute("aria-label", title);
    b.addEventListener("click", fn);
    return b;
  }
  function renderQueue() {
    const box = $("qList");
    const ae = document.activeElement;
    let fid = null;
    let ss = 0;
    let se = 0;
    if (ae && ae.classList && ae.classList.contains("qnm")) {
      fid = ae.dataset.id;
      ss = ae.selectionStart;
      se = ae.selectionEnd;
    }
    box.textContent = "";
    const waiting = jobs.filter((j) => j.status === "wait");
    const order = jobs.filter((j) => j.status === "run").concat(waiting, jobs.filter((j) => !isActive(j)).reverse());
    if (!order.length) {
      const empty = el("div", "big", "대기열이 비어 있어요");
      empty.id = "qEmpty";
      box.appendChild(empty);
    }
    order.forEach((j) => {
      const card = el("div", "qj " + j.status);
      const top = el("div", "row");
      top.appendChild(el("span", "qn " + j.status, { run: "▶", wait: String(waiting.indexOf(j) + 1), done: "✓", fail: "!", stop: "⏹" }[j.status]));
      const mid = el("div", "grow");
      if (j.status === "wait") {
        const nm = document.createElement("input");
        nm.type = "text";
        nm.className = "qnm";
        nm.dataset.id = j.id;
        nm.value = j.folder;
        nm.title = "저장 폴더 이름 (눌러서 고칠 수 있어요)";
        nm.addEventListener("input", () => {
          j.folder = SaveDir.workName(nm.value || "audio");
        });
        mid.appendChild(nm);
      } else mid.appendChild(el("div", "qt", jobName(j)));
      let sub = jobCount(j);
      if (j.status === "run") sub = jobProg(j).text || sub;
      else if (j.status === "done") sub = (j.kind === "direct" ? j.last.ok : j.done.saved.length) + "/" + (j.kind === "direct" ? j.entries.length : j.done.saved.length) + "곡" + (j.kind === "stream" && j.done.scan === "clean" ? " · 검사 이상 없음" : "");
      else if (j.status === "fail") sub = j.err || j.lastErr || "실패";
      else if (j.status === "stop") sub = j.kind === "direct" ? (j.last ? j.last.ok : 0) + "/" + j.entries.length + "곡" : "";
      if (j.status === "done" && j.board) sub += " · 📋" + (j.board === "ok" ? "Yet" : "✕"); // 보드에 넣었는지(✕는 못 넣음, 이유는 진단 복사)
      mid.appendChild(el("div", "mut qs" + (j.status === "fail" ? " err" : ""), sub));
      top.appendChild(mid);
      if (j.status === "run") {
        top.appendChild(el("span", "qpct", jobProg(j).pct + "%"));
        top.appendChild(qBtn("⏹", "중단", () => stopJob(j)));
      } else if (j.status === "wait") {
        top.appendChild(qBtn("▲", "위로", () => moveJob(j, -1)));
        top.appendChild(qBtn("▼", "아래로", () => moveJob(j, 1)));
        top.appendChild(qBtn("✕", "빼기", () => removeJob(j)));
      } else {
        const out = jobFolderOut(j);
        if (out && j.status === "done") top.appendChild(qBtn("📂", "폴더 열기", () => NativeDL.open(out, j.id)));
        if (j.status !== "done") top.appendChild(qBtn("↻", "다시 받기", () => retryJob(j)));
        top.appendChild(qBtn("✕", "목록에서 지우기", () => removeJob(j)));
      }
      card.appendChild(top);
      if (j.status === "run") {
        const bar = el("div", "bigbar");
        const fill = el("div");
        fill.style.width = jobProg(j).pct + "%";
        bar.appendChild(fill);
        card.appendChild(bar);
      }
      box.appendChild(card);
    });
    if (fid) {
      for (const inp of box.querySelectorAll("input.qnm")) {
        if (inp.dataset.id === fid) {
          inp.focus();
          try {
            inp.setSelectionRange(ss, se);
          } catch (e) {}
          break;
        }
      }
    }
  }
  function openQueue(on) {
    qOpen = on;
    document.body.classList.toggle("qmode", on);
    $("qView").hidden = !on;
    $("qBack").setAttribute("aria-selected", !on);
    $("qOpen").setAttribute("aria-selected", on);
    if (on) renderQueue();
  }

  // ---------- 첫 실행 안내 ----------
  const TOUR = [
    { t: "곡을 재생하세요", b: "사이트에서 곡을 재생하면 여기에 저절로 나타나요." },
    { t: "고르고, 제목 붙이기", b: "받을 곡에 체크하세요. 곡 제목은 복사해서 붙여넣으면 순서대로 붙어요." },
    { t: "MP3로 줄이기 (선택)", b: "WAV는 용량이 커요. 'MP3 변환'을 켜면 작게 받아요.", extra: "engine" },
    { t: "받기", b: "고른 저장 폴더 안에 작품 폴더가 만들어져요." },
  ];
  let tourIdx = 0;
  function renderTour() {
    const st = TOUR[tourIdx];
    $("tourStep").textContent = tourIdx + 1 + " / " + TOUR.length;
    $("tourTitle").textContent = st.t;
    $("tourBody").textContent = st.b;
    const ex = $("tourExtra");
    ex.textContent = "";
    if (st.extra === "engine") {
      const b = el("button", "link", "엔진 설치 방법 보기");
      b.addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("audio/guide.html#engine") }));
      ex.appendChild(b);
    }
    $("tourNext").textContent = tourIdx === TOUR.length - 1 ? "시작하기" : "다음";
    $("tourSkip").hidden = tourIdx === TOUR.length - 1;
  }
  function startTour() {
    tourIdx = 0;
    $("settings").hidden = true;
    $("tour").hidden = false;
    renderTour();
  }
  function endTour() {
    $("tour").hidden = true;
    cfg.tourDone = true;
    saveCfg();
  }

  // ---------- 탭 / 이벤트 ----------
  let tabTimer = null;
  function scheduleLoadTab() {
    clearTimeout(tabTimer);
    tabTimer = setTimeout(loadTab, 120);
  }
  async function loadTab() {
    // 받는 중이어도 탭을 따라간다: 작업은 시작할 때 복사해 둔 값으로 받아서 탭을 옮겨도 영향이 없다
    let t;
    if (forcedTab && !isMini) {
      try {
        t = await chrome.tabs.get(Number(forcedTab));
      } catch (e) {}
    } else if (isMini) {
      // 작은 창이 맨 앞이면 lastFocusedWindow가 작은 창 자신이라, 일반 창의 탭만 본다 (zip-picker v1.9.1~1.9.2에서 겪은 문제)
      const all = (await chrome.tabs.query({ active: true, windowType: "normal" })).filter((x) => !/^chrome-extension:/i.test(x.url || ""));
      const w = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
      t = (w && all.find((x) => x.windowId === w.id)) || all[0];
    } else {
      const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      t = tabs[0];
    }
    if (!t) return;
    const changed = !tab || tab.id !== t.id;
    tab = t;
    if (changed) {
      selected.clear();
      seen.clear();
      const keep = activeUrls(); // 대기·받는 중인 곡의 상태 글자는 남긴다 (그 탭으로 돌아오면 보인다)
      for (const u of Array.from(rowState.keys())) if (!keep.has(u)) rowState.delete(u);
      pageNames = {};
      pageNamesKey = "";
      say("goMsg", "");
      say("pasteMsg", "");
      resetStream();
    }
    await loadTabData();
    renderAll();
    readPageNames();
  }

  chrome.downloads.onChanged.addListener((d) => {
    const info = dlMap.get(d.id);
    if (!info || !d.state) return;
    if (info.after) {
      if (d.state.current === "complete" || d.state.current === "interrupted") {
        dlMap.delete(d.id);
        info.after(d.state.current === "complete");
      }
      return;
    }
    if (d.state.current === "complete") {
      setRow(info.url, "저장 완료", "ok");
      if (info.blobUrl) URL.revokeObjectURL(info.blobUrl);
      dlMap.delete(d.id);
      if (info.done) info.done(true);
    } else if (d.state.current === "interrupted") {
      diagNote("크롬 다운로드 중단: " + noQuery(info.url) + " · 이유=" + ((d.error && d.error.current) || "알 수 없음"));
      setRow(info.url, "이 곡은 사이트가 바로 받기를 막고 있어요", "err");
      if (info.blobUrl) URL.revokeObjectURL(info.blobUrl);
      dlMap.delete(d.id);
      if (info.done) info.done(false);
    }
  });
  if (chrome.downloads.onErased) {
    chrome.downloads.onErased.addListener((id) => {
      const info = dlMap.get(id);
      if (!info) return;
      dlMap.delete(id);
      if (info.blobUrl) URL.revokeObjectURL(info.blobUrl);
      if (info.after) info.after(false);
      else if (info.done) info.done(false);
    });
  }

  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area === "session" && tab) {
      if (changes["t" + tab.id] || changes["n" + tab.id] || changes["f" + tab.id]) {
        await loadTabData();
        if (!dragging) renderAll();
        readPageNames();
      }
    } else if (area === "local") {
      let any = false;
      for (const k of Object.keys(SHARED)) {
        if (changes[k] && changes[k].newValue !== undefined) {
          shared[k] = changes[k].newValue;
          any = true;
        }
      }
      if (changes.dirStamp)
        SaveDir.remembered().then((h) => {
          saveDir = h;
          checkPair();
        });
      const next = (changes.audioCfg && changes.audioCfg.newValue) || {};
      for (const k of Object.keys(DEFAULTS)) {
        if (next[k] !== undefined && next[k] !== cfg[k]) {
          cfg[k] = next[k];
          any = true;
        }
      }
      if (any) renderAll();
    }
  });
  chrome.tabs.onActivated.addListener(scheduleLoadTab);
  chrome.tabs.onUpdated.addListener((id, info) => {
    if (tab && id === tab.id && (info.title || info.url)) scheduleLoadTab();
  });
  chrome.windows.onFocusChanged.addListener(scheduleLoadTab);

  // 받는 중에 패널(창)을 닫으면 받기가 취소되니, 닫기 전에 한 번 묻는다 (크롬이 사이드 패널의 X에도 묻는지는 확인 못 함)
  window.addEventListener("beforeunload", (e) => {
    if (anyActive()) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  function bind() {
    $("btnSettings").addEventListener("click", () => {
      $("settings").hidden = !$("settings").hidden;
    });
    $("setBack").addEventListener("click", () => ($("settings").hidden = true));
    window.audioBusy = anyActive; // ZIP 쪽 작은 창 버튼이 묻는다
    if (forcedTab || isMini) $("btnMini").hidden = true; // 이미 탭/작은 창으로 열린 화면
    $("btnMini").addEventListener("click", () => {
      // 사이드바를 닫으면 옆 ZIP 탭의 받기도 멈추므로 같이 본다
      if (anyActive() || (window.parent.zipBusy && window.parent.zipBusy())) return say("goMsg", "받는 중에는 옮길 수 없어요. 끝나거나 멈춘 뒤에 눌러 주세요", "err");
      chrome.windows.create({ url: chrome.runtime.getURL("sidepanel.html") + "?view=audio&mini=1", type: "popup", width: 400, height: 680 }, (w) => {
        if (chrome.runtime.lastError || !w) return say("goMsg", "작은 창을 열지 못했어요", "err");
        try {
          window.top.close(); // 사이드바를 닫는다 (안 닫혀도 문제는 없어요)
        } catch (e) {}
      });
    });
    $("btnTab").addEventListener("click", () => {
      if (anyActive()) return say("goMsg", "받는 중에는 옮길 수 없어요. 끝나거나 멈춘 뒤에 눌러 주세요", "err");
      chrome.tabs.create({ url: chrome.runtime.getURL("sidepanel.html") + "?view=audio" + (tab ? "&tab=" + tab.id : "") });
    });
    $("sbRecheck").addEventListener("click", recheckNative);
    $("sbGo").addEventListener("click", () => {
      const j = tabJob("stream");
      if (j && isActive(j)) return;
      enqueueStream();
    });
    $("sbCancel").addEventListener("click", () => {
      const j = tabJob("stream");
      if (!j) return;
      if (j.status === "wait") removeJob(j);
      else stopJob(j);
    });
    $("qOpen").addEventListener("click", () => openQueue(true));
    $("qBack").addEventListener("click", () => openQueue(false));
    $("qStop").addEventListener("click", () => {
      const run = jobs.find((j) => j.status === "run");
      if (run) stopJob(run);
    });
    $("sbPasteToggle").addEventListener("click", () => {
      sb.pasteOpen = !sb.pasteOpen;
      renderStream();
    });
    $("sbPasteApply").addEventListener("click", applyPaste);
    $("sbRetry").addEventListener("click", () => {
      sb.pasteOpen = false;
      readPageTracks(true);
    });
    $("sbSplit").addEventListener("change", () => {
      sb.split = $("sbSplit").checked;
      renderStreamInfo();
    });
    $("sbKeep").addEventListener("change", () => {
      sb.keep = $("sbKeep").checked;
    });
    $("sbOpen").addEventListener("click", () => {
      const j = tabJob("stream");
      if (j && j.done && j.done.folder) NativeDL.open(j.done.folder, j.id);
    });
    $("folder").addEventListener("input", () => {
      savedFolder = $("folder").value;
      if (tab) chrome.storage.session.set({ [sKey("f")]: savedFolder });
      $("codeChip").hidden = true;
      $("saveName").textContent = folderName();
    });
    $("fmtAuto").addEventListener("click", () => {
      cfg.fmtMode = "auto";
      saveCfg();
      renderAll();
    });
    $("fmtOrig").addEventListener("click", () => {
      cfg.fmtMode = "orig";
      saveCfg();
      renderAll();
    });
    $("fmtMp3").addEventListener("click", () => {
      cfg.fmtMode = "mp3";
      saveCfg();
      renderAll();
    });
    $("kbps").addEventListener("change", () => {
      cfg.kbps = Number($("kbps").value) || 320;
      saveCfg();
    });
    $("numStyle").addEventListener("change", () => {
      cfg.numStyle = $("numStyle").value;
      saveCfg();
      renderAll();
    });
    $("script").addEventListener("input", () => {
      cfg.script = $("script").value.trim();
      saveCfg();
    });
    $("referer").addEventListener("change", () => {
      cfg.referer = $("referer").checked;
      saveCfg();
    });
    $("all").addEventListener("change", () => {
      const on = $("all").checked;
      directs().forEach((i) => {
        if (on) selected.add(i.url);
        else selected.delete(i.url);
      });
      renderHead();
      renderList();
      renderGo();
    });
    $("btnApply").addEventListener("click", applyTitles);
    $("go").addEventListener("click", () => {
      const j = tabJob("direct");
      if (j && j.status === "run") return stopJob(j); // 받는 중이면 전체 중단 버튼이다
      if (j && j.status === "wait") return removeJob(j); // 대기 중이면 빼기
      enqueueDirect();
    });
    $("lnkFolder").addEventListener("click", () => {
      const j = tabJob("direct");
      if (j && j.out) NativeDL.open(j.out, j.id);
      else chrome.downloads.showDefaultFolder();
    });
    $("lnkPick").addEventListener("click", pickSave);
    $("lnkMatch").addEventListener("click", matchHost);
    $("lnkErrLog").addEventListener("click", () => window.parent.openErrLog && window.parent.openErrLog()); // 화면은 ZIP 쪽에 하나
    $("lnkClear").addEventListener("click", clearAll);
    $("lnkPrune").addEventListener("click", pruneUnselected);
    $("sortBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      $("sortMenu").hidden = !$("sortMenu").hidden;
    });
    $("sortMenu").addEventListener("click", (e) => {
      const k = e.target && e.target.dataset && e.target.dataset.sort;
      if (k) {
        $("sortMenu").hidden = true;
        sortItems(k);
      }
    });
    document.addEventListener("click", () => {
      $("sortMenu").hidden = true;
    });
    $("lnkDiag").addEventListener("click", async () => {
      const ok = await copyText(buildDiag());
      say("goMsg", ok ? "진단 내용을 복사했어요. 대화창에 붙여넣어 주세요" : "복사하지 못했어요", ok ? "ok" : "err");
    });
    $("lnkGuide").addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("audio/guide.html") }));
    $("pathSave").addEventListener("click", savePath);
    $("pathLater").addEventListener("click", () => {
      pendingFix = null;
      $("pathCard").hidden = true;
    });
    $("tourNext").addEventListener("click", () => {
      if (tourIdx >= TOUR.length - 1) endTour();
      else {
        tourIdx++;
        renderTour();
      }
    });
    $("tourSkip").addEventListener("click", endTour);
    $("btnTour").addEventListener("click", () => startTour());
    $("lnkEngine").addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("audio/guide.html#engine") }));
  }

  async function init() {
    cfg = Object.assign({}, DEFAULTS, (await chrome.storage.local.get("audioCfg")).audioCfg);
    shared = Object.assign({}, SHARED, await chrome.storage.local.get(SHARED));
    SaveDir.onNote(diagNote);
    saveDir = await SaveDir.remembered();
    engineOK = await checkEngine();
    NativeDL.onMessage(handleNative);
    bind();
    renderFmt();
    await loadTab();
    if (!cfg.tourDone) startTour();
  }
  init();
})();
