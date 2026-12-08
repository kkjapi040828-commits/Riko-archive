(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const DEFAULTS = { autoCancel: true, referer: false, enc: "auto", lastExts: ["mp3"], mp3Only: true, convertWav: true, kbps: 320, minKbps: 256, saveMode: "folder", hostConv: true, hostScan: true, hostBoard: true, splitGroup: true };
  const AUDIO = ["mp3", "wav", "flac", "m4a", "aac", "ogg", "opus", "wma", "m4b", "mp4", "m4v", "avi", "mkv", "webm", "mov", "wmv", "flv", "mpg", "mpeg", "3gp"];
  const IMG = ["png", "jpg", "jpeg", "gif", "webp", "bmp"];
  const collator = new Intl.Collator("ko", { numeric: true, sensitivity: "base" });

  let cfg = Object.assign({}, DEFAULTS);
  const forcedTab = new URLSearchParams(location.search).get("tab"); // 탭으로 열었을 때
  const isMini = new URLSearchParams(location.search).has("mini"); // 작은 창: 탭에 고정하지 않고 일반 창에서 보고 있는 탭을 따라간다
  let tab = null;
  let cands = [];
  let lastTop = "";
  let cur = null; // 지금 보고 있는 ZIP 후보 {url, name, size}
  let zip = null; // {total, entries, files}
  let root = null; // 트리 루트
  let loadToken = 0;
  const sel = new Set();
  const collapsed = new Set();
  const status = new Map(); // 항목 번호 -> {text, cls, pct}
  const stEls = new Map(); // 항목 번호 -> 상태 줄 요소
  const trEls = new Map(); // 항목 번호 -> {row, depth} (전체 트리 재렌더 방지용)
  let savedFolder; // 사용자가 직접 정한 폴더 이름
  const folderMemo = new Map(); // 목록 주소 -> 직접 고친 폴더 이름. 목록을 다시 열어도(탭 전환, 폴더 고르는 창 뒤 등) 고친 이름이 사라지지 않게
  let busy = false; // 받는 중 (대기열을 도는 동안에도 true)
  const QMAX = 5;
  let queue = []; // 받기 대기열: {id, key, cand, code, title, folder, paths, bytes, state, done:Set}
  let queueRun = false;
  let queueStop = false;
  let qSeq = 0;
  let queueNo = 0;
  let queueCur = null; // 지금 받는 대기열 항목
  let stopMode = ""; // 중단 방식: "save"(대기열 저장) | "delete"(받은 파일 지우기)
  let delTarget = null;
  let restoredNote = false;
  let askResolve = null;
  let awakeOn = false;
  let releaseLock = null; // 받는 동안 쥐고 있는 웹 락 (크롬이 안 보이는 창을 얼리지 않게)
  let qSaveT = 0;
  let scanRes = null; // 방금 끝난 받기의 검사 결과 (scanSaved의 반환)
  let runWritten = new Map(); // 이번 받기에서 폴더에 실제로 쓴 파일: 목록 경로 -> 저장 경로
  let queueTotal = 0;
  let loading = false;
  let ctrl = null;
  let lastRun = null; // {dir, ok, fail, id}
  let runIdx = 0;
  let runTotal = 0;
  let lastDlId = null;
  const dismissed = new Map(); // 다 받아서 치운 목록: 주소 -> 치운 시각 (다시 감지되기 전까지 숨김)
  const memo = new Map(); // 화면이 비워질 때 기억해 둔 체크: 목록 주소 -> 고른 파일 경로들 (다시 열리면 복원)
  let saveDir = null; // 사용자가 고른 저장 폴더 핸들
  let runCur = null; // 받기를 시작한 시점의 ZIP (중간에 화면이 바뀌어도 이어서 받기 위해)
  let rafId = 0;
  const dl = new Map(); // 다운로드 id -> {url, resolve, reject}

  // ---------- 유틸 ----------
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function say(id, text, cls) {
    const n = $(id);
    n.textContent = text || "";
    n.className = "msg" + (cls ? " " + cls : "");
    if (id === "goMsg") say("setMsg", text, cls); // 설정 화면이 아래쪽 줄을 가린다
  }
  function fmtSize(b) {
    if (!b) return "0 KB";
    if (b >= 1073741824) return (Math.round((b / 1073741824) * 100) / 100).toString() + " GB";
    if (b >= 1048576) return Math.round(b / 1048576) + " MB";
    if (b >= 1024) return Math.max(1, Math.round(b / 1024)) + " KB";
    return b + " B";
  }
  function setBar(p) {
    $("barFill").style.width = p + "%";
    $("pct").textContent = Math.floor(p) + "%";
    $("pct").hidden = !busy;
  }
  // 음성 수집 화면은 iframe. 두 화면 다 켜 둬야 탭을 오가도 받기가 안 끊긴다
  window.zipBusy = () => busy;
  function showMode(m) {
    const audio = m === "audio";
    const f = $("audioFrame");
    if (audio && !f.getAttribute("src")) f.src = "audio/sidepanel.html" + location.search;
    f.hidden = !audio;
    document.body.dataset.mode = m;
    $("modeZip").setAttribute("aria-pressed", !audio);
    $("modeAudio").setAttribute("aria-pressed", audio);
    try {
      localStorage.setItem("mode", m);
    } catch (e) {}
  }
  function showTab(name) {
    document.body.dataset.tab = name;
    $("tabWork").setAttribute("aria-selected", name === "work");
    $("tabQueue").setAttribute("aria-selected", name === "queue");
  }
  function sanitizeSeg(s) {
    let t = String(s || "")
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[. ]+$/, "");
    if (t.length > 100) {
      const dot = t.lastIndexOf(".");
      const ext = dot > 0 && t.length - dot <= 8 ? t.slice(dot) : "";
      t = t.slice(0, 100 - ext.length) + ext;
    }
    return t || "_";
  }
  function stripZip(n) {
    return String(n || "").replace(/\.zip$/i, "");
  }

  // ---------- 이름 / 폴더 ----------
  function files() {
    return zip ? zip.files : [];
  }
  function commonRoot() {
    if (zip && zip.tracks) return "";
    const f = files();
    if (!f.length) return "";
    const first = f[0].path.split("/");
    if (first.length < 2) return "";
    const r = first[0];
    return f.every((e) => e.path.split("/").length >= 2 && e.path.split("/")[0] === r) ? r : "";
  }
  function detectCode() {
    return Organize.pickCode([zip && zip.code, cur && cur.name, cur && cur.url, tab && tab.title, tab && tab.url, commonRoot()]);
  }
  // 기본 폴더 이름은 "코드 제목" (제목은 사이트 목록이나 DLsite에서 찾은 것만 쓴다. 탭 제목은 사이트 이름이 섞여서 안 쓴다)
  // ZIP 안 폴더가 이미 "코드 제목"이면 그대로. 코드 없는 폴더(mp3 등) 이름은 제목을 못 찾았을 때만 코드 뒤에 붙인다
  function folderDefault() {
    const r = commonRoot();
    const rootCode = Organize.pickCode([r]);
    if (rootCode && Organize.stripCode(r, rootCode)) return r;
    // ZIP 안 폴더 이름이 있으면 탭에서만 보이는 번호는 안 붙인다 (다른 작품 페이지를 보는 중일 수 있다)
    const code = rootCode || (r ? Organize.pickCode([zip && zip.code, cur && cur.name, cur && cur.url]) : detectCode());
    if (!code) return r || stripZip(cur && cur.name) || (tab && tab.title) || "download";
    const t = Organize.stripCode(zip && (zip.title || zip.looked), code) || (rootCode ? "" : r);
    return t ? code + " " + t : code;
  }
  // 작품 폴더를 담는 윗 폴더: 자막 없음 "자막필요" / 한국어 자막 "한글자막" / 일·중 등 자막 "번역필요" (사용자 요청 2026-12-02)
  // 설정(⚙)의 "자막 유무로 나눠 저장"이 꺼져 있으면(1.14.9부터 기본 켬, 사용자 요청 2026-12-02) 나누지 않고 작품 폴더를 고른 폴더 안에 바로 만든다
  const koSub = new Map(); // (ZIP 주소 + 고른 자막) → 한국어인가. 같은 선택이면 다시 받기 때도 같은 칸에 넣는다
  const koKey = () => (cur ? cur.url : "") + "|" + selectedList().filter(Organize.isSub).map((e) => e.path).sort().join("|");
  function groupDir() {
    return cfg.splitGroup ? Organize.groupOf(selectedList(), koSub.get(koKey())) : "";
  }
  // 고른 자막 중 작은 것 3개까지 꺼내 읽어 본다. 못 읽으면 한국어가 아닌 것으로 둔다(→ 번역필요)
  // shortcut: 작은 3개만 본다(2MB 넘는 자막은 안 읽음). 큰 자막만 한국어인 작품은 번역필요로 갈 수 있다
  async function checkKoSub(signal) {
    const key = koKey();
    if (!cfg.splitGroup || !cur || koSub.has(key)) return;
    const subs = selectedList().filter((e) => Organize.isSub(e) && (e.csize || 0) < 2e6).sort((a, b) => (a.csize || 0) - (b.csize || 0)).slice(0, 3);
    let ko = false;
    let read = 0;
    for (const e of subs) {
      try {
        const blob = e.kind === "url" ? await TracksSource.fetchBlob(e.url, e.usize, { signal }) : (await ZipIndex.extract(cur.url, e, { signal })).blob;
        read++;
        if (Organize.isKoText(decodeSub(new Uint8Array(await blob.arrayBuffer())))) ko = true;
      } catch (_) {}
      if (ko) break;
    }
    if (read || !subs.length) koSub.set(key, ko); // 중단·읽기 실패는 기억하지 않는다(다음 받기 때 다시 본다)
  }
  function decodeSub(b) {
    if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder("utf-16le").decode(b);
    if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder("utf-16be").decode(b);
    const as = (enc) => {
      try {
        return new TextDecoder(enc, { fatal: true }).decode(b);
      } catch (_) {
        return null;
      }
    };
    const u = as("utf-8");
    if (u !== null) return u;
    // 옛 인코딩: 한국어(cp949)를 shift_jis로 읽으면 반각 가타카나투성이가 된다. 그럴 때만 한국어 후보로 본다
    const kr = as("euc-kr");
    if (kr === null) return "";
    const jp = as("shift_jis");
    if (jp === null) return kr;
    const wide = (jp.match(/[^\x00-\x7f]/g) || []).length;
    return wide && (jp.match(/[｡-ﾟ]/g) || []).length / wide > 0.3 ? kr : "";
  }
  function workPath(sep) {
    const g = groupDir();
    return (g ? g + sep : "") + folderName();
  }
  // 작품 폴더 이름의 물결표(~, ～, 〜)는 크롬이 거부할 때가 있어서 -로 바꾼다
  function folderName() {
    const raw = savedFolder !== undefined && savedFolder.trim() ? savedFolder : folderDefault();
    return sanitizeSeg(raw.replace(/[~～〜]/g, "-"));
  }
  // 저장 파일 이름: wav와 연결 프로그램이 바꿔 줄 m4a·mp4 등은 mp3로 바꾸고, 너무 긴 이름은 자른다
  function saveName(e, file, room) {
    if (convertsName(e)) {
      if (e.ext === "wav") file = file.replace(/\.wav$/i, ".mp3");
      else file = file.replace(/\.wav\./i, ".mp3.");
    } else if (hostConv(e)) {
      file = file.replace(/\.[^.]+$/, ".mp3");
    } else if (hostConvSub(e)) {
      file = file.replace(/\.[^.]+\.(vtt|srt)$/i, ".mp3.$1");
    }
    if (room === undefined) {
      const overhead = (cfg.splitGroup ? "번역필요/" : "") + "Scr/";
      room = 235 - folderName().length - overhead.length - 12;
    }
    if (file.length > room) {
      const dot = file.lastIndexOf(".");
      const ext = dot > 0 && file.length - dot <= 8 ? file.slice(dot) : "";
      file = file.slice(0, Math.max(8, room - ext.length)) + ext;
    }
    return file;
  }
  // [번역필요|자막필요]/작품폴더/ (음성), 작품폴더/Scr/ (자막), 작품폴더/Etc/ (그림·pdf·txt 등)
  // 윗 폴더는 이미 저장된 걸 뺀 list가 아니라 고른 전체로 정한다 (다시 받기 때 위치가 바뀌지 않게)
  function savePlan(list) {
    const overhead = (cfg.splitGroup ? "번역필요/" : "") + "Scr/";
    const room = 235 - folderName().length - overhead.length - 12;
    return Organize.plan(list, workPath("/"), sanitizeSeg, (e, f) => saveName(e, f, room));
  }

  // ---------- 트리 ----------
  function buildTree() {
    root = { name: "", path: "", dirs: new Map(), leaves: [], all: [], size: 0 };
    for (const e of files()) {
      const segs = e.path.split("/");
      let node = root;
      node.all.push(e);
      for (let k = 0; k < segs.length - 1; k++) {
        const key = segs.slice(0, k + 1).join("/");
        let nx = node.dirs.get(segs[k]);
        if (!nx) {
          nx = { name: segs[k], path: key, dirs: new Map(), leaves: [], all: [], size: 0 };
          node.dirs.set(segs[k], nx);
        }
        nx.all.push(e);
        node = nx;
      }
      node.leaves.push(e);
    }
    (function sum(n) {
      n.size = n.all.reduce((a, e) => a + e.usize, 0);
      n.dirs.forEach(sum);
    })(root);
    // 처음엔 폴더를 닫아 둔다. 폴더가 하나뿐인 껍데기 폴더는 열어서, 고를 수 있는 폴더들이 한눈에 보이게 한다
    collapsed.clear();
    (function walk(n) {
      const dirs = Array.from(n.dirs.values());
      if (dirs.length === 1 && n.leaves.length === 0) {
        walk(dirs[0]);
        return;
      }
      (function closeAll(m) {
        m.dirs.forEach((d) => {
          collapsed.add(d.path);
          closeAll(d);
        });
      })(n);
    })(root);
  }
  // 음성 파일이거나 "mp3.vtt" 같은 음성 자막이면 그 음성 형식(mp3, wav...)을, 아니면 ""
  function audioOf(e) {
    const a = e.ext.split(".")[0];
    return AUDIO.includes(a) ? a : "";
  }
  // ---------- wav -> mp3 변환 ----------
  function audioInfo() {
    return (zip && zip.audio) || {};
  }
  function wavFmtOk(f) {
    if (f.channels !== 1 && f.channels !== 2) return "채널 수 " + f.channels + "개는 변환할 수 없어요";
    if (!WavMp3.pickTargetRate(f.sampleRate)) return "샘플레이트 " + f.sampleRate + "Hz는 변환할 수 없어요";
    const okBits = f.format === 3 ? f.bits === 32 : [8, 16, 24, 32].includes(f.bits);
    if (!okBits) return f.bits + "bit WAV는 변환할 수 없어요";
    return "";
  }
  // 이 항목(wav 또는 wav 자막)이 mp3 변환 대상인가
  function convertsName(e) {
    return !!(cfg.convertWav && audioInfo().wavOk && (e.ext === "wav" || e.ext.startsWith("wav.")));
  }
  function converting(e) {
    return !!(cfg.convertWav && audioInfo().wavOk && e.ext === "wav");
  }
  // ---------- m4a·aac·mp4·avi 등 -> mp3 변환 (연결 프로그램이 한다) ----------
  // host: 연결 프로그램 상태. root = 연결 프로그램이 아는 변환 폴더 (크롬에서 고른 저장 폴더와 같아야 한다)
  let host = { state: "unknown", root: "" }; // state: unknown | checking | ok | missing
  function hostReady() {
    return !!(cfg.hostConv && cfg.saveMode === "folder" && host.state === "ok" && host.root);
  }
  // 이 항목(소리·영상)을 받아서 mp3로 바꿔 저장하는가
  function hostConv(e) {
    return hostReady() && Organize.isConvertible(e);
  }
  // 위 항목에 딸린 자막(m4a.vtt 등): 이름만 mp3.vtt로 바꾼다
  function hostConvSub(e) {
    const m = Organize.mediaOfSub(e);
    return hostReady() && !!m && m !== "mp3" && m !== "wav";
  }
  async function refreshHost() {
    host.state = "checking";
    renderHost();
    const r = await NativeHost.hello();
    host = { state: r.ok ? "ok" : "missing", root: r.ok ? r.convRoot : "" };
    renderHost();
    if (zip && !busy) renderAll();
  }
  function renderHost() {
    const n = $("hostInfo");
    if (!n) return;
    $("hostConv").checked = !!cfg.hostConv;
    $("hostScan").checked = !!cfg.hostScan;
    $("hostBoard").checked = !!cfg.hostBoard;
    $("splitGroup").checked = !!cfg.splitGroup;
    $("lnkHostPick").hidden = host.state !== "ok";
    if (host.state === "checking") n.textContent = "연결 프로그램 확인 중…";
    else if (host.state === "missing") n.textContent = "연결 프로그램이 없어요. m4a·mp4 등은 그대로 저장돼요. (오디오 주소 수집기의 연결 프로그램을 설치하면 돼요)";
    else if (host.state === "ok" && !host.root) n.textContent = "연결됨 · 변환 폴더를 아직 안 골랐어요. 아래 버튼으로, 크롬에서 고른 저장 폴더와 같은 폴더를 골라 주세요.";
    else if (host.state === "ok") n.textContent = "연결됨 · 변환 폴더: " + host.root + "\n(크롬에서 고른 저장 폴더와 같은 폴더여야 해요)";
    else n.textContent = "";
    $("lnkHostPick").textContent = host.root ? "변환 폴더 바꾸기" : "변환 폴더 고르기";
    const ready = host.state === "ok" && host.root && cfg.saveMode === "folder";
    if (ready && pair === "same") say("pairInfo", "✔ 저장 폴더와 변환 폴더가 같아요", "ok");
    else if (ready && pair === "diff") say("pairInfo", "⚠ 저장 폴더(" + (saveDir ? saveDir.name : "") + ")와 변환 폴더가 달라요. 아래 '변환 폴더 바꾸기'로 저장 폴더와 같은 폴더를 골라 주세요", "err");
    else say("pairInfo", "");
  }
  // 시험 파일을 만들어 연결 프로그램에 보이는지 본다. true = 같은 폴더. 시험 파일은 곧바로 지운다. 못 만들면 오류를 던진다
  async function probeHostFolder(outDir) {
    const name = ".zp_probe_" + Date.now() + ".tmp";
    let made = false;
    try {
      const fh = await outDir.getFileHandle(name, { create: true });
      made = true;
      const w = await fh.createWritable();
      await w.write(new Blob(["x"]));
      await w.close();
      return await NativeHost.exists(name);
    } finally {
      if (made) {
        try {
          await outDir.removeEntry(name);
        } catch (e) {}
      }
    }
  }
  // 받기 전에 연결 프로그램이 보는 폴더와 크롬에서 고른 저장 폴더가 같은지 확인한다 (작은 시험 파일을 만들어 연결 프로그램이 보이는지 본다).
  // 다르면 큰 파일을 받은 뒤에 변환이 실패하니까, 시작 전에 멈춘다. 반환: "" (같음) 또는 이유
  async function checkHostFolder(outDir) {
    try {
      const same = await probeHostFolder(outDir);
      pair = same ? "same" : "diff";
      renderSave();
      renderHost();
      if (same) return "";
      return "연결 프로그램이 보는 폴더(" + host.root + ")와 저장 폴더(" + outDir.name + ")가 같은 폴더가 아니에요. 설정(⚙)에서 '변환 폴더 바꾸기'로 같은 폴더를 골라 주세요.";
    } catch (e) {
      pair = "";
      renderSave();
      renderHost();
      return "저장 폴더와 연결 프로그램을 맞춰 보지 못했어요: " + ((e && e.message) || e);
    }
  }
  // 저장 폴더와 변환 폴더가 같은지 (설정 화면과 저장 위치 줄에 표시): "" 모름 | "same" | "diff"
  // 저장 폴더 권한이 이미 있을 때만 조용히 확인한다 (권한 요청 창을 띄우지 않으려고). 모르면 받기를 누를 때 확인한다
  let pair = "";
  async function checkPair() {
    pair = "";
    try {
      if (cfg.saveMode === "folder" && saveDir && host.state === "ok" && host.root && (await saveDir.queryPermission({ mode: "readwrite" })) === "granted") pair = (await probeHostFolder(saveDir)) ? "same" : "diff";
    } catch (e) {
      pair = "";
    }
    renderSave();
    renderHost();
  }
  // 저장 폴더를 새로 골랐을 때: 변환 폴더가 같은 폴더가 아니면 바로 이어서 맞추게 한다 (크롬은 폴더 경로를 안 알려줘서 자동으로 따라갈 수는 없다)
  async function afterSavePick() {
    await checkPair();
    if (!cfg.hostConv || cfg.saveMode !== "folder" || host.state !== "ok" || pair === "same" || !saveDir) return;
    const c = await ask(
      "변환 폴더도 같은 폴더로 맞출까요?",
      "저장 폴더를 '" + saveDir.name + "'로 골랐어요. m4a·mp4를 mp3로 바꿔 주는 도우미도 같은 폴더를 알아야 해요.\n\n'지금 맞추기'를 누르면 윈도우 폴더 선택창이 열려요. 방금 고른 폴더와 같은 폴더를 골라 주세요.",
      [{ label: "지금 맞추기", primary: true }, { label: "나중에" }]
    );
    if (c !== 0) return;
    await pickHostDir();
  }
  async function pickHostDir() {
    try {
      await NativeHost.pickDir(); // 윈도우 폴더 선택창이 뜬다. 취소하면 이전 선택이 그대로다
      await refreshHost();
      await checkPair();
      if (pair === "diff") say("goMsg", "⚠ 고른 변환 폴더가 저장 폴더와 달라요. 같은 폴더를 다시 골라 주세요", "err");
      else if (pair === "same") say("goMsg", "✔ 저장 폴더와 변환 폴더가 같아요", "ok");
    } catch (e) {
      say("goMsg", "변환 폴더를 고르지 못했어요: " + ((e && e.message) || e), "err");
    }
  }
  async function removeRel(outDir, rel) {
    try {
      const segs = rel.split("/");
      const name = segs.pop();
      let d = outDir;
      for (const sg of segs) d = await d.getDirectoryHandle(sg);
      await d.removeEntry(name);
    } catch (e) {}
  }
  // 받은 소리·영상을 저장 폴더에 임시 이름(.zptmp.)으로 쓰고, 연결 프로그램이 검사 + mp3 변환을 한 뒤 원본을 지운다.
  // 반환: 최종 저장 경로. 실패하면 임시 파일을 지우고 오류를 던진다 (Defender가 위협을 찾았을 때만 확인할 수 있게 남긴다)
  async function convertViaHost(e, blob, finalRel, outDir, onStage) {
    const finalName = finalRel.split("/").pop();
    const tmpRel = finalRel.replace(/\.mp3$/i, "") + ".zptmp." + e.ext;
    const written = await writeToDir(outDir, tmpRel, blob);
    onStage();
    try {
      const r = await NativeHost.convert(written, finalName, cfg.kbps, ctrl.signal);
      if (r.cancelled) {
        await removeRel(outDir, written);
        throw Object.assign(new Error("중단됨"), { name: "AbortError" });
      }
      return r.rel;
    } catch (err) {
      if (!(err && err.code === 4)) await removeRel(outDir, written); // code 4 = 위협 발견: 지우지 않고 남긴다
      throw err;
    }
  }
  // 변환하지 않고 그냥 저장한 파일들을 연결 프로그램이 Defender로 검사한다 (저장 폴더 = 변환 폴더일 때만).
  // 반환: {total, clean, unavailable, threats:[], skip: 검사 못 한 이유("" = 검사함)}. 검사를 못 해도 받기는 성공으로 둔다
  const SCAN_CHUNK = 5000;
  async function scanSaved(rels, outDir) {
    const none = (skip) => ({ total: rels.length, clean: 0, unavailable: rels.length, threats: [], skip });
    if (!rels.length || !cfg.hostScan || cfg.saveMode !== "folder" || !outDir) return null;
    if (host.state !== "ok" || !host.root) return none("연결 프로그램이나 변환 폴더가 없어서");
    if (pair !== "same") {
      const why = await checkHostFolder(outDir);
      if (why) return none(pair === "diff" ? "변환 폴더가 저장 폴더와 달라서" : "저장 폴더 확인 중 오류가 나서");
    }
    try {
      const sum = { total: 0, clean: 0, unavailable: 0, threats: [], skip: "" };
      for (let i = 0; i < rels.length; i += SCAN_CHUNK) {
        const r = await NativeHost.scan(rels.slice(i, i + SCAN_CHUNK), ctrl.signal);
        if (r.cancelled) {
          sum.unavailable += rels.length - sum.total;
          sum.total = rels.length;
          sum.skip = "중단해서";
          return sum;
        }
        sum.total += r.total;
        sum.clean += r.clean;
        sum.unavailable += r.unavailable;
        sum.threats.push(...(r.threats || []));
      }
      sendBg({ type: "zlogPanel", note: "바이러스 검사: " + sum.total + "개 중 이상 없음 " + sum.clean + " / 검사 못 함 " + sum.unavailable + " / 위협 " + sum.threats.length + (sum.threats.length ? " → " + sum.threats.slice(0, 3).join(", ") : "") });
      return sum;
    } catch (e) {
      sendBg({ type: "zlogPanel", note: "바이러스 검사 실패: " + ((e && e.message) || e) });
      return none("검사 중 오류가 나서");
    }
  }
  // 다 받은 작품의 품번을 "작업 현황 보드"(다른 크롬 확장, Tool\RJ+Todo)의 Yet 칸으로 보낸다. 보드의 확장 ID는 이름으로 찾는다.
  // 보드는 RJ·BJ 품번만 받는다. 이미 보드에 있으면 다른 칸이어도 Yet으로 옮겨진다(보드 쪽 규칙). 보드가 없거나 꺼져 있으면 건너뛰고 진단 기록에만 남긴다.
  const BOARD_NAME = "작업 현황 보드";
  async function sendToBoard(code) {
    if (!cfg.hostBoard || !code || !/^(RJ|BJ)/i.test(code)) return;
    try {
      const all = await chrome.management.getAll();
      const b = all.find((x) => x.name === BOARD_NAME && x.enabled);
      if (!b) return sendBg({ type: "zlogPanel", note: "작업 현황 보드를 찾지 못해 Yet에 못 넣었어요 (" + code + ")" });
      const r = await chrome.runtime.sendMessage(b.id, { type: "yet", rj: code });
      sendBg({ type: "zlogPanel", note: "작업 현황 보드 Yet: " + code + " → " + (r && r.ok ? (r.moved ? "옮김" : r.dup ? "이미 Yet" : "추가") : "실패 " + ((r && r.error) || "")) });
    } catch (e) {
      sendBg({ type: "zlogPanel", note: "작업 현황 보드에 보내지 못했어요 (" + code + "): " + ((e && e.message) || e) });
    }
  }
  function estMp3(e) {
    const rate = audioInfo().wavRate || 176400;
    return Math.min(e.usize, Math.round((e.usize * cfg.kbps * 125) / rate));
  }
  function diskSize(e) {
    return converting(e) ? estMp3(e) : e.usize;
  }
  // 비트레이트를 직접 못 읽었을 때: 같은 작품의 wav와 mp3 전체 크기를 비교해서 추정한다
  function estimateFromWav(a, list) {
    if (a.mp3Kbps || !a.wavRate) return;
    const sum = (ext) => list.filter((e) => e.supported && e.ext === ext).reduce((x, e) => x + e.usize, 0);
    const m = sum("mp3");
    const w = sum("wav");
    if (m > 1048576 && w > 1048576) {
      const k = Math.round(((m / w) * a.wavRate * 8) / 1000);
      if (k >= 32 && k <= 400) {
        a.mp3Kbps = k;
        a.mp3Est = true;
      }
    }
  }
  async function probeAudio(c, list) {
    const a = { mp3Kbps: 0, mp3Vbr: false, wavRate: 0, wavOk: false, wavErr: "" };
    const big = (ext) => list.filter((e) => e.supported && e.ext === ext).sort((x, y) => y.usize - x.usize)[0];
    const m = big("mp3");
    const w = big("wav");
    const jobs = [];
    if (m && m.usize > 100 * 1024) {
      jobs.push(
        (async () => {
          try {
            let b = await ZipIndex.head(c.url, m, 64 * 1024);
            // 앨범 그림이 들어 있어 ID3 태그가 크면, 태그 뒤까지 더 읽어서 첫 프레임을 찾는다
            if (b.length > 10 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) {
              const tag = 10 + (((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f));
              if (tag + 8192 > b.length) b = await ZipIndex.head(c.url, m, Math.min(tag + 64 * 1024, 8 * 1024 * 1024, m.usize));
            }
            const info = ZipIndex.mp3Info(b, m.usize);
            if (info) {
              a.mp3Kbps = info.kbps;
              a.mp3Vbr = info.vbr;
            }
          } catch (e) {}
        })()
      );
    }
    if (w) {
      jobs.push(
        (async () => {
          try {
            const h = WavMp3.parseWavHeader(await ZipIndex.head(c.url, w, 64 * 1024));
            if (!h) throw new Error("WAV 헤더를 읽지 못했어요");
            const err = wavFmtOk(h.fmt);
            a.wavRate = h.fmt.sampleRate * h.fmt.channels * (h.fmt.bits / 8);
            if (err) a.wavErr = err;
            else a.wavOk = true;
          } catch (e) {
            a.wavErr = (e && e.message) || "WAV를 확인하지 못했어요";
          }
        })()
      );
    }
    await Promise.race([Promise.all(jobs), new Promise((r) => setTimeout(r, 8000))]);
    estimateFromWav(a, list);
    return a;
  }
  function defaultSelect() {
    baseSelect();
    // "없음"은 baseSelect에서 이미 빠졌다. 여기서는 같은 이름 txt 등 나머지 규칙만 적용한다
    Organize.refine(files(), sel, (t) => sendBg({ type: "zlogPanel", note: t }), { videoAuto: hostReady() });
  }
  function baseSelect() {
    sel.clear();
    // SE없음/물소리없음을 먼저 빼고 나서 mp3/wav를 고른다 (SE있음이 wav뿐일 때 아무것도 안 골라지는 일 방지)
    const gone = Organize.seExcluded(files());
    if (gone.size) {
      const ex = files().filter((e) => gone.has(e.i));
      sendBg({ type: "zlogPanel", note: "SE/물소리 '없음' " + ex.length + "개는 기본 해제: " + ex.slice(0, 2).map((e) => e.path).join(", ") + (ex.length > 2 ? " 외" : "") });
    }
    const ok = files().filter((e) => e.supported && !gone.has(e.i));
    const present = new Set(ok.map((e) => e.ext));
    const a = audioInfo();
    if (cfg.mp3Only && (present.has("mp3") || present.has("wav"))) {
      const hasMp3 = present.has("mp3");
      const hasWav = present.has("wav");
      const lowMp3 = hasMp3 && a.mp3Kbps > 0 && a.mp3Kbps < cfg.minKbps;
      // wav를 쓰는 경우: mp3가 없거나, mp3 음질이 기준보다 낮을 때 (변환 가능한 wav만)
      const useWav = hasWav && cfg.convertWav && a.wavOk && (!hasMp3 || lowMp3);
      for (const e of ok) {
        const au = audioOf(e);
        if (!au) sel.add(e.i);
        else if (useWav) {
          if (au === "wav") sel.add(e.i);
        } else if (hasMp3) {
          if (au === "mp3") sel.add(e.i);
        } else sel.add(e.i); // mp3 없고 변환도 못 하면 음성은 그대로 선택
      }
      return;
    }
    const pref = (cfg.lastExts || []).filter((x) => present.has(x));
    for (const e of ok) if (!pref.length || pref.includes(e.ext)) sel.add(e.i);
  }
  function extGroups() {
    const m = new Map();
    for (const e of files()) {
      if (!e.supported) continue;
      if (!m.has(e.ext)) m.set(e.ext, []);
      m.get(e.ext).push(e);
    }
    const rank = (x) => (AUDIO.includes(x) ? AUDIO.indexOf(x) : 100);
    return Array.from(m.entries()).sort((a, b) => rank(a[0]) - rank(b[0]) || collator.compare(a[0], b[0]));
  }

  // ---------- 화면 ----------
  function iconFor(e) {
    if (Organize.isVideo(e)) return "\u{1F3AC}";
    if (AUDIO.includes(e.ext)) return "\u{1F3B5}";
    if (audioOf(e)) return "\u{1F4AC}";
    if (IMG.includes(e.ext)) return "\u{1F5BC}";
    return "\u{1F4C4}";
  }
  function renderChips() {
    const box = $("chips");
    box.textContent = "";
    for (const [ext, list] of extGroups()) {
      const n = list.filter((e) => sel.has(e.i)).length;
      const b = el("button", "chip" + (n === list.length ? " on" : n ? " part" : ""));
      b.type = "button";
      b.appendChild(el("span", "", ext || "(없음)"));
      let small = fmtSize(list.reduce((a, e) => a + e.usize, 0));
      let tip = list.length + "개";
      if (ext === "mp3" && audioInfo().mp3Kbps) {
        small += " · " + (audioInfo().mp3Est ? "≈" : "") + audioInfo().mp3Kbps + "k";
        tip += " · 비트레이트 " + (audioInfo().mp3Est ? "약 " : "") + audioInfo().mp3Kbps + "kbps" + (audioInfo().mp3Est ? " (wav 크기와 비교한 추정)" : audioInfo().mp3Vbr ? " (VBR 평균)" : "");
      }
      if (ext === "wav" && converting(list[0])) {
        small = "→mp3 ≈ " + fmtSize(list.reduce((a, e) => a + estMp3(e), 0));
        tip += " · mp3 " + cfg.kbps + "kbps로 변환해서 받아요 (원본 " + fmtSize(list.reduce((a, e) => a + e.usize, 0)) + ")";
      }
      if (hostConv(list[0])) {
        small += " → mp3";
        tip += " · 연결 프로그램으로 검사하고 mp3로 바꿔서 저장해요 (크기는 원본 기준)";
      }
      b.appendChild(el("small", "", small));
      b.title = tip;
      b.addEventListener("click", () => {
        if (busy) return;
        if (n === list.length) list.forEach((e) => sel.delete(e.i));
        else list.forEach((e) => sel.add(e.i));
        rememberExts();
        renderAll();
      });
      box.appendChild(b);
    }
  }
  function rememberExts() {
    const on = extGroups()
      .filter(([, list]) => list.every((e) => sel.has(e.i)))
      .map(([x]) => x);
    cfg.lastExts = on;
    saveCfg();
  }
  function selectedList() {
    return files().filter((e) => sel.has(e.i) && e.supported);
  }
  // 이미 저장에 성공한 파일은 다시 받지 않는다 (일부 실패 뒤 다시 누르면 남은 것만 받기)
  function isDone(e) {
    const st = status.get(e.i);
    return !!st && st.cls === "ok";
  }
  function pendingList() {
    return selectedList().filter((e) => !isDone(e));
  }
  function renderSum() {
    const l = selectedList();
    $("sum").textContent = l.length + "개 선택 · " + fmtSize(l.reduce((a, e) => a + diskSize(e), 0));
  }
  function triState(cb, list) {
    const ok = list.filter((e) => e.supported);
    const n = ok.filter((e) => sel.has(e.i)).length;
    cb.checked = ok.length > 0 && n === ok.length;
    cb.indeterminate = n > 0 && n < ok.length;
    cb.disabled = ok.length === 0 || busy;
  }
  function makeStEl(i, st, depth) {
    const row = el("div", "st" + (st.cls ? " " + st.cls : ""));
    row.style.paddingLeft = 12 + depth * 16 + 22 + "px";
    const t = el("div", "", st.text);
    row.appendChild(t);
    let bar = null;
    let f = null;
    if (typeof st.pct === "number") {
      bar = el("div", "bar");
      f = el("div");
      f.style.width = st.pct + "%";
      bar.appendChild(f);
      row.appendChild(bar);
    }
    stEls.set(i, { row, t, bar, f });
    return row;
  }
  function addStatusLine(e, parent, depth) {
    const st = status.get(e.i);
    if (!st) return;
    parent.appendChild(makeStEl(e.i, st, depth));
  }
  function renderNode(node, depth, box) {
    const dirs = Array.from(node.dirs.values()).sort((a, b) => collator.compare(a.name, b.name));
    for (const d of dirs) {
      const row = el("div", "tr");
      row.style.paddingLeft = 12 + depth * 16 + "px";
      const open = !collapsed.has(d.path);
      const caret = el("span", "caret", open ? "▾" : "▸");
      const toggle = () => {
        if (collapsed.has(d.path)) collapsed.delete(d.path);
        else collapsed.add(d.path);
        renderTree();
      };
      caret.addEventListener("click", toggle);
      const cb = document.createElement("input");
      cb.type = "checkbox";
      triState(cb, d.all);
      cb.addEventListener("change", () => {
        d.all.forEach((e) => {
          if (!e.supported) return;
          if (cb.checked) sel.add(e.i);
          else sel.delete(e.i);
        });
        rememberExts();
        renderAll();
      });
      const nm = el("span", "nm dir", d.name);
      nm.addEventListener("click", toggle);
      row.append(caret, cb, el("span", "ico", "\u{1F4C1}"), nm, el("span", "ex", ""), el("span", "sz", fmtSize(d.all.reduce((a, e) => a + diskSize(e), 0))));
      box.appendChild(row);
      if (open) renderNode(d, depth + 1, box);
    }
    const leaves = node.leaves.slice().sort((a, b) => collator.compare(a.name, b.name));
    for (const e of leaves) {
      const row = el("div", "tr" + (e.supported ? "" : " dis"));
      row.style.paddingLeft = 12 + depth * 16 + "px";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = sel.has(e.i);
      cb.disabled = !e.supported || busy;
      cb.addEventListener("change", () => {
        if (cb.checked) sel.add(e.i);
        else sel.delete(e.i);
        rememberExts();
        renderAll();
      });
      const risky = Organize.isRisky(e);
      const nm = el("span", "nm", (risky ? "⚠️ " : "") + e.name);
      nm.title = e.path + (e.supported ? "" : " — " + e.reason) + (risky ? " — 열면 코드가 실행될 수 있는 파일이라 기본 해제" : "");
      row.append(el("span", "caret", ""), cb, el("span", "ico", iconFor(e)), nm, el("span", "ex", converting(e) || hostConv(e) ? "→mp3" : Organize.isSub(e) ? "→Scr" : Organize.isAudio(e) ? e.ext : "→Etc"), el("span", "sz", e.supported ? (converting(e) ? "≈ " : "") + fmtSize(diskSize(e)) : "—"));
      box.appendChild(row);
      trEls.set(e.i, { row, depth });
      addStatusLine(e, box, depth);
    }
  }
  function renderTree() {
    const box = $("tree");
    box.textContent = "";
    stEls.clear();
    trEls.clear();
    if (root) renderNode(root, 0, box);
  }
  function renderFolder() {
    const f = $("folder");
    if (document.activeElement !== f) f.value = savedFolder !== undefined ? savedFolder : folderDefault();
    $("folderNote").textContent = commonRoot() ? "(작품 폴더 이름 · 바꿔도 돼요 · 자막은 Scr, 그 밖은 Etc 폴더로)" : "(작품 폴더 이름 · 자막은 Scr, 그 밖은 Etc 폴더로)";
    $("saveName").textContent = f.value || "작품 폴더";
  }
  function renderAudioNote() {
    const n = $("audioNote");
    const a = audioInfo();
    const f = files().filter((e) => e.supported);
    const hasMp3 = f.some((e) => e.ext === "mp3");
    const hasWav = f.some((e) => e.ext === "wav");
    let t = "";
    if (zip && hasMp3 && a.mp3Kbps) {
      t = "mp3 " + (a.mp3Est ? "약 " : "") + a.mp3Kbps + "kbps" + (a.mp3Est ? " (wav 크기와 비교한 추정)" : a.mp3Vbr ? " (VBR 평균)" : "");
      if (hasWav && cfg.convertWav && a.wavOk) {
        t += a.mp3Kbps < cfg.minKbps ? " · 기준(" + cfg.minKbps + ") 미만이라 wav를 mp3 " + cfg.kbps + "kbps로 변환해 받는 걸 권해요" : " · 기준(" + cfg.minKbps + ") 이상이라 mp3로 충분해요";
      }
    } else if (zip && hasMp3 && !a.mp3Kbps) {
      t = "mp3 비트레이트를 확인하지 못해서 mp3를 그대로 선택했어요";
    } else if (zip && !hasMp3 && hasWav && cfg.convertWav && a.wavOk) {
      t = "mp3가 없어서 wav를 mp3 " + cfg.kbps + "kbps로 변환해 받아요";
    }
    if (zip && hasWav && cfg.convertWav && !a.wavOk && a.wavErr) t += (t ? "\n" : "") + "wav는 변환 없이 받아요: " + a.wavErr;
    // m4a·mp4 등 (연결 프로그램이 mp3로 바꿔 줌)
    const conv = zip ? f.filter((e) => Organize.isConvertible(e)) : [];
    const picked = conv.filter((e) => sel.has(e.i));
    if (picked.length) {
      let c = "";
      if (hostConv(picked[0])) c = "m4a·mp4 등 " + picked.length + "개는 검사하고 mp3(원본 음질에 맞춰 최대 " + cfg.kbps + "kbps)로 바꿔서 저장해요";
      else if (!cfg.hostConv) c = "m4a·mp4 등은 변환 없이 그대로 저장해요 (설정에서 변환을 꺼 둠)";
      else if (cfg.saveMode !== "folder") c = "m4a·mp4 등은 변환 없이 그대로 저장해요 (저장 방식이 '브라우저 다운로드'라서)";
      else if (host.state === "ok") c = "m4a·mp4 등은 변환 폴더를 안 골라서 그대로 저장해요 (설정 ⚙)";
      else if (host.state === "missing") c = "m4a·mp4 등은 연결 프로그램이 없어서 그대로 저장해요 (설정 ⚙)";
      if (c) t += (t ? "\n" : "") + c;
    }
    const vids = conv.filter((e) => Organize.isVideo(e));
    if (vids.length) t += (t ? "\n" : "") + (vids.some((e) => sel.has(e.i)) ? "소리 파일이 영상뿐이라 영상에서 소리만 뽑아 mp3로 저장해요. 영상은 용량이 크니 디스크 여유를 확인하세요" : "영상은 용량이 커서 기본 해제예요. 필요하면 직접 체크하세요");
    n.textContent = t;
    n.hidden = !t;
  }
  function renderGo() {
    const l = pendingList();
    const doneN = selectedList().length - l.length;
    const b = $("go");
    if (busy) b.textContent = "받는 중…";
    else if (loading) b.textContent = "읽는 중…";
    else if (!zip) b.textContent = "ZIP을 기다리는 중";
    else if (!l.length) b.textContent = doneN ? "선택한 파일을 모두 받았어요" : "파일을 선택하세요";
    else if (doneN) b.textContent = "남은 " + l.length + "개만 다시 받기 (" + fmtSize(l.reduce((a, e) => a + diskSize(e), 0)) + ")";
    else b.textContent = "선택한 " + l.length + "개 받기 (" + fmtSize(l.reduce((a, e) => a + diskSize(e), 0)) + ")";
    b.disabled = busy || loading || !zip || !l.length;
    $("cancelRun").hidden = !busy;
    $("qAdd").hidden = !zip || busy || loading;
    $("qAdd").textContent = "대기열 담기 " + queue.length + "/" + QMAX;
    setAwake(busy);
  }
  // 받는 동안 PC가 잠들지 않게 한다 (패널이 닫히면 풀어 준다)
  function setAwake(on) {
    if (on === awakeOn) return;
    awakeOn = on;
    try {
      if (chrome.power) on ? chrome.power.requestKeepAwake("system") : chrome.power.releaseKeepAwake();
    } catch (e) {}
    try {
      if (on && navigator.locks) {
        navigator.locks.request("zip-picker-run", () => new Promise((res) => {
          if (!awakeOn) return res();
          releaseLock = res;
        }));
      } else if (!on && releaseLock) {
        releaseLock();
        releaseLock = null;
      }
    } catch (e) {}
    $("awakeNote").hidden = !on;
  }
  // ---------- 대기열 저장 (패널을 닫았다 열어도 남게. 브라우저를 끌 때까지) ----------
  function serQ(q) {
    return { id: q.id, key: q.key, cand: q.cand, code: q.code, title: q.title, folder: q.folder, paths: q.paths, bytes: q.bytes, state: q.state, note: q.note, done: Array.from(q.done), written: Array.from(q.written) };
  }
  // 패널과 작은 창이 같이 열려 있으면 저장소를 함께 쓴다: 바뀐 게 있을 때만 쓰고(빈 창이 남의 대기열을 덮지 않게), 남이 쓴 것은 받아 온다
  const QME = Math.random().toString(36).slice(2);
  let qRev = 0;
  let qLast = "[]";
  const qStr = () => JSON.stringify(queue.map(serQ));
  const deQ = (x) => Object.assign({}, x, { done: new Set(x.done || []), written: new Map(x.written || []) });
  function saveQueueNow() {
    const s = qStr();
    if (s === qLast) return;
    qLast = s;
    try {
      chrome.storage.session.set({ zqueue: queue.map(serQ), zqrev: QME + ":" + ++qRev });
    } catch (e) {}
  }
  function mirrorQueue(arr) {
    queue = (arr || []).map(deQ);
    qLast = qStr();
    qSeq = queue.reduce((m, q) => Math.max(m, q.id || 0), qSeq);
    if (!queue.length) restoredNote = false;
    renderAll();
  }
  function scheduleSaveQueue() {
    if (qSaveT) return;
    qSaveT = setTimeout(() => {
      qSaveT = 0;
      saveQueueNow();
    }, 400);
  }
  async function restoreQueue() {
    let arr = [];
    try {
      arr = (await chrome.storage.session.get("zqueue")).zqueue || [];
    } catch (e) {}
    queue = arr.map((x) => {
      const wasRun = x.state === "run";
      return Object.assign(deQ(x), { state: wasRun ? "wait" : x.state, note: wasRun ? "중간에 멈췄어요" : x.note || "" });
    });
    qLast = JSON.stringify(arr); // 불러오기만 한 창은 저장소를 다시 쓰지 않는다
    qSeq = queue.reduce((m, q) => Math.max(m, q.id || 0), 0);
    if (queue.length) {
      restoredNote = true;
      sendBg({ type: "zlogPanel", note: "저장된 대기열 불러옴: " + queue.length + "개 작품, 남은 파일 " + queue.reduce((a, q) => a + q.paths.length - q.done.size, 0) + "개" });
    }
  }
  // 선택창: buttons = [{label, danger, primary}], 누른 번호를 돌려준다 (바깥을 눌러 닫으면 -1)
  function ask(title, text, buttons) {
    return new Promise((resolve) => {
      $("qmTitle").textContent = title;
      $("qmText").textContent = text;
      const box = $("qmBtns");
      box.textContent = "";
      buttons.forEach((b, i) => {
        const x = el("button", b.danger ? "danger" : b.primary ? "primary" : "", b.label);
        x.addEventListener("click", () => {
          $("qModal").hidden = true;
          askResolve = null;
          resolve(i);
        });
        box.appendChild(x);
      });
      askResolve = resolve;
      $("qModal").hidden = false;
    });
  }
  // 이 확장이 대기열 항목으로 저장한 파일만 지운다 (원래 있던 파일은 건드리지 않는다). 비게 된 폴더도 정리
  async function deleteWork(q, outDir) {
    let n = 0;
    const dirs = new Set();
    for (const rel of q.written.values()) {
      const segs = rel.split("/");
      const name = segs.pop();
      try {
        let d = outDir;
        for (const sg of segs) d = await d.getDirectoryHandle(sg);
        await d.removeEntry(name);
        n++;
        dirs.add(segs.join("/"));
      } catch (e) {}
    }
    for (const dp of Array.from(dirs).sort((a, b) => b.length - a.length)) {
      const segs = dp.split("/").filter(Boolean);
      while (segs.length) {
        try {
          let d = outDir;
          for (const sg of segs.slice(0, -1)) d = await d.getDirectoryHandle(sg);
          await d.removeEntry(segs[segs.length - 1]); // 비어 있지 않으면 실패하고 멈춘다
        } catch (e) {
          break;
        }
        segs.pop();
      }
    }
    q.written.clear();
    return n;
  }
  async function onStopClick() {
    if (!queueRun) {
      if (ctrl) ctrl.abort();
      return;
    }
    if ($("qModal").hidden === false) return;
    const canDelete = cfg.saveMode === "folder";
    const saved = Array.from(queue).reduce((a, q) => a + q.done.size, 0) + runWritten.size;
    const buttons = [{ label: "계속 받기", primary: true }, { label: "멈추고 대기열 저장 (나중에 남은 것만 이어받기)" }];
    if (canDelete) buttons.push({ label: "취소하고 이 작품에서 받은 파일 지우기", danger: true });
    const c = await ask("받기를 멈출까요?", "지금까지 " + saved + "개 저장됨", buttons);
    if (c < 1 || !queueRun) return;
    if (c === 2) {
      const t = queueCur;
      const n = t ? t.written.size + runWritten.size : 0;
      if (!t || !n) {
        say("goMsg", "지금 받던 작품에서 저장된 파일이 아직 없어요. 지울 게 없어서 '멈추고 대기열 저장'으로 처리할게요.");
      } else {
        const label = (t.code || t.folder) + (t.title ? " " + t.title : "");
        const c2 = await ask("받은 파일 " + n + "개를 지울까요?", label + "\n이 확장이 이번에 저장한 이 작품의 파일만 지워요. 폴더에 원래 있던 다른 파일과 이미 끝난 다른 작품은 그대로예요. 지운 파일은 휴지통에 가지 않아요.", [{ label: "지우기", danger: true }, { label: "돌아가기", primary: true }]);
        if (c2 !== 0 || !queueRun) return;
        stopMode = "delete";
        delTarget = t;
      }
    }
    if (!stopMode) stopMode = "save";
    queueStop = true;
    if (ctrl) ctrl.abort();
  }
  // ---------- 받기 대기열 ----------
  const Q_LABEL = { wait: "대기", run: "받는 중", done: "완료", fail: "일부 실패" };
  function qSub(q) {
    if (q.state === "run") {
      const ps = new Set(q.paths);
      const n = files().filter((e) => ps.has(e.path) && isDone(e)).length;
      return Math.max(n, q.done.size) + "/" + q.paths.length + "개 저장";
    }
    if (q.state === "fail") return q.done.size + "개 저장, " + (q.paths.length - q.done.size) + "개 남음" + (q.note ? " · " + q.note : "");
    return q.paths.length + "개 · " + fmtSize(q.bytes) + (q.note ? " · " + q.note : "");
  }
  function renderQueue() {
    scheduleSaveQueue();
    $("queueBox").hidden = !queue.length;
    $("qEmpty").hidden = !!queue.length;
    $("qStart").hidden = !queue.length;
    $("qBadge").hidden = !queue.length;
    $("qBadge").textContent = queue.length;
    if (!queue.length) return;
    const left = queue.reduce((a, q) => a + q.paths.length - q.done.size, 0);
    $("qNote").hidden = !restoredNote;
    $("qNote").textContent = "이전 대기열이 남아 있어요 · " + queue.length + "개 작품 · " + left + "개 남음\n'이어받기'를 누르면 이미 저장된 파일은 건너뛰고 남은 것만 받아요.";
    $("qClear").hidden = busy;
    $("qCount").textContent = queue.length + "/" + QMAX;
    const box = $("qList");
    box.textContent = "";
    for (const q of queue) {
      const row = el("div", "qrow");
      const t = el("div", "qt");
      t.append(el("b", "", q.code || q.folder), document.createTextNode(q.title || ""), el("span", "", qSub(q)));
      const tag = el("span", "qtag" + (q.state === "run" ? " run" : q.state === "done" ? " ok" : q.state === "fail" ? " err" : ""), Q_LABEL[q.state]);
      row.append(t, tag);
      if (!busy) {
        const x = el("button", "ib", "✕");
        x.title = "대기열에서 빼기";
        x.addEventListener("click", () => {
          queue = queue.filter((o) => o !== q);
          if (!queue.length) restoredNote = false;
          sendBg({ type: "zlogPanel", note: "대기열에서 뺌: " + (q.code || "작품") });
          renderAll();
        });
        row.append(x);
      }
      box.appendChild(row);
    }
    const resume = restoredNote || queue.some((q) => q.done.size > 0);
    $("qStart").textContent = (resume ? "이어받기 (" : "대기열 전부 받기 (") + queue.length + "개 작품)";
    $("qStart").disabled = busy;
  }
  function addToQueue() {
    if (busy || !zip || !cur) return;
    const list = pendingList();
    if (!list.length) return say("goMsg", "고른 파일이 없어요", "err");
    const { code, title } = workInfo();
    const key = code || cur.url;
    if (queue.some((q) => q.key === key)) return say("goMsg", "이미 대기열에 있는 작품이에요", "err");
    if (queue.length >= QMAX) return say("goMsg", "대기열은 " + QMAX + "개까지 담을 수 있어요", "err");
    queue.push({ id: ++qSeq, key, cand: Object.assign({}, cur, { queuedAt: Date.now() }), code, title, folder: folderName(), paths: list.map((e) => e.path), bytes: list.reduce((a, e) => a + diskSize(e), 0), state: "wait", note: "", done: new Set(), written: new Map() });
    sendBg({ type: "zlogPanel", note: "대기열 추가: " + (code || "작품") + " · " + list.length + "개 (" + queue.length + "/" + QMAX + ")" });
    say("goMsg", "대기열에 담았어요 (" + queue.length + "/" + QMAX + "). 다른 작품을 열어 계속 담을 수 있어요", "ok");
    renderAll();
  }
  // 대기열 실패가 "주소 만료"인지 가리는 진단 글: 담은 지 몇 분, 주소에 적힌 만료 시각 (서명 값은 쓰지 않는다)
  function queueAge(c) {
    let left = "주소에 만료 표시 없음";
    try {
      const x = Number(new URL(c.url).searchParams.get("Expires"));
      if (x) left = "주소 만료까지 " + Math.round((x * 1000 - Date.now()) / 60000) + "분";
    } catch (e) {}
    return " · 담은 지 " + Math.round((Date.now() - (c.queuedAt || Date.now())) / 60000) + "분 · " + left;
  }
  // 대기열 받기는 창 하나에서만: 다른 창이 받는 중이면 시작하지 않는다 (같은 작품을 두 번 받고 서로 덮던 것)
  let qStarting = false;
  async function runQueue() {
    if (busy || qStarting || !queue.length) return;
    if (!navigator.locks) return runQueueNow();
    qStarting = true;
    try {
      await navigator.locks.request("zip-picker-queue", { ifAvailable: true }, async (lock) => {
        if (!lock) return say("goMsg", "다른 창(패널·작은 창)에서 대기열을 받는 중이에요", "err");
        qStarting = false;
        await runQueueNow();
      });
    } finally {
      qStarting = false;
    }
  }
  async function runQueueNow() {
    if (busy || !queue.length) return;
    busy = true;
    renderAll(); // 폴더 고르기 창을 기다리는 사이 두 번째 클릭이 통과하지 않게 (동기로 먼저 막는다)
    let outDir = null;
    if (cfg.saveMode === "folder") {
      try {
        outDir = await ensureDir(false); // 첫 클릭 때 폴더 권한을 받아 둔다 (밤새 창이 뜨지 않게)
      } catch (e) {
        busy = false;
        renderAll();
        say("goMsg", e && e.name === "AbortError" ? "저장할 폴더를 고르지 않아서 받지 않았어요" : (e && e.message) || "저장 폴더를 열지 못했어요", "err");
        return;
      }
    }
    const items = queue.slice();
    queueRun = true;
    queueStop = false;
    stopMode = "";
    delTarget = null;
    restoredNote = false;
    queueTotal = items.length;
    say("goMsg", "");
    sendBg({ type: "zlogPanel", note: "대기열 시작: " + items.length + "개 작품" });
    showTab("queue");
    let idx = 0;
    const qScan = { total: 0, clean: 0, unavailable: 0, threats: [], skip: "" }; // 작품마다 나온 검사 결과를 합친 것
    try {
      for (const q of items) {
        idx++;
        queueNo = idx;
        if (queueStop) break;
        queueCur = q;
        q.state = "run";
        q.note = "";
        renderAll();
        await openZip(q.cand); // 받기 직전에 목록을 다시 읽는다 (주소·로그인이 오래되지 않게)
        let reopened = !!zip && !!cur && cur.url === q.cand.url;
        for (let k = 0; !reopened && !queueStop && k < 2; k++) { // 일시 오류로 앞 작품이 실패 처리되던 것: 2초 쉬고 두 번까지 다시 읽는다
          await new Promise((r) => setTimeout(r, 2000));
          await openZip(q.cand);
          reopened = !!zip && !!cur && cur.url === q.cand.url;
        }
        if (queueStop) {
          q.state = "wait";
          break;
        }
        if (!reopened) {
          q.state = "fail";
          q.note = "목록을 다시 읽지 못했어요" + ($("errBox").textContent ? " · " + $("errBox").textContent.slice(0, 60) : "");
          sendBg({ type: "zlogPanel", note: "대기열 " + idx + "/" + items.length + " 목록 다시 읽기 실패: " + ($("errBox").textContent || "원인 모름").slice(0, 120) + queueAge(q.cand) });
          continue;
        }
        const byPath = new Map(files().map((e) => [e.path, e]));
        sel.clear();
        let miss = 0;
        for (const p of q.paths) {
          const e = byPath.get(p);
          if (e && e.supported) sel.add(e.i);
          else miss++;
        }
        sendBg({ type: "zlogPanel", note: "대기열 " + idx + "/" + items.length + " 목록 다시 읽음 · 경로 매칭 " + (q.paths.length - miss) + "/" + q.paths.length });
        if (miss) sendBg({ type: "zlogPanel", note: "목록에서 못 찾은 파일 " + miss + "개: " + q.paths.filter((p) => !byPath.has(p)).slice(0, 3).join(", ") });
        savedFolder = q.folder;
        for (const e of files()) if (sel.has(e.i) && q.done.has(e.path)) setSt(e.i, "저장 완료", "ok", undefined, true);
        renderAll();
        const r = (await run({ inQueue: true, outDir })) || {};
        if (r.written) for (const [p, rel] of r.written) q.written.set(p, rel);
        if (r.scan) {
          for (const k of ["total", "clean", "unavailable"]) qScan[k] += r.scan[k];
          qScan.threats.push(...r.scan.threats);
          if (r.scan.skip) qScan.skip = r.scan.skip;
        }
        for (const e of files()) if (isDone(e)) q.done.add(e.path);
        const left = q.paths.length - q.done.size;
        if (r.aborted) {
          q.state = "wait";
          q.note = "중단됨";
        } else {
          q.state = left ? "fail" : "done";
          if (miss) q.note = "목록에 없는 파일 " + miss + "개";
          if (r.note) q.note = r.note;
          if (q.state === "done" && !(r.scan && r.scan.threats.length)) sendToBoard(q.code); // 바이러스 위협이 나온 작품은 보드로 보내지 않는다
        }
        sendBg({ type: "zlogPanel", note: "대기열 " + idx + "/" + items.length + " 끝: 저장 " + q.done.size + " / 남음 " + left });
        if (r.aborted) break;
      }
    } catch (err) {
      if (queueCur && queueCur.state === "run") {
        queueCur.state = "fail";
        queueCur.note = (err && err.message) || "오류";
      }
      sendBg({ type: "zlogPanel", note: "대기열 중 오류: " + ((err && err.message) || err) });
    }
    const aborted = queueStop;
    queueRun = false;
    queueCur = null;
    busy = false;
    let deleted = 0;
    const gone = stopMode === "delete" && delTarget ? delTarget : null;
    if (gone) {
      deleted = outDir ? await deleteWork(gone, outDir) : 0;
      queue = queue.filter((o) => o !== gone);
      sendBg({ type: "zlogPanel", note: "취소하고 지움: " + (gone.code || gone.folder) + " · 파일 " + deleted + "개" });
    }
    let ok = 0;
    let fail = 0;
    for (const q of items) {
      if (q === gone) continue;
      ok += q.done.size;
      if (q.state !== "wait") fail += q.paths.length - q.done.size;
    }
    queue = queue.filter((q) => q.state !== "done");
    lastRun = { dir: items.length + "개 작품", ok, fail, where: outDir ? outDir.name : "", scan: qScan.total || qScan.threats.length ? qScan : null };
    sendBg({ type: "zlogPanel", note: "대기열 끝: 저장 " + ok + " / 실패 " + fail + (aborted ? " (중단: " + (stopMode || "save") + ")" : "") });
    if (gone) say("goMsg", "취소했어요. " + (gone.code || gone.folder) + " 파일 " + deleted + "개를 지웠어요. 남은 작품은 대기열에 있어요.");
    else if (aborted) say("goMsg", "멈췄어요. " + ok + "개는 저장됐고, 남은 작품은 대기열에 저장돼 있어요. '이어받기'로 남은 것만 받아요.");
    saveQueueNow();
    renderAll();
    if (!aborted) announceDone(lastRun);
  }
  // 코드로 DLsite에서 작품 제목을 찾아온다 (실패해도 조용히 코드만 보여준다. 못 찾은 결과도 7일간 기억해 재시도를 줄인다)
  async function lookupTitle(code) {
    if (!code) return "";
    const key = "t_" + code;
    const got = (await chrome.storage.local.get(key))[key];
    if (typeof got === "string") return got;
    if (got && typeof got === "object") {
      if (got.t) return got.t;
      if (Date.now() - (got.at || 0) < 7 * 86400 * 1000) return "";
    }
    const first = /^BJ/i.test(code) ? "books" : /^V[JE]/i.test(code) ? "pro" : "maniax";
    const fetchOne = async (sec) => {
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 5000);
      try {
        const res = await fetch("https://www.dlsite.com/" + sec + "/product/info/ajax?product_id=" + code + "&cdn_cache_min=1", { signal: ctl.signal });
        if (!res.ok) throw new Error("http");
        const j = await res.json();
        const t = j && j[code] && j[code].work_name;
        if (!t) throw new Error("empty");
        return t;
      } finally {
        clearTimeout(to);
      }
    };
    let found = "";
    try {
      found = await fetchOne(first);
    } catch (e) {
      const rest = ["maniax", "home", "books", "pro"].filter((s) => s !== first);
      try {
        found = await Promise.any(rest.map(fetchOne));
      } catch (e2) {}
    }
    if (found) {
      await chrome.storage.local.set({ [key]: found });
      return found;
    }
    await chrome.storage.local.set({ [key]: { t: "", at: Date.now() } }).catch(() => {});
    return "";
  }
  async function fillTitle() {
    const z = zip;
    if (!z || z.title || z.looked) return;
    const code = detectCode();
    const t = await lookupTitle(code);
    if (t && zip === z) {
      z.looked = t;
      renderWork();
      renderFolder(); // 제목이 들어왔으니 기본 폴더 이름도 갱신
    }
  }
  // "RJ01618225  작품 제목" 한 줄: 코드만 보고 헷갈리지 않게
  function workInfo() {
    const code = zip ? detectCode() : "";
    let title = (zip && zip.title) || "";
    if (!title && zip && zip.looked) title = zip.looked;
    if (!title && zip && tab && tab.title && code && tab.title.toUpperCase().includes(code)) title = tab.title.replace(/\s+/g, " ").trim();
    if (title && code) title = Organize.stripCode(title, code) || title;
    if (title.length > 120) title = title.slice(0, 120) + "…";
    return { code, title };
  }
  function renderWork() {
    const n = $("workLine");
    n.textContent = "";
    const { code, title } = workInfo();
    if (code || title) {
      if (code) n.appendChild(el("b", "", code));
      if (title) n.appendChild(document.createTextNode(title));
    }
    n.hidden = !(zip && (code || title));
  }
  function renderTop() {
    renderWork();
    let big;
    if (busy) big = (queueRun ? "대기열 " + queueNo + "/" + queueTotal + "번째 작품\n" : "") + "받는 중이에요… " + Math.min(runIdx, runTotal) + "/" + runTotal;
    else if (lastRun) big = lastRun.fail ? lastRun.ok + "개 받았어요\n" + lastRun.fail + "개는 받지 못했어요" : "다 받았어요!";
    else if (loading) big = cur && (cur.kind === "tracks" || cur.kind === "links") ? "파일 목록을 읽는 중이에요…" : "ZIP 안을 읽는 중이에요…";
    else if (zip) big = "파일 " + files().length + "개를 찾았어요!";
    else big = "사이트의 ZIP 다운로드 버튼을\n눌러 주세요";
    $("big").textContent = big;
    $("emptyBox").hidden = !!zip || loading || !!$("errBox").textContent;
    $("main").hidden = !zip;
    $("saveBox").hidden = !zip;
    if (!busy) $("pct").hidden = true;
    renderFail();
    $("doneBox").hidden = !(lastRun && lastRun.ok > 0 && !busy);
    if (lastRun) $("doneText").textContent = (lastRun.where ? lastRun.where : "다운로드 폴더") + " › " + lastRun.dir + " 안에 있어요";
    $("lnkFolder").hidden = !!(lastRun && lastRun.where);
    $("pickBox").hidden = cands.length < 2;
    renderQueue();
  }
  function renderFail() {
    const bad = lastRun && lastRun.fail && !busy ? files().filter((e) => (status.get(e.i) || {}).cls === "err") : [];
    $("failBox").hidden = !bad.length;
    $("failTitle").textContent = "받지 못한 파일 " + bad.length + "개";
    const box = $("failList");
    box.textContent = "";
    for (const e of bad) {
      const row = el("div", "", e.name);
      row.appendChild(el("small", "", status.get(e.i).text));
      box.appendChild(row);
    }
  }
  function renderCands() {
    const s = $("cands");
    s.textContent = "";
    cands.forEach((c, i) => {
      const o = el("option", "", (c.name || shortUrl(c.url)) + (c.size ? " · " + fmtSize(c.size) : ""));
      o.value = String(i);
      s.appendChild(o);
    });
    const idx = cur ? cands.findIndex((c) => c.url === cur.url) : -1;
    if (idx >= 0) s.value = String(idx);
    const c = cur;
    $("candInfo").textContent = c && c.ranges === false ? "서버가 부분 받기를 알려주지 않았어요 (그래도 시도해 볼게요)" : "";
  }
  function shortUrl(u) {
    try {
      return decodeURIComponent(new URL(u).pathname.split("/").filter(Boolean).pop() || u);
    } catch (e) {
      return u;
    }
  }
  function renderAll() {
    renderTop();
    renderChips();
    renderAudioNote();
    renderSum();
    renderTree();
    renderFolder();
    renderGo();
  }
  function scheduleTree() {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      renderTree();
    });
  }
  function setSt(i, text, cls, pct) {
    const st = { text, cls: cls || "", pct };
    status.set(i, st);
    const h = stEls.get(i);
    if (h) {
      h.t.textContent = text;
      h.row.className = "st" + (cls ? " " + cls : "");
      if (typeof pct === "number") {
        if (!h.bar) {
          h.bar = el("div", "bar");
          h.f = el("div");
          h.bar.appendChild(h.f);
          h.row.appendChild(h.bar);
        }
        h.f.style.width = pct + "%";
      } else if (h.bar) {
        h.bar.remove();
        h.bar = null;
        h.f = null;
      }
      return;
    }
    const tr = trEls.get(i);
    if (tr) {
      tr.row.insertAdjacentElement("afterend", makeStEl(i, st, tr.depth));
      return;
    }
    scheduleTree();
  }
  function showErr(title, hint) {
    const b = $("errBox");
    b.textContent = "";
    if (title) {
      b.appendChild(el("div", "", title));
      if (hint) b.appendChild(el("div", "mut", hint));
    }
    b.hidden = !title;
  }
  function errText(e) {
    const c = e && e.code;
    if (e && e.src === "links") return [e.message, ""];
    if (e && e.src === "tracks") {
      if (e.status === 401 || e.status === 403) return ["서버가 접근을 막았어요 (HTTP " + e.status + ").", "사이트에 로그인한 상태에서 작품 페이지를 새로고침한 뒤 다시 불러오세요. 로그인 정보는 사이트가 목록을 부를 때만 따라 읽어요."];
      if (e.status === 404) return ["파일 목록을 찾지 못했어요 (HTTP 404).", "작품 번호나 주소를 확인해 보세요."];
      return [e.message, ""];
    }
    if (c === "norange")
      return ["이 서버는 ZIP의 일부만 받는 방식(Range)을 지원하지 않아요. 그래서 ZIP 안을 미리 볼 수 없어요.", "ZIP을 통째로 받아야 하는 사이트예요. 아래 '통째로 받기'를 쓰거나, 사이트의 다운로드 방식을 확인해 보세요."];
    if (e && (e.status === 401 || e.status === 403))
      return ["서버가 접근을 막았어요 (HTTP " + e.status + ").", "로그인이 풀렸거나 주소가 만료됐을 수 있어요. 사이트에서 ZIP 버튼을 다시 누르거나, 설정에서 Referer 옵션을 켜 보세요."];
    if (e && e.status === 404) return ["ZIP을 찾지 못했어요 (HTTP 404).", "주소가 만료됐을 수 있어요. 사이트에서 ZIP 버튼을 다시 눌러 보세요."];
    if (c === "noeocd") return ["ZIP 파일이 아니거나 손상된 것 같아요.", ""];
    if (c === "empty") return [e.message || "파일이 없어요", ""];
    if (c === "timeout") return [e.message, ""];
    return ["ZIP을 읽지 못했어요: " + ((e && e.message) || "알 수 없는 오류"), ""];
  }

  // ---------- 저장소 ----------
  function saveCfg() {
    chrome.storage.local.set(cfg);
  }
  function sendBg(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, () => {
          void chrome.runtime.lastError;
          resolve();
        });
      } catch (e) {
        resolve();
      }
    });
  }
  async function renderDiag() {
    const o = await chrome.storage.session.get("zlog");
    const list = o.zlog || [];
    const pad = (n) => String(n).padStart(2, "0");
    $("diagText").textContent = list.length
      ? list
          .map((x) => {
            const d = new Date(x.t);
            const parts = [pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()), x.kind];
            if (x.where) parts.push(x.where);
            if (x.name) parts.push("파일 " + x.name);
            if (x.ct || x.mime) parts.push(x.ct || x.mime);
            if (x.size) parts.push(fmtSize(x.size));
            if (x.note) parts.push("→ " + x.note);
            return parts.join(" · ");
          })
          .join("\n")
      : "아직 기록이 없어요. 사이트에서 다운로드를 눌러 보세요.";
  }
  // 화면을 비우거나 다른 목록을 열기 직전에, 지금 체크를 기억해 둔다 (실수로 뒤로 가도 돌아오면 되살리려고)
  function stash() {
    if (!zip || !cur || loading || lastRun) return;
    memo.set(cur.url, new Set(files().filter((e) => sel.has(e.i)).map((e) => e.path)));
  }
  // 기억해 둔 체크를 새로 열린 목록에 덮어씌운다. 기억이 없으면 기본 선택 그대로
  function restoreSelect() {
    const m = cur && memo.get(cur.url);
    if (!m) return;
    sel.clear();
    for (const e of files()) if (e.supported && m.has(e.path)) sel.add(e.i);
    sendBg({ type: "zlogPanel", note: "이전에 고른 체크 " + sel.size + "개를 되살렸어요" });
  }
  async function loadCands() {
    if (!tab) return;
    const key = "z" + tab.id;
    const o = await chrome.storage.session.get(key);
    cands = o[key] || [];
    const pageList = tab && tab.url ? TracksSource.urlFromWorkPage(tab.url) : "";
    if (pageList) {
      // 지금 보고 있는 작품의 목록을 맨 앞에 (사이트 안에서 다른 작품으로 옮겨 다녀도 맞게)
      const m = cands.find((c) => c.url === pageList) || { kind: "tracks", url: pageList, name: "파일 목록", size: 0, time: 0 };
      cands = [m].concat(cands.filter((c) => c !== m && c.kind !== "tracks"));
    }
    if (!cands.length) {
      // 이 탭에 묶인 기록이 없으면, 방금(10분 안) 감지된 ZIP을 대신 보여준다
      const g = (await chrome.storage.session.get("zlatest")).zlatest;
      // 감지한 탭이 이미 닫혔을 때(다운로드용 새 탭이 바로 닫히는 사이트)만 대신 보여준다
      let orphan = false;
      if (g && g.tabId !== tab.id) {
        try {
          await chrome.tabs.get(g.tabId);
        } catch (e) {
          orphan = true;
        }
      }
      if (g && g.url && (g.tabId === tab.id || orphan) && Date.now() - (g.time || 0) < 600000) {
        cands = [g];
        sendBg({ type: "zlogPanel", note: "이 탭에 기록이 없어 최근 감지된 ZIP을 대신 엽니다" });
      }
    }
    cands = cands.filter((c) => !(dismissed.has(c.url) && (c.time || 0) <= dismissed.get(c.url)));
    // 이 탭에서 사이트가 바뀌어 지금 보던 목록이 더는 없으면(직접 넣은 주소는 제외) 화면을 비운다
    if (!busy && cur && !cur.manual && !cands.some((c) => c.url === cur.url)) {
      stash();
      loadToken++;
      zip = null;
      root = null;
      cur = null;
      lastTop = "";
      loading = false;
      sel.clear();
      status.clear();
      lastRun = null;
      showErr("");
      renderAll();
    }
    renderCands();
    renderTop();
    if (cands.length && cands[0].url !== lastTop && !busy) {
      lastTop = cands[0].url;
      openZip(cands[0]);
    }
  }

  // ---------- ZIP 열기 ----------
  async function applyReferer(url) {
    let host = "";
    try {
      host = new URL(url).host;
    } catch (e) {}
    const hosts = [host];
    if (zip && zip.tracks) for (const e of zip.files.slice(0, 50)) try { hosts.push(new URL(e.url).host); } catch (x) {}
    await sendBg({ type: "setReferer", referer: cfg.referer && tab && tab.url ? tab.url : null, hosts: Array.from(new Set(hosts)) });
  }
  async function openZip(c) {
    $("modal").hidden = true;
    stash();
    const my = ++loadToken;
    cur = c;
    zip = null;
    root = null;
    sel.clear();
    status.clear();
    lastRun = null;
    savedFolder = folderMemo.get(c.url);
    loading = true;
    showErr("");
    say("goMsg", "");
    renderCands();
    renderAll();
    try {
      if (c.kind === "tracks" || c.kind === "links") {
        await (c.kind === "links" ? openLinks(c, my) : openTracks(c, my));
        if (my !== loadToken) return; // 그 사이 다른 목록을 열었으면, 새 목록의 "읽는 중" 상태를 건드리지 않는다
        loading = false;
        renderAll();
        fillTitle();
        return;
      }
      await applyReferer(c.url);
      const r = await ZipIndex.list(c.url, { encoding: cfg.enc });
      if (my !== loadToken) return;
      zip = { total: r.total, entries: r.entries, files: r.entries.filter((e) => !e.isDir) };
      if (!zip.files.length) throw Object.assign(new Error("ZIP 안에 파일이 없어요"), { code: "empty" });
      buildTree();
      zip.audio = await probeAudio(c, zip.files);
      if (my !== loadToken) return;
      defaultSelect();
      restoreSelect();
    } catch (e) {
      if (my !== loadToken) return;
      zip = null;
      const [t, h] = errText(e);
      showErr(t, h);
      sendBg({ type: "zlogPanel", note: "패널에서 목록 열기 실패: " + t });
    }
    loading = false;
    renderAll();
    fillTitle();
  }

  // ---------- 폴더식 사이트(파일마다 따로 받는 곳) ----------
  async function openTracks(c, my) {
    const host = new URL(c.url).host;
    const auth = ((await chrome.storage.session.get("zauth")).zauth || {})[host] || "";
    await applyReferer(c.url);
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), 20000);
    let r;
    try {
      r = await TracksSource.fetchTracks(c.url, { auth, signal: ctl.signal });
    } catch (e) {
      if (ctl.signal.aborted) throw Object.assign(new Error("목록을 읽는 데 시간이 너무 오래 걸려요 (20초). 다시 시도해 보세요"), { code: "timeout", src: "tracks" });
      throw e;
    } finally {
      clearTimeout(to);
    }
    if (my !== loadToken) return;
    if (!r.entries.length) throw Object.assign(new Error("파일이 없어요"), { code: "empty" });
    if (r.code && !String(c.name || "").startsWith(r.code)) cur = Object.assign({}, c, { name: r.code });
    zip = { total: 0, entries: r.entries, files: r.entries, tracks: true, code: r.code, title: r.title };
    buildTree();
    zip.audio = await probeTracksAudio(r.entries);
    if (my !== loadToken) return;
    defaultSelect();
    restoreSelect();
  }
  // ---------- 페이지 링크 모으기 (파일마다 따로 링크가 걸린 페이지) ----------
  async function openLinks(c, my) {
    // 대기열에서 다시 읽을 때도 처음 그 페이지에서 읽는다 (탭이 닫히거나 다른 페이지로 갔으면 실패)
    let t = null;
    try {
      t = await chrome.tabs.get(c.tabId);
    } catch (e) {}
    if (!t || (t.url && t.url !== c.url)) throw Object.assign(new Error("그 페이지가 닫혔거나 다른 페이지로 바뀌었어요"), { code: "gone", src: "links" });
    const res = await chrome.scripting.executeScript({
      target: { tabId: c.tabId },
      func: () => Array.from(document.querySelectorAll("a[href]")).map((a) => ({ href: a.href, text: (a.textContent || "").trim().slice(0, 200) })),
    });
    if (my !== loadToken) return;
    const r = TracksSource.fromLinks((res && res[0] && res[0].result) || [], c.url);
    if (!r.entries.length) {
      const msg = r.hosted ? "이 페이지의 링크 " + r.hosted + "개는 BuzzHeavier 안내 페이지로 가는 링크라서 이 확장으로는 받을 수 없어요. 사이트에서 직접 받아 주세요. (삭제된 파일일 수도 있어요)" : "이 페이지에서 받을 만한 파일 링크를 못 찾았어요";
      throw Object.assign(new Error(msg), { code: "empty", src: "links" });
    }
    zip = { total: 0, entries: r.entries, files: r.entries, tracks: true, code: r.code, title: r.title };
    await applyReferer(c.url);
    buildTree();
    zip.audio = await probeTracksAudio(r.entries);
    if (my !== loadToken) return;
    defaultSelect();
    restoreSelect();
    sendBg({ type: "zlogPanel", note: "페이지 링크 " + r.entries.length + "개를 모았어요" });
  }
  async function loadLinks() {
    if (busy || !tab || !/^https?:/i.test(tab.url || "")) {
      showErr("받을 수 있는 웹 페이지가 아니에요.", "");
      renderTop();
      return;
    }
    openZip({ kind: "links", manual: true, tabId: tab.id, url: tab.url, name: Organize.pickCode([tab.url]) || shortUrl(tab.url), size: 0, time: Date.now() });
  }
  // 길이(duration)와 크기로 mp3 비트레이트를 바로 계산하고, wav는 앞부분만 읽어서 변환 가능한지 본다
  async function probeTracksAudio(list) {
    const a = { mp3Kbps: 0, mp3Vbr: false, wavRate: 0, wavOk: false, wavErr: "" };
    const mp3 = list.filter((e) => e.supported && e.ext === "mp3" && e.duration >= 3).sort((x, y) => y.usize - x.usize)[0];
    if (mp3) a.mp3Kbps = Math.round((mp3.usize * 8) / mp3.duration / 1000);
    const w = list.filter((e) => e.supported && e.ext === "wav").sort((x, y) => y.usize - x.usize)[0];
    if (w) {
      try {
        const h = WavMp3.parseWavHeader(await Promise.race([TracksSource.head(w.url, 64 * 1024), new Promise((_, rej) => setTimeout(() => rej(new Error("WAV 확인 시간 초과")), 8000))]));
        if (!h) throw new Error("WAV 헤더를 읽지 못했어요");
        const err = wavFmtOk(h.fmt);
        a.wavRate = h.fmt.sampleRate * h.fmt.channels * (h.fmt.bits / 8);
        if (err) a.wavErr = err;
        else a.wavOk = true;
      } catch (e) {
        a.wavErr = (e && e.message) || "WAV를 확인하지 못했어요";
      }
    }
    return a;
  }

  // ---------- 폴더에 바로 저장 (File System Access) ----------
  function idb() {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open("zip-picker", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  async function idbGet(k) {
    try {
      const db = await idb();
      return await new Promise((res) => {
        const q = db.transaction("kv").objectStore("kv").get(k);
        q.onsuccess = () => res(q.result || null);
        q.onerror = () => res(null);
      });
    } catch (e) {
      return null;
    }
  }
  async function idbSet(k, v) {
    try {
      const db = await idb();
      await new Promise((res) => {
        const t = db.transaction("kv", "readwrite");
        t.objectStore("kv").put(v, k);
        t.oncomplete = res;
        t.onerror = () => {
          sendBg({ type: "zlogPanel", note: "저장 폴더 기억 실패: " + ((t.error && t.error.message) || "알 수 없는 오류") });
          res();
        };
      });
    } catch (e) {
      sendBg({ type: "zlogPanel", note: "저장 폴더 기억 실패: " + ((e && e.message) || e) });
    }
  }
  function renderSave() {
    const on = cfg.saveMode === "folder";
    $("saveRow").hidden = !on;
    const mark = saveDir && host.state === "ok" && host.root && cfg.hostConv ? (pair === "same" ? " · ✔ 변환 폴더와 같아요" : pair === "diff" ? " · ⚠ 변환 폴더와 달라요" : "") : "";
    $("saveInfo").textContent = (saveDir ? "저장: " + saveDir.name : "저장: 아직 안 골랐어요 (받기를 누르면 고르는 창이 떠요)") + mark;
    $("lnkPick").textContent = saveDir ? "바꾸기" : "저장 위치 고르기";
    $("setSaveBox").hidden = !on;
    $("setSaveInfo").textContent = saveDir ? "지금: " + saveDir.name : "아직 안 골랐어요";
    $("lnkSetPick").textContent = saveDir ? "저장 폴더 바꾸기" : "저장 폴더 고르기";
  }
  // 사용자 클릭 직후에 불러야 한다 (폴더 고르는 창, 권한 요청은 클릭이 있어야 뜸)
  async function ensureDir(forcePick) {
    if (window.__testDir) return (saveDir = window.__testDir);
    let h = saveDir;
    if (h && !forcePick) {
      let p = await h.queryPermission({ mode: "readwrite" });
      if (p !== "granted") p = await h.requestPermission({ mode: "readwrite" });
      if (p !== "granted") h = null;
    }
    if (!h || forcePick) {
      if (!window.showDirectoryPicker) throw new Error("이 브라우저는 폴더 고르기를 지원하지 않아요. 설정에서 '브라우저 다운로드로 저장'을 쓰세요.");
      h = await window.showDirectoryPicker({ id: "zip-picker", mode: "readwrite" });
      await idbSet("dir", h);
    }
    saveDir = h;
    renderSave();
    return h;
  }
  // 폴더/파일 이름을 만든다. 브라우저가 이름을 거부하면(Name is not allowed) 더 단순한 이름으로 다시 시도한다
  async function nameOp(seg, op) {
    let last = null;
    for (const n of TracksSource.fsCandidates(seg)) {
      for (let k = 0; ; k++) {
        try {
          return await op(n);
        } catch (e) {
          last = e;
          if (e && e.name === "NotAllowedError") {
            // 이름 문제가 아니라 폴더 권한·잠금 문제다 (이름을 바꿔 봐야 소용없다). 잠깐 기다렸다 같은 이름으로 다시 해 본다
            if (k < 3) {
              await new Promise((r) => setTimeout(r, 400 * (k + 1)));
              continue;
            }
            let perm = "알 수 없음";
            try {
              if (saveDir) perm = await saveDir.queryPermission({ mode: "readwrite" });
            } catch (x) {}
            sendBg({ type: "zlogPanel", note: "폴더 쓰기 거부(NotAllowedError): " + seg + " · 저장 폴더 권한 " + perm + " · " + (e.message || "") });
            throw new Error("저장 폴더에 쓸 수 없어요 (권한: " + perm + "). 저장 폴더를 다시 골라 주세요");
          }
          if (!(e && (e.name === "TypeError" || /not allowed|invalid/i.test(e.message || "")))) throw e;
          break;
        }
      }
    }
    throw new Error('이름을 만들 수 없어요: "' + seg + '" (' + ((last && last.message) || "") + ")");
  }
  async function openUniqueWritable(root, rel) {
    const segs = rel.split("/");
    let name = segs.pop();
    let d = root;
    const usedSegs = [];
    for (const sgm of segs) {
      let used = sgm;
      d = await nameOp(sgm, (n) => {
        used = n;
        return d.getDirectoryHandle(n, { create: true });
      });
      usedSegs.push(used);
    }
    // 같은 이름이 있으면 덮어쓰지 않고 " (1)" 식으로 붙인다
    const dot = name.lastIndexOf(".");
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    let n = 0;
    for (;;) {
      try {
        await d.getFileHandle(name);
        n++;
        name = base + " (" + n + ")" + ext;
      } catch (e) {
        break;
      }
    }
    const fh = await nameOp(name, (n) => {
      name = n;
      return d.getFileHandle(n, { create: true });
    });
    const w = await fh.createWritable();
    return { d, name, w, rel: usedSegs.concat([name]).join("/") };
  }
  async function writeToDir(root, rel, blob) {
    const out = await openUniqueWritable(root, rel);
    try {
      await out.w.write(blob);
      await out.w.close();
      return out.rel; // 실제로 저장된 경로 (이름이 바뀌었을 수 있다)
    } catch (e) {
      try {
        await out.w.abort();
      } catch (x) {}
      try {
        await out.d.removeEntry(out.name);
      } catch (x) {}
      const full = e && (e.name === "QuotaExceededError" || /quota|space/i.test(e.message || ""));
      throw new Error(full ? "디스크 공간이 부족해요" : "저장하지 못했어요: " + ((e && e.message) || e));
    }
  }
  // 대용량 파일은 메모리에 통째로 올리지 않고 최대 4MB 조각 단위로 바로 디스크에 쓴다.
  const STREAM_FLUSH_BYTES = 4 * 1024 * 1024;
  async function writeStreamToDir(root, rel, iter) {
    const out = await openUniqueWritable(root, rel);
    try {
      let buf = [];
      let bufLen = 0;
      let wrote = false;
      for await (const chunk of iter) {
        buf.push(chunk);
        bufLen += chunk.length;
        if (bufLen >= STREAM_FLUSH_BYTES) {
          await out.w.write(new Blob(buf));
          buf = [];
          bufLen = 0;
          wrote = true;
        }
      }
      if (bufLen > 0 || !wrote) await out.w.write(new Blob(buf));
      await out.w.close();
      return out.rel;
    } catch (e) {
      try {
        await out.w.abort();
      } catch (x) {}
      try {
        await out.d.removeEntry(out.name);
      } catch (x) {}
      if (e && (e.name === "AbortError" || e.src === "tracks" || (typeof e.code === "string" && e.code !== ""))) throw e;
      const full = e && (e.name === "QuotaExceededError" || /quota|space/i.test(e.message || ""));
      throw new Error(full ? "디스크 공간이 부족해요" : "저장하지 못했어요: " + ((e && e.message) || e));
    }
  }

  // "감지 목록 비우기": 목록뿐 아니라 지금 열린 화면까지 비우고, 방금 보이던 목록은 다시 감지되기 전까지 숨긴다 (asmr.one은 주소만 보고 되살아나서)
  async function clearDetected() {
    if (busy) return; // 받는 도중에는 화면을 건드리지 않는다
    if (tab) await sendBg({ type: "zipClear", tabId: tab.id });
    const now = Date.now();
    cands.forEach((c) => dismissed.set(c.url, now));
    if (cur) dismissed.set(cur.url, now);
    memo.clear();
    folderMemo.clear();
    cands = [];
    loadToken++;
    zip = null;
    root = null;
    cur = null;
    lastTop = "";
    loading = false;
    sel.clear();
    status.clear();
    lastRun = null;
    savedFolder = undefined;
    showErr("");
    say("goMsg", "");
    renderCands();
    renderAll();
  }
  // 팝업을 닫으면: 전부 잘 받았을 때는 감지 목록을 자동으로 비우고 처음 화면으로 돌아간다 (실패가 있으면 다시 시도할 수 있게 남김)
  function closeModal() {
    $("modal").hidden = true;
    const r = lastRun;
    if (busy || !r || r.fail || !r.ok || (r.scan && r.scan.threats.length)) return; // 위협이 나왔으면 목록을 남겨 둔다
    clearDetected();
  }

  // ---------- 다 받았을 때 알림 ----------
  // 팝업에 붙일 바이러스 검사 결과 줄
  function scanLine(s) {
    if (!s) return "";
    if (s.threats.length) return "\n\n⚠ Defender가 위협을 발견했어요. 열지 마세요:\n" + s.threats.slice(0, 5).join("\n") + (s.threats.length > 5 ? "\n…외 " + (s.threats.length - 5) + "개" : "");
    if (s.skip) return "\n\n바이러스 검사는 " + s.skip + " 하지 못했어요";
    return "\n\n바이러스 검사: " + s.clean + "개 이상 없음" + (s.unavailable ? ", " + s.unavailable + "개는 검사 못 함" : "");
  }
  function announceDone(r) {
    const where = (r.where ? r.where : "다운로드 폴더") + " › " + r.dir;
    const threats = r.scan ? r.scan.threats : [];
    const title = threats.length ? "⚠ 위협이 발견됐어요" : r.fail ? (r.ok ? r.ok + "개 저장, " + r.fail + "개 실패" : "저장하지 못했어요") : "저장 완료!";
    $("mTitle").textContent = title;
    $("mTitle").className = "mt" + (r.fail || threats.length ? " warn" : "");
    $("mText").textContent = (r.ok ? r.ok + "개를 저장했어요\n" : "") + where + scanLine(r.scan);
    $("modal").hidden = false;
    $("mClose").focus();
    // 다른 창/탭을 보고 있었다면 브라우저 알림으로도 알리고, 누르면 이 창으로 돌아온다
    if (!document.hasFocus() || document.hidden) {
      chrome.windows.getCurrent((w) => {
        void chrome.runtime.lastError;
        chrome.tabs.getCurrent((t) => {
          void chrome.runtime.lastError;
          try {
            chrome.notifications.create(
              "zpdone:" + (w ? w.id : "") + ":" + (t ? t.id : ""),
              { type: "basic", iconUrl: chrome.runtime.getURL("icons/icon128.png"), title, message: where + " (눌러서 돌아가기)", requireInteraction: false },
              () => void chrome.runtime.lastError
            );
          } catch (e) {}
        });
      });
    }
  }

  // ---------- 받기 ----------
  function saveBlob(blob, filename) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      let dlId = null;
      const done = (fn) => (v) => {
        if (ctrl && ctrl.signal) ctrl.signal.removeEventListener("abort", onAbort);
        fn(v);
      };
      const onAbort = () => {
        if (dlId !== null) {
          dl.delete(dlId);
          if (chrome.downloads.cancel) chrome.downloads.cancel(dlId).catch(() => {});
        }
        URL.revokeObjectURL(url);
        reject(Object.assign(new Error("중단됨"), { name: "AbortError" }));
      };
      if (ctrl && ctrl.signal) {
        if (ctrl.signal.aborted) return onAbort();
        ctrl.signal.addEventListener("abort", onAbort, { once: true });
      }
      chrome.downloads.download({ url, filename, conflictAction: "uniquify", saveAs: false }, (id) => {
        if (chrome.runtime.lastError || id === undefined) {
          if (ctrl && ctrl.signal) ctrl.signal.removeEventListener("abort", onAbort);
          URL.revokeObjectURL(url);
          reject(new Error(chrome.runtime.lastError ? chrome.runtime.lastError.message : "저장을 시작하지 못했어요"));
          return;
        }
        if (ctrl && ctrl.signal && ctrl.signal.aborted) {
          if (chrome.downloads.cancel) chrome.downloads.cancel(id).catch(() => {});
          return;
        }
        dlId = id;
        dl.set(id, { url, resolve: done(resolve), reject: done(reject) });
      });
    });
  }
  chrome.downloads.onChanged.addListener((d) => {
    const info = dl.get(d.id);
    if (!info || !d.state) return;
    if (d.state.current === "complete") {
      URL.revokeObjectURL(info.url);
      dl.delete(d.id);
      lastDlId = d.id;
      info.resolve(d.id);
    } else if (d.state.current === "interrupted") {
      URL.revokeObjectURL(info.url);
      dl.delete(d.id);
      info.reject(new Error("저장이 중단됐어요 (" + ((d.error && d.error.current) || "디스크 공간을 확인해 보세요") + ")"));
    }
  });
  if (chrome.downloads.onErased) {
    chrome.downloads.onErased.addListener((id) => {
      const info = dl.get(id);
      if (!info) return;
      URL.revokeObjectURL(info.url);
      dl.delete(id);
      info.reject(new Error("다운로드 목록에서 지워져 저장이 취소됐어요"));
    });
  }

  const CONV_PARALLEL = 3; // 동시에 바꾸는 wav 수 (곡마다 연결 1개 + 결과 mp3를 메모리에 들고 있어서 작게)
  // 워커에서 ZIP의 WAV를 받으며 바로 MP3로 바꾼다. WAV는 어디에도 저장되지 않는다.
  function convertWithWorker(e, onPct) {
    return new Promise((resolve, reject) => {
      let w;
      try {
        w = new Worker("convert-worker.js");
      } catch (err) {
        reject(new Error("변환을 시작하지 못했어요: " + err.message));
        return;
      }
      const onAbort = () => {
        w.terminate();
        reject(Object.assign(new Error("중단됨"), { name: "AbortError" }));
      };
      ctrl.signal.addEventListener("abort", onAbort, { once: true });
      const end = () => ctrl.signal.removeEventListener("abort", onAbort);
      w.onmessage = (ev) => {
        const m = ev.data || {};
        if (m.type === "progress") onPct(m.pct);
        else if (m.type === "done") {
          end();
          w.terminate();
          resolve(new Blob(m.parts, { type: "audio/mpeg" }));
        } else if (m.type === "error") {
          end();
          w.terminate();
          reject(new Error("변환 실패: " + m.message));
        }
      };
      w.onerror = () => {
        end();
        w.terminate();
        reject(new Error("변환 엔진을 불러오지 못했어요 (lame.min.js 확인)"));
      };
      if (e.kind === "url") w.postMessage({ kind: "url", url: e.url, size: e.usize, kbps: cfg.kbps });
      else w.postMessage({ url: runCur.url, entry: e, kbps: cfg.kbps });
    });
  }

  // 받기 시작은 이 래퍼를 통해서만 한다.
  // 이유: 안쪽 run()은 폴더 고르기·변환 폴더 확인 같은 await를 지난 뒤에야 busy를 세웠다.
  // 그 사이 "받기"를 한 번 더 누르면 두 번째 실행이 그대로 통과해서 받기가 두 번 돌았다.
  // 여기서 맨 먼저 busy를 세우고(동기라 경합이 없다) finally로 반드시 푼다. 예외로 빠져도 안 걸린 채 남지 않는다.
  // 대기열(runQueue)은 작품마다 run({inQueue:true})을 부르므로 여기서 busy를 요구하지 않는다.
  async function startRun(opts) {
    const inQueue = !!(opts && opts.inQueue);
    if (inQueue) return run(opts);
    if (busy || !zip) return;
    busy = true;
    try {
      return await run(opts);
    } finally {
      busy = false;
      $("bar").hidden = true;
      renderAll();
    }
  }

  async function run(opts) {
    opts = opts && opts.inQueue ? opts : {};
    // 재진입 차단은 startRun이 맡는다(busy를 맨 먼저 세운다). 대기열은 runQueue가 busy를 관리한다.
    if (!opts.inQueue && !busy) return; // startRun을 거치지 않은 직접 호출은 받지 않는다
    if (!zip) return;
    const list = pendingList();
    if (!list.length) return;
    const skipped = selectedList().length - list.length;
    if (skipped) sendBg({ type: "zlogPanel", note: "다시 받기: 이미 저장된 " + skipped + "개는 건너뛰고 " + list.length + "개만 받음" });
    let outDir = opts.outDir || null;
    if (!opts.inQueue && cfg.saveMode === "folder") {
      try {
        outDir = await ensureDir(false);
      } catch (e) {
        say("goMsg", e && e.name === "AbortError" ? "저장할 폴더를 고르지 않아서 받지 않았어요" : (e && e.message) || "저장 폴더를 열지 못했어요", "err");
        return;
      }
    }
    // mp3로 바꿀 파일이 있으면, 받기 전에 연결 프로그램이 보는 폴더가 이 저장 폴더와 같은지 확인한다 (다르면 다 받은 뒤에 변환이 실패한다)
    if (outDir && list.some(hostConv)) {
      const why = await checkHostFolder(outDir);
      if (why) {
        sendBg({ type: "zlogPanel", note: "변환 폴더 확인 실패: " + why });
        if (opts.inQueue) return { ok: 0, fail: list.length, aborted: false, written: new Map(), note: "변환 폴더가 저장 폴더와 달라요" };
        say("goMsg", why, "err");
        return;
      }
    }
    // 일반 받기는 startRun이 이미 busy를 세웠다. 대기열에서 부를 때만 여기서 세운다.
    if (opts.inQueue) busy = true;
    lastRun = null;
    runCur = cur;
    ctrl = new AbortController();
    runIdx = 1;
    runTotal = list.length;
    runWritten = new Map();
    for (const [k, v] of Array.from(status)) if (v.cls !== "ok") status.delete(k); // 성공한 줄은 남긴다
    say("goMsg", "");
    $("bar").hidden = false;
    setBar(0);
    renderAll();
    const convSet = new Set(list.filter(hostConv).map((e) => e.i)); // 받는 도중 연결 상태가 바뀌어도 이름(.mp3)과 실제 변환이 어긋나지 않게 지금 정해 둔다
    await checkKoSub(ctrl.signal);
    const paths = savePlan(list);
    const totalBytes = list.reduce((a, e) => a + e.csize, 0) || 1;
    let doneBytes = 0;
    let ok = skipped; // 이전에 이미 저장된 것도 합쳐서 센다
    let fail = 0;
    const plain = []; // 변환 없이 그냥 저장한 파일의 저장 경로 (끝나고 Defender 검사)
    const threatSeen = []; // 변환 중에 나온 위협도 여기 모은다 (끝나고 검사 결과와 합쳐 팝업·보드 판단에 쓴다)
    // wav 변환은 CPU를 오래 써서 최대 CONV_PARALLEL곡을 미리 같이 돌린다. 저장은 목록 순서대로 하나씩
    const convWait = list.filter(converting);
    const wavSet = new Set(convWait.map((e) => e.i)); // 받는 중에 설정을 바꿔도 이번 받기는 지금 정한 대로
    const convJobs = new Map(); // 항목 번호 -> { e, p: 변환 결과, pct }
    const fillConv = () => {
      while (convWait.length && convJobs.size < CONV_PARALLEL && !ctrl.signal.aborted) {
        const c = convWait.shift();
        const job = { e: c, pct: 0 };
        job.p = convertWithWorker(c, (pct) => {
          job.pct = pct;
          setSt(c.i, "mp3로 줄이는 중 " + pct + "% · 창을 닫지 마세요", "", pct);
          let part = 0;
          for (const j of convJobs.values()) part += (j.pct / 100) * j.e.csize;
          setBar(Math.min(100, ((doneBytes + part) / totalBytes) * 100));
        });
        job.p.catch(() => {}); // 차례가 오기 전에 실패해도 그 차례에서 처리한다
        convJobs.set(c.i, job);
      }
    };
    for (const e of list) {
      if (ctrl.signal.aborted) break; // 저장하는 순간 중단하면, 이미 변환이 끝난 다음 곡도 저장하지 않는다
      setSt(e.i, "받는 중…", "", 0, true);
      try {
        const onProg = (got, tot) => {
          const pct = tot ? Math.min(100, Math.round((got / tot) * 100)) : 0;
          setSt(e.i, "받는 중 " + pct + "%", "", pct);
          setBar(Math.min(100, ((doneBytes + got) / totalBytes) * 100));
        };
        if (outDir && !wavSet.has(e.i) && !convSet.has(e.i)) {
          const iter = e.kind === "url" ? TracksSource.iterate(e.url, e.usize, { signal: ctrl.signal, onProgress: onProg }) : ZipIndex.iterate(runCur.url, e, { signal: ctrl.signal, onProgress: onProg });
          const rel = await writeStreamToDir(outDir, paths.get(e.i), iter);
          runWritten.set(e.path, rel);
          plain.push(rel);
        } else {
          let blob;
          if (wavSet.has(e.i)) {
            fillConv();
            const job = convJobs.get(e.i);
            if (!job) throw new Error("중단됨");
            try {
              blob = await job.p;
            } finally {
              convJobs.delete(e.i);
              fillConv(); // 저장하는 동안에도 다음 곡을 돌린다
            }
          } else if (e.kind === "url") {
            blob = await TracksSource.fetchBlob(e.url, e.usize, { signal: ctrl.signal, onProgress: onProg });
          } else {
            const out = await ZipIndex.extract(runCur.url, e, { signal: ctrl.signal, onProgress: onProg });
            if (!out.crcOK) throw new Error("파일이 손상된 것 같아 저장하지 않았어요 (CRC 불일치)");
            blob = out.blob;
          }
          setSt(e.i, "저장 중…", "", 100, true);
          if (outDir && convSet.has(e.i)) runWritten.set(e.path, await convertViaHost(e, blob, paths.get(e.i), outDir, () => setSt(e.i, "검사하고 mp3로 바꾸는 중… 창을 닫지 마세요", "", undefined, true)));
          else if (outDir) {
            const rel = await writeToDir(outDir, paths.get(e.i), blob);
            runWritten.set(e.path, rel);
            plain.push(rel);
          } else await saveBlob(blob, paths.get(e.i));
        }
        ok++;
        setSt(e.i, "저장 완료", "ok", undefined, true);
      } catch (err) {
        if (ctrl.signal.aborted) {
          setSt(e.i, "중단됨", "err", undefined, true);
          break;
        }
        fail++;
        if (err && err.code === 4) threatSeen.push(e.path); // 변환 중 Defender가 위협을 찾음 (파일은 남겨 둠)
        setSt(e.i, (err && err.message) || "실패", "err", undefined, true);
        sendBg({ type: "zlogPanel", note: "받기 실패: " + e.path + " (" + fmtSize(e.usize) + ") → " + ((err && err.message) || err) + (err && err.status ? " [HTTP " + err.status + "]" : "") });
      }
      doneBytes += e.csize;
      runIdx++;
      renderTop();
    }
    let aborted = ctrl.signal.aborted;
    if (aborted) for (const i of convJobs.keys()) setSt(i, "중단됨", "err", undefined, true);
    if (!aborted && plain.length) {
      say("goMsg", "받은 파일을 바이러스 검사하는 중… 창을 닫지 마세요");
      scanRes = await scanSaved(plain, outDir);
      say("goMsg", "");
      aborted = ctrl.signal.aborted;
    } else scanRes = null;
    // 변환 중에 나온 위협을 검사 결과에 합친다. 따로 두면 팝업이 "N개 저장, 1개 실패"로만 뜨고
    // "위협이 발견됐어요"가 안 떠서, 위협 파일이 저장 폴더에 남은 걸 사용자가 모른다.
    if (threatSeen.length) {
      scanRes = Object.assign(
        { total: 0, clean: 0, unavailable: 0, threats: [], skip: "" },
        scanRes || {},
        { threats: (scanRes && scanRes.threats ? scanRes.threats : []).concat(threatSeen) }
      );
    }
    // 대기열이면 다음 작품까지 "받는 중"을 유지한다. 일반 받기는 startRun의 finally가 푼다.
    if (opts.inQueue) busy = true;
    $("bar").hidden = true;
    lastRun = { dir: workPath(" › "), ok, fail, where: outDir ? outDir.name : "", scan: scanRes };
    sendBg({ type: "zlogPanel", note: "받기 끝: 성공 " + ok + " / 실패 " + fail + (aborted ? " (중단)" : "") + " → " + (outDir ? outDir.name + " › " : "") + workPath(" › ") });
    if (aborted) say("goMsg", "중단했어요. " + ok + "개는 이미 저장됐어요.");
    renderAll();
    if (!aborted && !opts.inQueue) {
      announceDone(lastRun);
      if (!fail && ok > skipped && !(scanRes && scanRes.threats.length)) sendToBoard(detectCode()); // 바이러스 위협이 나오면 보드로 보내지 않는다
    }
    return { ok, fail, aborted, written: runWritten, scan: scanRes };
  }

  // ---------- 탭 ----------
  let tabTimer = null;
  function scheduleLoadTab() {
    clearTimeout(tabTimer);
    tabTimer = setTimeout(loadTab, 120);
  }
  async function loadTab() {
    if (busy) return; // 받는 도중에 다른 탭을 눌러도 진행 중인 받기를 건드리지 않는다
    let t;
    if (forcedTab && !isMini) {
      try {
        t = await chrome.tabs.get(Number(forcedTab));
      } catch (e) {}
    } else {
      if (isMini) {
        // 작은 창이 맨 앞이면 lastFocusedWindow가 작은 창 자신이라, 일반 창의 탭만 본다
        const all = (await chrome.tabs.query({ active: true, windowType: "normal" })).filter((x) => !/^chrome-extension:/i.test(x.url || ""));
        const w = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
        t = (w && all.find((x) => x.windowId === w.id)) || all[0];
      } else {
        const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        t = tabs[0];
      }
    }
    if (!t) return;
    const changed = !tab || tab.id !== t.id;
    tab = t;
    if (changed) {
      stash();
      loadToken++;
      zip = null;
      root = null;
      cur = null;
      lastTop = "";
      sel.clear();
      status.clear();
      lastRun = null;
      loading = false;
      showErr("");
      say("goMsg", "");
    }
    await loadCands();
    renderAll();
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "session" && changes.zlog) renderDiag();
    if (area === "session" && changes.zqueue && !busy && !String((changes.zqrev || {}).newValue || "").startsWith(QME + ":")) mirrorQueue(changes.zqueue.newValue);
    if (area === "session" && changes.zlatest && changes.zlatest.newValue) {
      showMode("zip"); // ZIP이 새로 잡히면 목록이 보이게
      if (!busy) showTab("work");
    }
    if (area === "session" && tab && !busy && (changes["z" + tab.id] || changes.zlatest)) loadCands();
    else if (area === "local") {
      let any = false;
      for (const k of Object.keys(DEFAULTS)) {
        if (changes[k] && changes[k].newValue !== undefined) {
          cfg[k] = changes[k].newValue;
          any = true;
        }
      }
      if (any) renderSettings();
    }
  });
  if (!forcedTab || isMini) {
    chrome.tabs.onActivated.addListener(scheduleLoadTab);
    chrome.windows.onFocusChanged.addListener(scheduleLoadTab);
  }
  chrome.tabs.onUpdated.addListener((id, info) => {
    if (tab && id === tab.id && (info.title || info.url)) {
      tab.title = info.title || tab.title;
      if (info.url) tab.url = info.url;
      if (!busy) renderFolder();
    }
  });

  // ---------- 이벤트 ----------
  function renderSettings() {
    $("autoCancel").checked = !!cfg.autoCancel;
    $("referer").checked = !!cfg.referer;
    $("mp3Only").checked = !!cfg.mp3Only;
    $("convertWav").checked = !!cfg.convertWav;
    $("kbps").value = String(cfg.kbps);
    $("saveMode").value = cfg.saveMode;
    renderSave();
    renderHost();
    $("minKbps").value = String(cfg.minKbps);
    $("enc").value = cfg.enc;
  }
  function bind() {
    $("btnSettings").addEventListener("click", () => {
      $("settings").hidden = !$("settings").hidden;
    });
    $("btnBack").addEventListener("click", () => ($("settings").hidden = true));
    $("btnMore").addEventListener("click", () => ($("menu").hidden = false));
    $("menu").addEventListener("click", (ev) => {
      // 바깥, 닫기, 바로 실행하는 항목을 누르면 닫는다 (주소 넣기·진단 기록은 열어 둔다)
      if (ev.target === $("menu") || ev.target.closest("#menuClose, #manualGo, .item")) $("menu").hidden = true;
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") $("menu").hidden = $("settings").hidden = true;
    });
    $("modeZip").addEventListener("click", () => showMode("zip"));
    $("modeAudio").addEventListener("click", () => showMode("audio"));
    $("tabWork").addEventListener("click", () => showTab("work"));
    $("tabQueue").addEventListener("click", () => showTab("queue"));
    $("failDiag").addEventListener("click", () => {
      $("menu").hidden = false;
      $("diag").open = true;
    });
    $("diagCopy").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText($("diagText").textContent);
      } catch (e) {}
    });
    $("diagClear").addEventListener("click", () => sendBg({ type: "zlogClear" }).then(renderDiag));
    if (forcedTab || isMini) $("btnMini").hidden = true; // 이미 탭/작은 창으로 열린 화면
    $("btnMini").addEventListener("click", () => {
      // 사이드바를 닫으면 옆 음성 수집 탭의 받기도 멈추므로 같이 본다
      const au = $("audioFrame").contentWindow;
      if (busy || (au && au.audioBusy && au.audioBusy())) return say("goMsg", "받는 중에는 옮길 수 없어요. 끝나거나 멈춘 뒤에 눌러 주세요", "err");
      saveQueueNow(); // 작은 창이 대기열을 이어받을 수 있게 먼저 저장
      chrome.windows.create({ url: chrome.runtime.getURL("sidepanel.html") + "?mini=1", type: "popup", width: 400, height: 680 }, (w) => {
        if (chrome.runtime.lastError || !w) return say("goMsg", "작은 창을 열지 못했어요", "err");
        sendBg({ type: "zlogPanel", note: "작은 창으로 열었어요 (사이드바는 닫아도 돼요)" });
        try {
          window.close(); // 사이드바를 닫는다 (안 닫혀도 문제는 없어요)
        } catch (e) {}
      });
    });
    $("btnTab").addEventListener("click", () => {
      chrome.tabs.create({ url: chrome.runtime.getURL("sidepanel.html") + (tab ? "?tab=" + tab.id : "") });
    });
    $("autoCancel").addEventListener("change", () => {
      cfg.autoCancel = $("autoCancel").checked;
      saveCfg();
    });
    $("mp3Only").addEventListener("change", () => {
      cfg.mp3Only = $("mp3Only").checked;
      saveCfg();
      if (zip && !busy) {
        defaultSelect();
        renderAll();
      }
    });
    const reselect = () => {
      saveCfg();
      if (zip && !busy) {
        defaultSelect();
        renderAll();
      }
    };
    $("convertWav").addEventListener("change", () => {
      cfg.convertWav = $("convertWav").checked;
      reselect();
    });
    $("kbps").addEventListener("change", () => {
      cfg.kbps = Number($("kbps").value) || 320;
      saveCfg();
      if (zip && !busy) renderAll();
    });
    $("minKbps").addEventListener("change", () => {
      cfg.minKbps = Number($("minKbps").value) || 256;
      reselect();
    });
    $("qDef").addEventListener("click", () => {
      if (busy) return;
      const keep = cfg.mp3Only;
      cfg.mp3Only = true;
      defaultSelect();
      cfg.mp3Only = keep;
      renderAll();
    });
    $("saveMode").addEventListener("change", () => {
      cfg.saveMode = $("saveMode").value;
      saveCfg();
      renderSave();
      renderHost();
      if (zip && !busy) renderAll(); // 저장 방식에 따라 mp3 변환 가능 여부가 달라진다
    });
    $("hostConv").addEventListener("change", () => {
      cfg.hostConv = $("hostConv").checked;
      saveCfg();
      if (zip && !busy) renderAll();
    });
    $("hostScan").addEventListener("change", () => {
      cfg.hostScan = $("hostScan").checked;
      saveCfg();
    });
    $("splitGroup").addEventListener("change", () => {
      cfg.splitGroup = $("splitGroup").checked;
      saveCfg();
      if (zip && !busy) renderAll(); // 저장 경로가 바뀐다
    });
    $("hostBoard").addEventListener("change", () => {
      cfg.hostBoard = $("hostBoard").checked;
      saveCfg();
    });
    $("lnkHostCheck").addEventListener("click", async () => {
      if (busy) return;
      await refreshHost();
      await checkPair();
    });
    $("lnkHostPick").addEventListener("click", () => {
      if (!busy) pickHostDir();
    });
    NativeHost.onChange(() => {
      if (NativeHost.info === null && host.state === "ok") {
        host = { state: "missing", root: "" };
        renderHost();
        if (zip && !busy) renderAll();
      }
    });
    // 저장 폴더 고르기 (화면 아래 "저장 위치"의 버튼과 설정의 "기본 저장 폴더" 버튼이 같은 일을 한다)
    const pickSaveDir = () => {
      if (busy) return;
      ensureDir(true)
        .then(afterSavePick)
        .catch((e) => {
          if (!(e && e.name === "AbortError")) say("goMsg", (e && e.message) || "폴더를 열지 못했어요", "err");
        });
    };
    $("lnkPick").addEventListener("click", pickSaveDir);
    $("lnkSetPick").addEventListener("click", pickSaveDir);
    $("referer").addEventListener("change", () => {
      cfg.referer = $("referer").checked;
      saveCfg();
    });
    $("enc").addEventListener("change", () => {
      cfg.enc = $("enc").value;
      saveCfg();
      if (zip && !zip.tracks) {
        ZipIndex.applyNames(zip.entries, cfg.enc);
        zip.files = zip.entries.filter((e) => !e.isDir);
        buildTree();
        renderAll();
      }
    });
    $("folder").addEventListener("input", () => {
      savedFolder = $("folder").value;
      if (cur) folderMemo.set(cur.url, savedFolder);
      $("saveName").textContent = savedFolder || "작품 폴더";
    });
    $("cands").addEventListener("change", () => {
      const c = cands[Number($("cands").value)];
      if (c && !busy) openZip(c);
    });
    $("manualGo").addEventListener("click", () => {
      showTab("work");
      const u = $("manualUrl").value.trim();
      if (!/^https?:\/\//i.test(u)) {
        showErr("주소가 http:// 또는 https:// 로 시작해야 해요.", "");
        renderTop();
        return;
      }
      openZip({ manual: true, url: u, name: shortUrl(u), size: 0, kind: TracksSource.isTracksUrl(u) ? "tracks" : undefined });
    });
    $("qMp3").addEventListener("click", () => {
      if (busy) return;
      sel.clear();
      files().forEach((e) => {
        if (e.supported && audioOf(e) === "mp3") sel.add(e.i);
      });
      rememberExts();
      renderAll();
    });
    $("qAll").addEventListener("click", () => {
      if (busy) return;
      files().forEach((e) => e.supported && sel.add(e.i));
      rememberExts();
      renderAll();
    });
    $("qNone").addEventListener("click", () => {
      if (busy) return;
      sel.clear();
      rememberExts();
      renderAll();
    });
    $("mClose").addEventListener("click", closeModal);
    $("modal").addEventListener("click", (ev) => {
      if (ev.target === $("modal")) closeModal();
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && !$("modal").hidden) closeModal();
    });
    $("go").addEventListener("click", () => startRun());
    $("qAdd").addEventListener("click", addToQueue);
    $("qStart").addEventListener("click", runQueue);
    $("cancelRun").addEventListener("click", onStopClick);
    $("qClear").addEventListener("click", async () => {
      if (busy) return;
      const c = await ask("대기열을 비울까요?", "이미 저장된 파일은 그대로 두고, 대기열 목록만 지워요.", [{ label: "비우기", danger: true }, { label: "돌아가기", primary: true }]);
      if (c !== 0 || busy) return;
      queue = [];
      restoredNote = false;
      sendBg({ type: "zlogPanel", note: "대기열 비움" });
      renderAll();
    });
    $("qModal").addEventListener("click", (ev) => {
      if (ev.target === $("qModal") && askResolve) {
        $("qModal").hidden = true;
        const r = askResolve;
        askResolve = null;
        r(-1);
      }
    });
    // 받는 중에 창을 닫으려 하면 브라우저 기본 경고를 띄운다 (사이드 패널은 안 뜰 수 있다). 닫히면 대기열은 이미 저장돼 있다
    window.addEventListener("beforeunload", (ev) => {
      if (busy) {
        saveQueueNow();
        ev.preventDefault();
        ev.returnValue = "";
      }
    });
    window.addEventListener("pagehide", () => {
      saveQueueNow();
      setAwake(false);
    });
    $("lnkFolder").addEventListener("click", () => {
      if (lastDlId !== null) chrome.downloads.show(lastDlId);
      else chrome.downloads.showDefaultFolder();
    });
    $("lnkLinks").addEventListener("click", loadLinks);
    $("lnkReload").addEventListener("click", () => cur && !busy && (showTab("work"), openZip(cur)));
    $("lnkWhole").addEventListener("click", () => {
      if (!cur || cur.kind === "tracks" || cur.kind === "links") {
        say("goMsg", cur ? "이 사이트는 ZIP이 아니라서 통째로 받을 수 없어요" : "감지된 ZIP이 없어요", "err");
        return;
      }
      chrome.downloads.download({ url: cur.url, conflictAction: "uniquify", saveAs: false }, () => {
        say("goMsg", chrome.runtime.lastError ? "받기를 시작하지 못했어요" : "통째로 받기를 시작했어요", chrome.runtime.lastError ? "err" : "ok");
      });
    });
    $("lnkClear").addEventListener("click", clearDetected);
  }

  async function init() {
    cfg = Object.assign({}, DEFAULTS, await chrome.storage.local.get(DEFAULTS));
    // 3칸 나눔을 기본 켬으로 바꾼 버전(1.14.9): 예전에 꺼 둔 저장값도 한 번만 켠다
    if (!(await chrome.storage.local.get("splitV2")).splitV2) {
      cfg.splitGroup = true;
      await chrome.storage.local.set({ splitGroup: true, splitV2: 1 });
    }
    saveDir = await idbGet("dir");
    await restoreQueue();
    bind();
    if (queue.length) showTab("queue"); // 남아 있는 대기열이 바로 보이게
    const view = new URLSearchParams(location.search).get("view");
    if (view === "audio" || (!view && !isMini && !queue.length && localStorage.getItem("mode") === "audio")) showMode("audio");
    renderSettings();
    renderDiag();
    await refreshHost(); // 첫 목록의 기본 선택(영상만 있을 때 자동 선택)이 연결 상태를 알아야 해서 기다린다. 없으면 바로 실패하고, 있어도 5초 안에 끝난다
    await loadTab();
  }
  init();
})();
