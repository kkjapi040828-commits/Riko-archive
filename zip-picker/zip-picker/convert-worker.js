// ZIP 안의 WAV를 받으면서 바로 MP3로 변환하는 워커.
// 받은 WAV는 어디에도 저장하지 않고, 조각 단위로 인코딩해서 MP3 조각만 돌려준다.
importScripts("lame.min.js", "convert-core.js", "zipindex.js", "tracksource.js", "zipconvert.js");

self.onmessage = async function (ev) {
  const msg = ev.data || {};
  try {
    let last = -1;
    const onProgress = function (p) {
      const pct = Math.floor(p * 100);
      if (pct !== last) {
        last = pct;
        self.postMessage({ type: "progress", pct: pct });
      }
    };
    const parts = msg.kind === "url"
      ? await self.ZipConvert.convertUrl({ url: msg.url, size: msg.size, TracksSource: self.TracksSource, WavMp3: self.WavMp3, kbps: msg.kbps || 320, Lame: self.lamejs, onProgress: onProgress })
      : await self.ZipConvert.convertEntry({ url: msg.url, entry: msg.entry, ZipIndex: self.ZipIndex, WavMp3: self.WavMp3, kbps: msg.kbps || 320, Lame: self.lamejs, onProgress: onProgress });
    self.postMessage({ type: "done", parts: parts }, parts.map(function (p) { return p.buffer; }));
  } catch (err) {
    self.postMessage({ type: "error", message: String((err && err.message) || err) });
  }
};
