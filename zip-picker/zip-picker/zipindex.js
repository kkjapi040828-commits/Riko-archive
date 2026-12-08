// ZIP 안을 "부분 받기(Range)"로 읽는 모듈.
// - 파일 끝의 중앙 디렉터리만 읽어서 목록(경로/크기)을 만든다. (zip64 지원)
// - 고른 파일은 그 구간만 받아서 풀고(저장/deflate), CRC로 검증한다.
// 서버가 Range 요청(206)을 지원해야 동작한다.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ZipIndex = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var SIG_EOCD = 0x06054b50;
  var SIG_LOC64 = 0x07064b50;
  var SIG_EOCD64 = 0x06064b50;
  var SIG_CEN = 0x02014b50;
  var SIG_LOC = 0x04034b50;

  function zerr(code, msg, status) {
    var e = new Error(msg || code);
    e.code = code;
    if (status) e.status = status;
    return e;
  }
  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }
  function parseCR(v) {
    var m = v && v.match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
    if (!m) return null;
    return { start: Number(m[1]), end: Number(m[2]), total: m[3] === "*" ? 0 : Number(m[3]) };
  }

  // ---------- 네트워크 ----------
  async function fetchRange(url, spec, opts) {
    opts = opts || {};
    var f = opts.fetch || fetch;
    var lastErr;
    for (var i = 0; i < 3; i++) {
      try {
        var res = await f(url, {
          headers: { Range: "bytes=" + spec },
          credentials: "include",
          cache: "no-store",
          signal: opts.signal,
        });
        if (res.status === 206) return res;
        try { if (res.body) res.body.cancel(); } catch (e) {}
        if (res.status === 200) throw zerr("norange", "서버가 부분 받기를 지원하지 않아요");
        if (res.status === 416) throw zerr("range416", "범위 오류 (416)", 416);
        if (res.status >= 500 || res.status === 429) throw zerr("retry", "서버 오류 " + res.status, res.status);
        throw zerr("http", "HTTP " + res.status, res.status);
      } catch (e) {
        var retryable = e.code === "retry" || (e instanceof TypeError && e.name !== "AbortError");
        if (!retryable) throw e;
        lastErr = e;
        if (i < 2) await sleep(500 * (i + 1));
      }
    }
    throw lastErr;
  }

  async function getBytes(url, start, end, opts) {
    var res = await fetchRange(url, start + "-" + end, opts);
    var cr = parseCR(res.headers.get("content-range"));
    if (cr && cr.start !== start) throw zerr("badrange", "서버가 요청과 다른 구간을 줬어요");
    return new Uint8Array(await res.arrayBuffer());
  }

  async function probe(url, opts) {
    var res = await fetchRange(url, "0-0", opts);
    var cr = parseCR(res.headers.get("content-range"));
    try { await res.arrayBuffer(); } catch (e) {}
    if (!cr || !cr.total) throw zerr("nototal", "서버가 전체 크기를 알려주지 않아요");
    return { total: cr.total };
  }

  // ---------- 파일명 ----------
  function decodeWith(label, bytes, fatal) {
    try {
      return new TextDecoder(label, { fatal: !!fatal }).decode(bytes);
    } catch (e) {
      return null;
    }
  }
  // 한국어(CP949) 바이트는 Shift_JIS로도 "오류 없이" 해석되는 경우가 많다. 그때 나오는 글자는
  // 거의 항상 반각 가타카나(ﾀﾛﾇｰ…)다. 반대로 일본어 파일 이름에 반각 가타카나가 쓰이는 일은 드물어서,
  // 둘 다 통과하면 반각 가타카나가 적은 쪽을 고른다. (2026-11-12: 이 비교가 없어서 한글 이름이 깨졌다)
  var HANKAKU_KANA = /[\uFF61-\uFF9F]/g;
  function kanaCount(s) {
    var m = String(s || "").match(HANKAKU_KANA);
    return m ? m.length : 0;
  }
  // UTF-8 → (Shift_JIS, EUC-KR 중 더 그럴듯한 쪽). 확실한 것만 고르고, 애매하면 Shift_JIS를 쓴다.
  function decodeAuto(raw) {
    var utf = decodeWith("utf-8", raw, true);
    if (utf !== null) return utf;
    var sjis = decodeWith("shift_jis", raw, true);
    var euckr = decodeWith("euc-kr", raw, true);
    if (sjis === null) return euckr; // 한국어 바이트만 통과
    if (euckr === null) return sjis; // 일본어 바이트만 통과
    return kanaCount(euckr) < kanaCount(sjis) ? euckr : sjis;
  }
  // mode: auto | utf-8 | shift_jis | euc-kr
  function decodeName(e, mode) {
    if (e.uni) return e.uni;
    var raw = e.raw;
    var s = null;
    if (e.flags & 0x800) s = decodeWith("utf-8", raw, false);
    else if (mode === "utf-8" || mode === "shift_jis" || mode === "euc-kr") s = decodeWith(mode, raw, false);
    else s = decodeAuto(raw);
    if (s === null) s = decodeWith("windows-1252", raw, false) || "";
    return s;
  }
  function normPath(p) {
    var parts = String(p).replace(/\\/g, "/").split("/");
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var s = parts[i];
      if (s === "" || s === ".") continue;
      if (s === "..") s = "_";
      out.push(s);
    }
    return out.join("/");
  }
  function applyNames(entries, mode) {
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      var raw = decodeName(e, mode);
      e.isDir = /[\\/]$/.test(raw);
      e.path = normPath(raw);
      var slash = e.path.lastIndexOf("/");
      e.name = slash >= 0 ? e.path.slice(slash + 1) : e.path;
      var dot = e.name.lastIndexOf(".");
      e.ext = dot > 0 ? e.name.slice(dot + 1).toLowerCase() : "";
      // 01.mp3.vtt 처럼 음성 이름 뒤에 붙은 자막은 "mp3.vtt" 형식으로 묶는다
      var sub = e.name.match(/\.(mp3|wav|flac|m4a|aac|ogg|opus|wma|m4b|mp4|m4v|avi|mkv|webm|mov|wmv|flv|mpg|mpeg|3gp)\.(vtt|srt|lrc|ass|ssa|txt)$/i);
      if (sub) e.ext = (sub[1] + "." + sub[2]).toLowerCase();
    }
    return entries;
  }

  // ---------- 중앙 디렉터리 ----------
  function parseCentral(cd, prefix) {
    var dv = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
    var out = [];
    var p = 0;
    while (p + 46 <= cd.length && dv.getUint32(p, true) === SIG_CEN) {
      var flags = dv.getUint16(p + 8, true);
      var method = dv.getUint16(p + 10, true);
      var crc = dv.getUint32(p + 16, true);
      var csize = dv.getUint32(p + 20, true);
      var usize = dv.getUint32(p + 24, true);
      var nl = dv.getUint16(p + 28, true);
      var el = dv.getUint16(p + 30, true);
      var cl = dv.getUint16(p + 32, true);
      var off = dv.getUint32(p + 42, true);
      var nameStart = p + 46;
      var raw = cd.subarray(nameStart, nameStart + nl);
      var q = nameStart + nl;
      var end = q + el;
      var uni = null;
      while (q + 4 <= end) {
        var id = dv.getUint16(q, true);
        var sz = dv.getUint16(q + 2, true);
        var r = q + 4;
        if (id === 0x0001) {
          if (usize === 0xffffffff && r + 8 <= end) { usize = Number(dv.getBigUint64(r, true)); r += 8; }
          if (csize === 0xffffffff && r + 8 <= end) { csize = Number(dv.getBigUint64(r, true)); r += 8; }
          if (off === 0xffffffff && r + 8 <= end) { off = Number(dv.getBigUint64(r, true)); r += 8; }
        } else if (id === 0x7075 && sz > 5 && dv.getUint8(r) === 1) {
          uni = decodeWith("utf-8", cd.subarray(r + 5, q + 4 + sz), false);
        }
        q += 4 + sz;
      }
      var enc = !!(flags & 0x1) || !!(flags & 0x40);
      var supported = !enc && (method === 0 || method === 8);
      out.push({
        i: out.length,
        raw: raw,
        uni: uni,
        flags: flags,
        method: method,
        crc: crc,
        csize: csize,
        usize: usize,
        off: off + prefix,
        enc: enc,
        supported: supported,
        reason: enc ? "암호가 걸린 파일" : supported ? "" : "지원하지 않는 압축 방식(" + method + ")",
      });
      p = nameStart + nl + el + cl;
    }
    return out;
  }

  var LIST_TIMEOUT = 20000;
  async function list(url, opts) {
    opts = opts || {};
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, LIST_TIMEOUT);
    try {
      return await listInner(url, Object.assign({}, opts, { signal: ctl.signal }));
    } catch (e) {
      if (ctl.signal.aborted) throw zerr("timeout", "목록을 읽는 데 시간이 너무 오래 걸려요 (20초). 다시 시도해 보세요");
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  async function listInner(url, opts) {
    var total = (await probe(url, opts)).total;
    var tailLen = Math.min(total, 70000);
    var tailStart = total - tailLen;
    var tail = await getBytes(url, tailStart, total - 1, opts);
    var dv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
    var pos = -1;
    for (var i = tail.length - 22; i >= 0; i--) {
      if (dv.getUint32(i, true) === SIG_EOCD && i + 22 + dv.getUint16(i + 20, true) <= tail.length) {
        pos = i;
        break;
      }
    }
    if (pos < 0) throw zerr("noeocd", "ZIP 파일이 아니거나 손상됐어요");

    var count = dv.getUint16(pos + 10, true);
    var cdSize = dv.getUint32(pos + 12, true);
    var cdOff = dv.getUint32(pos + 16, true);
    var eocdAbs = tailStart + pos;
    var prefix = 0;

    var hasLoc = pos >= 20 && dv.getUint32(pos - 20, true) === SIG_LOC64;
    var need64 = count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff;
    var done = false;
    if (need64 || hasLoc) {
      // zip64 기록이 있으면(2GB 넘는 ZIP) 그 값을 우선 쓴다. 일반 EOCD 앞에 zip64 기록 76바이트가 끼어 있어서
      // 아래의 '앞에 붙은 데이터(prefix)' 계산을 그대로 쓰면 어긋난다.
      try {
        if (!hasLoc) throw zerr("zip64", "zip64 정보를 찾지 못했어요");
        var z64 = Number(dv.getBigUint64(pos - 20 + 8, true));
        var rec;
        if (z64 >= tailStart) rec = tail.subarray(z64 - tailStart, z64 - tailStart + 56);
        else rec = await getBytes(url, z64, z64 + 55, opts);
        var rd = new DataView(rec.buffer, rec.byteOffset, rec.byteLength);
        if (rec.length < 56 || rd.getUint32(0, true) !== SIG_EOCD64) throw zerr("zip64", "zip64 정보가 올바르지 않아요");
        count = Number(rd.getBigUint64(32, true));
        cdSize = Number(rd.getBigUint64(40, true));
        cdOff = Number(rd.getBigUint64(48, true));
        done = true;
      } catch (e) {
        if (need64) throw e; // 일반 값으로 대신할 수 없으면 그대로 오류
      }
    }
    if (!done) prefix = Math.max(0, eocdAbs - cdSize - cdOff - (hasLoc ? 76 : 0));
    cdOff += prefix;

    var cd;
    if (cdOff >= tailStart) cd = tail.subarray(cdOff - tailStart, cdOff - tailStart + cdSize);
    else cd = await getBytes(url, cdOff, cdOff + cdSize - 1, opts);

    var entries = parseCentral(cd, prefix);
    if (entries.length < count) throw zerr("badcd", entries.length ? "파일 목록이 일부만 왔어요 (" + entries.length + "/" + count + "개)" : "파일 목록을 읽지 못했어요");
    applyNames(entries, opts.encoding || "auto");
    return { total: total, entries: entries };
  }

  // ---------- 추출 ----------
  var CRC_TABLE = (function () {
    var t = new Int32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    return t;
  })();
  function crcUpdate(crc, buf) {
    var c = crc;
    for (var i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return c;
  }

  // 로컬 헤더를 읽어서 실제 데이터가 시작되는 위치를 구한다
  async function dataStart(url, e, opts) {
    var want = 30 + e.raw.length + 300;
    var head = await getBytes(url, e.off, e.off + want - 1, opts);
    var hd = new DataView(head.buffer, head.byteOffset, head.byteLength);
    if (head.length < 30 || hd.getUint32(0, true) !== SIG_LOC) throw zerr("badlocal", "파일 위치 정보가 올바르지 않아요");
    return e.off + 30 + hd.getUint16(26, true) + hd.getUint16(28, true);
  }

  // 항목의 앞부분 n바이트(풀린 상태)만 읽는다. 비트레이트/WAV 헤더 확인용
  async function head(url, e, n, opts) {
    if (!e.supported || e.usize === 0) return new Uint8Array(0);
    var ds = await dataStart(url, e, opts);
    if (e.method === 0) return getBytes(url, ds, ds + Math.min(n, e.csize) - 1, opts);
    var res = await fetchRange(url, ds + "-" + (ds + Math.min(e.csize, n + 8192) - 1), opts);
    var reader = res.body.pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    var parts = [];
    var got = 0;
    try {
      while (got < n) {
        var r = await reader.read();
        if (r.done) break;
        parts.push(r.value);
        got += r.value.length;
      }
    } catch (err) {
      /* 일부만 받았으니 끝에서 오류가 나는 건 정상 */
    }
    try { reader.cancel(); } catch (err) {}
    var out = new Uint8Array(Math.min(got, n));
    var o = 0;
    for (var i = 0; i < parts.length && o < out.length; i++) {
      var take = Math.min(parts[i].length, out.length - o);
      out.set(parts[i].subarray(0, take), o);
      o += take;
    }
    return out;
  }

  // 풀린 데이터를 조각(Uint8Array)으로 내보내는 async 제너레이터. 끝에서 크기와 CRC를 검사한다.
  async function* iterate(url, e, opts) {
    opts = opts || {};
    if (!e.supported) throw zerr("unsupported", e.reason || "지원하지 않는 항목");
    if (e.csize === 0 && e.usize === 0) return;
    var ds = await dataStart(url, e, opts);
    var res = await fetchRange(url, ds + "-" + (ds + e.csize - 1), opts);
    var stream = res.body;
    if (e.method === 8) stream = stream.pipeThrough(new DecompressionStream("deflate-raw"));
    var reader = stream.getReader();
    var crc = -1;
    var size = 0;
    try {
      for (;;) {
        var r = await reader.read();
        if (r.done) break;
        crc = crcUpdate(crc, r.value);
        size += r.value.length;
        if (opts.onProgress) opts.onProgress(size, e.usize);
        yield r.value;
      }
    } finally {
      try { await reader.cancel(); } catch (err) {}
    }
    if (size !== e.usize) throw zerr("size", "풀린 크기가 맞지 않아요 (중간에 끊겼을 수 있어요)");
    if (((crc ^ -1) >>> 0) !== e.crc) throw zerr("crc", "파일이 손상된 것 같아요 (CRC 불일치)");
  }

  // ---------- MP3 비트레이트 ----------
  var BR_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  var BR_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  var SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
  function frameHeader(u8, p) {
    if (p + 4 > u8.length || u8[p] !== 0xff || (u8[p + 1] & 0xe0) !== 0xe0) return null;
    var ver = (u8[p + 1] >> 3) & 3;
    if (ver === 1 || ((u8[p + 1] >> 1) & 3) !== 1) return null; // Layer III만
    var bi = u8[p + 2] >> 4;
    var si = (u8[p + 2] >> 2) & 3;
    if (bi === 0 || bi === 15 || si === 3) return null;
    var bitrate = (ver === 3 ? BR_V1 : BR_V2)[bi];
    var rate = SR[ver][si];
    var pad = (u8[p + 2] >> 1) & 1;
    return {
      ver: ver, bitrate: bitrate, rate: rate, mono: (u8[p + 3] >> 6) === 3,
      spf: ver === 3 ? 1152 : 576,
      len: Math.floor(((ver === 3 ? 144000 : 72000) * bitrate) / rate) + pad,
    };
  }
  // u8: 파일 앞부분, totalSize: 파일 전체 크기. 반환 {kbps, vbr} 또는 null
  function mp3Info(u8, totalSize) {
    var pos = 0;
    if (u8.length > 10 && u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) {
      pos = 10 + (((u8[6] & 0x7f) << 21) | ((u8[7] & 0x7f) << 14) | ((u8[8] & 0x7f) << 7) | (u8[9] & 0x7f)) + (u8[5] & 0x10 ? 10 : 0);
    }
    var h = null;
    for (; pos + 4 < u8.length; pos++) {
      var c = frameHeader(u8, pos);
      if (!c) continue;
      var n = frameHeader(u8, pos + c.len);
      if ((n && n.rate === c.rate && n.ver === c.ver) || pos + c.len + 4 > u8.length) { h = c; break; }
    }
    if (!h) return null;
    var side = h.ver === 3 ? (h.mono ? 17 : 32) : h.mono ? 9 : 17;
    var x = pos + 4 + side;
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var t = x + 4 <= u8.length ? String.fromCharCode(u8[x], u8[x + 1], u8[x + 2], u8[x + 3]) : "";
    var frames = 0;
    if ((t === "Xing" || t === "Info") && x + 12 <= u8.length && (dv.getUint32(x + 4, false) & 1)) frames = dv.getUint32(x + 8, false);
    else if (pos + 4 + 32 + 18 <= u8.length && String.fromCharCode(u8[pos + 36], u8[pos + 37], u8[pos + 38], u8[pos + 39]) === "VBRI") frames = dv.getUint32(pos + 36 + 14, false);
    if (t === "Info") return { kbps: h.bitrate, vbr: false }; // Info는 고정 비트레이트(CBR) 표시
    if (frames && totalSize) {
      var dur = (frames * h.spf) / h.rate;
      var avg = Math.round(((totalSize - pos) * 8) / dur / 1000);
      return { kbps: avg, vbr: true };
    }
    return { kbps: h.bitrate, vbr: false };
  }

  // 반환: { blob, crcOK }   opts: { signal, onProgress(readBytes, totalBytes), fetch }
  async function extract(url, e, opts) {
    opts = opts || {};
    if (!e.supported) throw zerr("unsupported", e.reason || "지원하지 않는 항목");
    if (e.csize === 0 && e.usize === 0) return { blob: new Blob([]), crcOK: true };

    var ds = await dataStart(url, e, opts);
    var res = await fetchRange(url, ds + "-" + (ds + e.csize - 1), opts);
    var cr = parseCR(res.headers.get("content-range"));
    if (cr && cr.start !== ds) throw zerr("badrange", "서버가 요청과 다른 구간을 줬어요");

    var got = 0;
    var counter = new TransformStream({
      transform: function (chunk, ctl) {
        got += chunk.length;
        if (opts.onProgress) opts.onProgress(got, e.csize);
        ctl.enqueue(chunk);
      },
    });
    var stream = res.body.pipeThrough(counter);
    if (e.method === 8) stream = stream.pipeThrough(new DecompressionStream("deflate-raw"));
    var reader = stream.getReader();

    var crc = -1;
    var size = 0;
    var blobs = [];
    var buf = [];
    var bufLen = 0;
    for (;;) {
      var r = await reader.read();
      if (r.done) break;
      var v = r.value;
      crc = crcUpdate(crc, v);
      size += v.length;
      buf.push(v);
      bufLen += v.length;
      if (bufLen >= 16 * 1024 * 1024) {
        blobs.push(new Blob(buf));
        buf = [];
        bufLen = 0;
      }
    }
    if (buf.length) blobs.push(new Blob(buf));
    if (e.method === 0 && got !== e.csize) throw zerr("short", "받은 크기가 맞지 않아요 (중간에 끊겼을 수 있어요)");
    if (size !== e.usize) throw zerr("size", "풀린 크기가 맞지 않아요");
    return { blob: new Blob(blobs), crcOK: ((crc ^ -1) >>> 0) === e.crc };
  }

  return {
    list: list,
    extract: extract,
    head: head,
    iterate: iterate,
    mp3Info: mp3Info,
    applyNames: applyNames,
    probe: probe,
  };
});
