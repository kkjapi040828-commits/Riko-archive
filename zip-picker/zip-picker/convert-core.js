// WAV -> MP3 스트리밍 변환 코어
// - 파일을 통째로 메모리에 올리지 않고 조각(chunk) 단위로 읽으며 인코딩한다.
// - 8/16/24/32bit PCM, 32bit float, 모노/스테레오 지원
// - MP3가 지원하지 않는 샘플레이트(96k, 88.2k 등)는 정수배로 줄여서(평균) 48k/44.1k/32k로 맞춘다.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.WavMp3 = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var MP3_RATES = [48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000];

  function pickTargetRate(rate) {
    if (MP3_RATES.indexOf(rate) >= 0) return { rate: rate, factor: 1 };
    var cands = [48000, 44100, 32000];
    for (var i = 0; i < cands.length; i++) {
      var t = cands[i];
      if (rate % t === 0 && rate / t <= 8) return { rate: t, factor: rate / t };
    }
    return null;
  }

  function tag(u8, o) {
    return String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  }

  // 헤더를 아직 다 못 읽었으면 null, 형식이 틀리면 예외
  function parseWavHeader(u8) {
    if (u8.length < 12) return null;
    if (tag(u8, 0) !== "RIFF" || tag(u8, 8) !== "WAVE") throw new Error("WAV 파일이 아닙니다");
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var off = 12;
    var fmt = null;
    while (off + 8 <= u8.length) {
      var id = tag(u8, off);
      var size = dv.getUint32(off + 4, true);
      if (id === "fmt ") {
        if (off + 8 + 16 > u8.length) return null;
        var format = dv.getUint16(off + 8, true);
        var channels = dv.getUint16(off + 10, true);
        var sampleRate = dv.getUint32(off + 12, true);
        var bits = dv.getUint16(off + 22, true);
        if (format === 0xfffe) {
          if (off + 8 + 26 > u8.length) return null;
          format = dv.getUint16(off + 8 + 24, true);
        }
        fmt = { format: format, channels: channels, sampleRate: sampleRate, bits: bits };
      } else if (id === "data") {
        if (!fmt) throw new Error("fmt 정보가 없는 WAV입니다");
        return { fmt: fmt, dataOffset: off + 8, dataSize: size };
      }
      off += 8 + size + (size & 1);
    }
    return null;
  }

  function makeReader(fmt) {
    var f = fmt.format;
    var b = fmt.bits;
    if (f === 1) {
      if (b === 16) return function (dv, o) { return dv.getInt16(o, true); };
      if (b === 24) {
        return function (dv, o) {
          return (dv.getUint8(o) | (dv.getUint8(o + 1) << 8) | (dv.getInt8(o + 2) << 16)) >> 8;
        };
      }
      if (b === 32) return function (dv, o) { return dv.getInt32(o, true) >> 16; };
      if (b === 8) return function (dv, o) { return (dv.getUint8(o) - 128) << 8; };
    }
    if (f === 3 && b === 32) {
      return function (dv, o) {
        var v = dv.getFloat32(o, true);
        if (v >= 1) return 32767;
        if (v <= -1) return -32768;
        return Math.round(v * 32767);
      };
    }
    throw new Error("지원하지 않는 WAV 형식입니다 (" + b + "bit, 형식 코드 " + f + ")");
  }

  function copyBytes(i8) {
    var out = new Uint8Array(i8.length);
    for (var i = 0; i < i8.length; i++) out[i] = i8[i] & 0xff;
    return out;
  }

  function createConverter(fmt, kbps, Lame) {
    var ch = fmt.channels;
    if (ch !== 1 && ch !== 2) throw new Error("채널 수 " + ch + "개는 지원하지 않습니다 (모노/스테레오만 가능)");
    var target = pickTargetRate(fmt.sampleRate);
    if (!target) throw new Error("지원하지 않는 샘플레이트입니다 (" + fmt.sampleRate + " Hz)");
    var read = makeReader(fmt);
    var bps = fmt.bits / 8;
    var blockAlign = ch * bps;
    var factor = target.factor;
    var enc = new Lame.Mp3Encoder(ch, target.rate, kbps);

    var BLOCK = 1152 * 4;
    var bufL = new Int16Array(BLOCK);
    var bufR = ch === 2 ? new Int16Array(BLOCK) : null;
    var fill = 0;
    var accL = 0;
    var accR = 0;
    var accN = 0;
    var parts = [];

    function encodeBlock() {
      if (fill === 0) return;
      var out = ch === 2 ? enc.encodeBuffer(bufL.subarray(0, fill), bufR.subarray(0, fill)) : enc.encodeBuffer(bufL.subarray(0, fill));
      if (out && out.length) parts.push(copyBytes(out));
      fill = 0;
    }

    function push(l, r) {
      if (factor === 1) {
        bufL[fill] = l;
        if (bufR) bufR[fill] = r;
        fill++;
      } else {
        accL += l;
        accR += r;
        accN++;
        if (accN === factor) {
          bufL[fill] = Math.round(accL / factor);
          if (bufR) bufR[fill] = Math.round(accR / factor);
          fill++;
          accL = 0;
          accR = 0;
          accN = 0;
        }
      }
      if (fill === BLOCK) encodeBlock();
    }

    return {
      blockAlign: blockAlign,
      outRate: target.rate,
      feed: function (u8) {
        var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
        var frames = Math.floor(u8.length / blockAlign);
        for (var i = 0; i < frames; i++) {
          var o = i * blockAlign;
          var l = read(dv, o);
          var r = ch === 2 ? read(dv, o + bps) : 0;
          push(l, r);
        }
        return frames * blockAlign;
      },
      finish: function () {
        if (accN > 0) {
          bufL[fill] = Math.round(accL / accN);
          if (bufR) bufR[fill] = Math.round(accR / accN);
          fill++;
          accL = 0;
          accR = 0;
          accN = 0;
        }
        encodeBlock();
        var tail = enc.flush();
        if (tail && tail.length) parts.push(copyBytes(tail));
        return parts;
      },
    };
  }

  function concat(a, b) {
    if (!a.length) return b;
    var out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  // chunks: Uint8Array 조각을 내보내는 async iterable
  // totalSize: 전체 파일 크기(바이트, 모르면 0)
  async function wavToMp3(opts) {
    var chunks = opts.chunks;
    var totalSize = opts.totalSize || 0;
    var kbps = opts.kbps || 320;
    var Lame = opts.Lame;
    var onProgress = opts.onProgress || function () {};
    var isCancelled = opts.isCancelled || function () { return false; };
    if (!Lame || !Lame.Mp3Encoder) throw new Error("MP3 변환 엔진(lame.min.js)이 없습니다");

    var head = new Uint8Array(0);
    var conv = null;
    var remaining = Infinity;
    var dataTotal = 0;
    var done = 0;
    var leftover = new Uint8Array(0);

    for await (var chunk of chunks) {
      if (isCancelled()) throw new Error("취소되었습니다");
      var data = null;
      if (!conv) {
        head = concat(head, chunk);
        var h = parseWavHeader(head);
        if (!h) {
          if (head.length > 4 * 1024 * 1024) throw new Error("WAV 헤더를 찾지 못했습니다");
          continue;
        }
        conv = createConverter(h.fmt, kbps, Lame);
        var ds = h.dataSize;
        if (ds === 0 || ds === 0xffffffff || (totalSize && ds > totalSize)) {
          ds = totalSize ? Math.max(0, totalSize - h.dataOffset) : Infinity;
        }
        remaining = ds;
        dataTotal = ds;
        data = head.subarray(h.dataOffset);
        head = null;
      } else {
        data = chunk;
      }
      if (data.length > remaining) data = data.subarray(0, remaining);
      remaining -= data.length;
      var buf = concat(leftover, data);
      var used = conv.feed(buf);
      leftover = buf.slice(used);
      done += data.length;
      if (dataTotal && isFinite(dataTotal)) onProgress(Math.min(1, done / dataTotal));
      if (remaining <= 0) break;
    }
    if (!conv) throw new Error("WAV 데이터를 읽지 못했습니다");
    onProgress(1);
    return conv.finish();
  }

  return {
    wavToMp3: wavToMp3,
    parseWavHeader: parseWavHeader,
    pickTargetRate: pickTargetRate,
  };
});
