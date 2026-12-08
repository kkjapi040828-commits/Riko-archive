// 저장 폴더 (ZIP 화면과 음성 수집 화면 공용): 고른 폴더 기억, 폴더에 바로 쓰기, 연결 프로그램과 같은 폴더인지 확인, 작품 폴더 이름
// 필요: tracksource.js (이름 후보), nativehost.js (probe)
(function (root) {
  "use strict";

  let note = () => {}; // 진단 기록에 남길 글 (화면마다 정한다)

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
  // 작품 폴더 이름의 물결표(~, ～, 〜)는 크롬이 거부할 때가 있어서 -로 바꾼다
  function workName(raw) {
    return sanitizeSeg(String(raw || "").replace(/[~～〜]/g, "-"));
  }

  // ---------- 고른 저장 폴더 기억 ----------
  function idb() {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open("zip-picker", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  async function remembered() {
    try {
      const db = await idb();
      return await new Promise((res) => {
        const q = db.transaction("kv").objectStore("kv").get("dir");
        q.onsuccess = () => res(q.result || null);
        q.onerror = () => res(null);
      });
    } catch (e) {
      return null;
    }
  }
  async function remember(v) {
    try {
      const db = await idb();
      await new Promise((res) => {
        const t = db.transaction("kv", "readwrite");
        t.objectStore("kv").put(v, "dir");
        t.oncomplete = res;
        t.onerror = () => {
          note("저장 폴더 기억 실패: " + ((t.error && t.error.message) || "알 수 없는 오류"));
          res();
        };
      });
    } catch (e) {
      note("저장 폴더 기억 실패: " + ((e && e.message) || e));
    }
    // 다른 화면(ZIP ↔ 음성 수집)이 새 폴더를 다시 읽게 알린다
    try {
      await chrome.storage.local.set({ dirStamp: Date.now() });
    } catch (e) {}
  }
  // 사용자 클릭 직후에 불러야 한다 (폴더 고르는 창, 권한 요청은 클릭이 있어야 뜸)
  async function ensure(cur, forcePick) {
    if (root.__testDir) return root.__testDir;
    let h = cur;
    if (h && !forcePick) {
      let p = await h.queryPermission({ mode: "readwrite" });
      if (p !== "granted") p = await h.requestPermission({ mode: "readwrite" });
      if (p !== "granted") h = null;
    }
    if (!h || forcePick) {
      if (!root.showDirectoryPicker) throw new Error("이 브라우저는 폴더 고르기를 지원하지 않아요. ZIP 받기 설정에서 '브라우저 다운로드로 저장'을 쓰세요.");
      h = await root.showDirectoryPicker({ id: "zip-picker", mode: "readwrite" });
      await remember(h);
    }
    return h;
  }

  // 시험 파일을 만들어 연결 프로그램에 보이는지 본다. true = 같은 폴더. 시험 파일은 곧바로 지운다. 못 만들면 오류를 던진다
  // (크롬은 고른 폴더의 경로를 알려주지 않아서 이렇게 확인한다)
  async function probe(outDir) {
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

  // ---------- 폴더에 바로 쓰기 ----------
  // 폴더/파일 이름을 만든다. 브라우저가 이름을 거부하면(Name is not allowed) 더 단순한 이름으로 다시 시도한다
  async function nameOp(top, seg, op) {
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
              perm = await top.queryPermission({ mode: "readwrite" });
            } catch (x) {}
            note("폴더 쓰기 거부(NotAllowedError): " + seg + " · 저장 폴더 권한 " + perm + " · " + (e.message || ""));
            throw new Error("저장 폴더에 쓸 수 없어요 (권한: " + perm + "). 저장 폴더를 다시 골라 주세요");
          }
          if (!(e && (e.name === "TypeError" || /not allowed|invalid/i.test(e.message || "")))) throw e;
          break;
        }
      }
    }
    throw new Error('이름을 만들 수 없어요: "' + seg + '" (' + ((last && last.message) || "") + ")");
  }
  async function openUniqueWritable(top, rel) {
    const segs = rel.split("/");
    let name = segs.pop();
    let d = top;
    const usedSegs = [];
    for (const sgm of segs) {
      let used = sgm;
      d = await nameOp(top, sgm, (n) => {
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
    const fh = await nameOp(top, name, (n) => {
      name = n;
      return d.getFileHandle(n, { create: true });
    });
    const w = await fh.createWritable();
    return { d, name, w, rel: usedSegs.concat([name]).join("/") };
  }
  async function writeToDir(top, rel, blob) {
    const out = await openUniqueWritable(top, rel);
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
  async function writeStreamToDir(top, rel, iter) {
    const out = await openUniqueWritable(top, rel);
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

  root.SaveDir = {
    sanitizeSeg,
    workName,
    remembered,
    ensure,
    probe,
    writeToDir,
    writeStreamToDir,
    lookupTitle,
    onNote: (fn) => (note = fn),
  };
})(typeof self !== "undefined" ? self : this);
