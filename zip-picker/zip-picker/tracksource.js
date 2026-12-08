// 폴더식 사이트(asmr.one 등)의 파일 목록(JSON)을 ZIP 목록과 같은 모양으로 바꾸고,
// 파일을 하나씩 받아 오는 도구. (패널, 워커, 테스트가 같이 쓴다)
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.TracksSource = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  function terr(code, msg, extra) {
    var e = new Error(msg);
    e.code = code;
    e.src = "tracks";
    if (extra) for (var k in extra) e[k] = extra[k];
    return e;
  }

  // 목록 주소 모양인지: https://api.../api/tracks/01595385?v=2
  function isTracksUrl(u) {
    try {
      return /\/api\/tracks\/[^/?#]+$/i.test(new URL(u).pathname);
    } catch (e) {
      return false;
    }
  }

  // 작품 번호(RJ01595385 -> 01595385)로 목록 주소를 만든다
  function urlFromWorkPage(pageUrl) {
    try {
      var u = new URL(pageUrl);
      if (!/(^|\.)asmr\.one$/i.test(u.hostname)) return "";
      var m = u.pathname.match(/\/work\/(?:[RBV][JE])?(\d{6,8})\b/i);
      return m ? "https://api.asmr-200.com/api/tracks/" + m[1] + "?v=2" : "";
    } catch (e) {
      return "";
    }
  }

  function fixName(s) {
    return String(s || "").replace(/[\\/]+/g, "_");
  }

  // 목록 JSON -> {entries(files), code, title}
  function parse(json) {
    if (!Array.isArray(json)) throw terr("badjson", "파일 목록 형식이 달라요 (배열이 아님)");
    var out = [];
    var code = "";
    var title = "";
    function walk(nodes, prefix) {
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i] || {};
        if (n.type === "folder" || Array.isArray(n.children)) {
          walk(n.children || [], prefix + fixName(n.title || "folder") + "/");
          continue;
        }
        if (!code && n.work && n.work.source_id) code = String(n.work.source_id);
        if (!title && n.workTitle) title = String(n.workTitle);
        var url = n.mediaDownloadUrl || n.mediaStreamUrl || "";
        var name = fixName(n.title || "file");
        var e = {
          i: out.length,
          path: prefix + name,
          name: name,
          ext: "",
          isDir: false,
          usize: Number(n.size) || 0,
          csize: Number(n.size) || 0,
          supported: !!url,
          reason: url ? "" : "다운로드 주소가 없어요",
          url: url,
          duration: Number(n.duration) || 0,
          kind: "url",
        };
        e.ext = extOf(name);
        out.push(e);
      }
    }
    walk(json, "");
    return { entries: out, code: code, title: title };
  }

  // 확장자: "a.mp3" -> "mp3", 자막 "a.mp3.vtt" -> "mp3.vtt"
  function extOf(name) {
    var dot = name.lastIndexOf(".");
    var ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
    var sub = name.match(/\.(mp3|wav|flac|m4a|aac|ogg|opus|wma|m4b|mp4|m4v|avi|mkv|webm|mov|wmv|flv|mpg|mpeg|3gp)\.(vtt|srt|lrc|ass|ssa|txt)$/i);
    return sub ? (sub[1] + "." + sub[2]).toLowerCase() : ext;
  }

  // 페이지의 링크들(파일마다 따로 걸린 사이트) -> parse()와 같은 모양.
  // 받을 만한 파일 링크만 남긴다. 페이지(html/svg) 링크는 이동용이라 뺀다. links: [{href, text}]
  var LINK_EXT = /^(mp3|wav|flac|m4a|aac|ogg|opus|wma|m4b|mp4|m4v|avi|mkv|webm|mov|wmv|flv|mpg|mpeg|3gp|srt|vtt|lrc|txt|pdf|jpe?g|png|webp|gif|exe|bat|cmd|com|scr|msi|lnk|ps1|py|vbs|js|jar)$/;
  function fromLinks(links, pageUrl) {
    var out = [];
    var seen = {};
    var codes = [];
    var hosted = 0;
    for (var i = 0; i < (links || []).length; i++) {
      var href = String((links[i] && links[i].href) || "").split("#")[0];
      var u;
      try {
        u = new URL(href);
      } catch (x) {
        continue;
      }
      if (!/^https?:$/.test(u.protocol) || seen[href]) continue;
      var seg = u.pathname.split("/").pop() || "";
      var name;
      try {
        name = decodeURIComponent(seg);
      } catch (x) {
        name = seg;
      }
      name = fixName(name);
      var ext = extOf(name);
      if (!LINK_EXT.test(ext.split(".").pop())) {
        // BuzzHeavier는 파일이 아니라 안내 페이지로 가는 링크라서 받지 못한다. 개수만 센다
        if (/(^|\.)buzzheavier\.com$/i.test(u.hostname)) {
          seen[href] = 1;
          hosted++;
        }
        continue;
      }
      seen[href] = 1;
      var ms = (name + " " + ((links[i] && links[i].text) || "")).match(/[RBV][JE]\d{6,8}/gi) || [];
      for (var j = 0; j < ms.length; j++) codes.push(ms[j].toUpperCase());
      out.push({ i: out.length, path: name, name: name, ext: ext, isDir: false, usize: 0, csize: 0, supported: true, reason: "", url: href, duration: 0, kind: "url" });
    }
    var pm = String(pageUrl || "").match(/[RBV][JE]\d{6,8}/gi) || [];
    for (var k = 0; k < pm.length; k++) codes.push(pm[k].toUpperCase());
    var code = codes.find(function (c) { return !/000$/.test(c); }) || codes[0] || "";
    return { entries: out, code: code, title: "", hosted: hosted };
  }

  async function fetchTracks(url, opts) {
    opts = opts || {};
    var headers = { Accept: "application/json" };
    if (opts.auth) headers.Authorization = opts.auth;
    var res;
    try {
      res = await fetch(url, { headers: headers, signal: opts.signal });
    } catch (e) {
      if (e && e.name === "AbortError") throw e;
      throw terr("network", "파일 목록 서버에 연결하지 못했어요");
    }
    if (!res.ok) throw terr("http", "파일 목록을 받지 못했어요 (HTTP " + res.status + ")", { status: res.status });
    var json;
    try {
      json = await res.json();
    } catch (e) {
      throw terr("badjson", "파일 목록을 해석하지 못했어요");
    }
    return parse(json);
  }

  // 파일 앞부분 n바이트. Range를 지원하지 않아도 앞부분만 읽고 끊는다
  async function head(url, n, opts) {
    opts = opts || {};
    var res = await fetch(url, { headers: { Range: "bytes=0-" + (n - 1) }, signal: opts.signal });
    if (!res.ok) throw terr("http", "HTTP " + res.status, { status: res.status });
    var reader = res.body.getReader();
    var parts = [];
    var got = 0;
    try {
      while (got < n) {
        var r = await reader.read();
        if (r.done) break;
        parts.push(r.value);
        got += r.value.length;
      }
    } finally {
      try {
        await reader.cancel();
      } catch (e) {}
    }
    var all = new Uint8Array(Math.min(got, n));
    var p = 0;
    for (var i = 0; i < parts.length && p < all.length; i++) {
      var piece = parts[i].subarray(0, all.length - p);
      all.set(piece, p);
      p += piece.length;
    }
    return all;
  }

  // 파일 내용을 조각으로 흘려 준다. 받은 크기가 목록의 크기와 다르면 오류 (중간에 끊긴 파일 방지)
  async function* iterate(url, size, opts) {
    opts = opts || {};
    var res = await fetch(url, { signal: opts.signal });
    if (!res.ok) throw terr("http", "받지 못했어요 (HTTP " + res.status + ")", { status: res.status });
    var reader = res.body.getReader();
    var got = 0;
    try {
      for (;;) {
        var r = await reader.read();
        if (r.done) break;
        got += r.value.length;
        if (opts.onProgress) opts.onProgress(got, size);
        yield r.value;
      }
    } finally {
      try {
        await reader.cancel();
      } catch (e) {}
    }
    if (size && got !== size) throw terr("size", "받은 크기(" + got + ")가 목록의 크기(" + size + ")와 달라요. 중간에 끊긴 것 같아요");
  }

  async function fetchBlob(url, size, opts) {
    opts = opts || {};
    var parts = [];
    for await (var c of iterate(url, size, opts)) parts.push(c);
    return new Blob(parts);
  }

  // 브라우저 폴더 저장(File System Access)이 받아 주는 이름으로 다듬는다.
  // strict=true면 글자·숫자(한자·가나·한글 포함)와 몇 가지 기호만 남긴다
  function fsSafe(name, strict) {
    var t = String(name == null ? "" : name)
      .replace(/[<>:"\/\\|?*\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\ufeff\ud800-\udfff]/g, "_");
    if (strict) t = t.replace(/[^\p{L}\p{N}\p{M} ._()\[\]#&+,!@~'=\-]/gu, "_");
    t = t.trim().replace(/[. ]+$/, "");
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(t)) t = "_" + t;
    return t || "_";
  }

  // 폴더/파일 이름 후보: 원래 모양에 가깝게 -> 점점 단순하게 (어떤 글자가 거부돼도 마지막엔 저장되게)
  function fsCandidates(name) {
    var t = String(name == null ? "" : name);
    var dot = t.lastIndexOf(".");
    var ext = dot > 0 && /^\.[A-Za-z0-9]{1,6}$/.test(t.slice(dot)) ? t.slice(dot) : "";
    var base = ext ? t.slice(0, dot) : t;
    var plain = base.replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").trim();
    var first = (plain.split(" ")[0] || "").trim();
    var list = [fsSafe(t, false), fsSafe(t, true), fsSafe(plain + ext, true), fsSafe(first + ext, true), "_" + ext];
    return Array.from(new Set(list));
  }

  return { fsCandidates: fsCandidates, fsSafe: fsSafe, isTracksUrl: isTracksUrl, urlFromWorkPage: urlFromWorkPage, parse: parse, fromLinks: fromLinks, fetchTracks: fetchTracks, head: head, iterate: iterate, fetchBlob: fetchBlob };
});
