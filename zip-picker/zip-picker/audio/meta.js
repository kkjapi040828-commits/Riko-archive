// 파일 앞부분(수백 KB)만 읽어서 재생 길이(초)를 계산한다.
// - WAV: 헤더의 byteRate와 data 크기로 정확히 계산
// - MP3: Xing/Info/VBRI 헤더가 있으면 정확히, 없으면 CBR로 가정해 크기÷비트레이트로 추정(approx)
// - HLS(.m3u8): #EXTINF 합계
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.AudioMeta = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  function tag(u8, o) {
    return String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  }

  function parseWavDuration(u8, totalSize) {
    if (u8.length < 12 || tag(u8, 0) !== "RIFF" || tag(u8, 8) !== "WAVE") return null;
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var off = 12;
    var byteRate = 0;
    while (off + 8 <= u8.length) {
      var id = tag(u8, off);
      var size = dv.getUint32(off + 4, true);
      if (id === "fmt " && off + 8 + 12 <= u8.length) {
        byteRate = dv.getUint32(off + 16, true);
      } else if (id === "data") {
        if (!byteRate) return null;
        var ds = size;
        if (ds === 0 || ds === 0xffffffff || (totalSize && ds > totalSize)) {
          if (!totalSize) return null;
          ds = Math.max(0, totalSize - (off + 8));
        }
        return { dur: ds / byteRate, approx: false };
      }
      off += 8 + size + (size & 1);
    }
    return null;
  }

  var BR_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  var BR_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  var SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

  function frameHeader(u8, p) {
    if (p + 4 > u8.length) return null;
    if (u8[p] !== 0xff || (u8[p + 1] & 0xe0) !== 0xe0) return null;
    var ver = (u8[p + 1] >> 3) & 3; // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
    var layer = (u8[p + 1] >> 1) & 3; // 1=Layer III
    if (ver === 1 || layer !== 1) return null;
    var bi = u8[p + 2] >> 4;
    var si = (u8[p + 2] >> 2) & 3;
    if (bi === 0 || bi === 15 || si === 3) return null;
    var bitrate = (ver === 3 ? BR_V1 : BR_V2)[bi];
    var rate = SR[ver][si];
    var pad = (u8[p + 2] >> 1) & 1;
    var mono = (u8[p + 3] >> 6) === 3;
    var spf = ver === 3 ? 1152 : 576;
    var len = Math.floor(((ver === 3 ? 144000 : 72000) * bitrate) / rate) + pad;
    return { ver: ver, bitrate: bitrate, rate: rate, mono: mono, spf: spf, len: len };
  }

  function parseMp3Duration(u8, totalSize) {
    var pos = 0;
    var id3 = 0;
    if (u8.length > 10 && u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) {
      var sz = ((u8[6] & 0x7f) << 21) | ((u8[7] & 0x7f) << 14) | ((u8[8] & 0x7f) << 7) | (u8[9] & 0x7f);
      id3 = 10 + sz + (u8[5] & 0x10 ? 10 : 0);
      pos = id3;
    }
    var h = null;
    for (; pos + 4 < u8.length; pos++) {
      var c = frameHeader(u8, pos);
      if (!c) continue;
      // 다음 프레임도 같은 형식이면 진짜 프레임으로 본다
      var n = frameHeader(u8, pos + c.len);
      if (n && n.rate === c.rate && n.ver === c.ver) { h = c; break; }
      if (pos + c.len + 4 > u8.length) { h = c; break; } // 버퍼 끝이면 그냥 채택
    }
    if (!h) return null;

    var side = h.ver === 3 ? (h.mono ? 17 : 32) : h.mono ? 9 : 17;
    var x = pos + 4 + side;
    var t = x + 4 <= u8.length ? tag(u8, x) : "";
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if ((t === "Xing" || t === "Info") && x + 12 <= u8.length) {
      var flags = dv.getUint32(x + 4, false);
      if (flags & 1) {
        var frames = dv.getUint32(x + 8, false);
        return { dur: (frames * h.spf) / h.rate, approx: false };
      }
    }
    var v = pos + 4 + 32;
    if (v + 18 <= u8.length && tag(u8, v) === "VBRI") {
      var vf = dv.getUint32(v + 14, false);
      return { dur: (vf * h.spf) / h.rate, approx: false };
    }
    if (!totalSize) return null;
    var audioBytes = Math.max(0, totalSize - pos);
    return { dur: (audioBytes * 8) / (h.bitrate * 1000), approx: true };
  }

  function parseM3u8Duration(text) {
    if (!/^#EXTM3U/.test(text)) return null;
    if (/#EXT-X-STREAM-INF/.test(text)) return null; // 마스터 목록: 길이 정보 없음
    var re = /#EXTINF:([0-9.]+)/g;
    var m;
    var sum = 0;
    var n = 0;
    while ((m = re.exec(text))) { sum += parseFloat(m[1]); n++; }
    return n ? { dur: sum, approx: false } : null;
  }

  return {
    parseWavDuration: parseWavDuration,
    parseMp3Duration: parseMp3Duration,
    parseM3u8Duration: parseM3u8Duration,
  };
});
