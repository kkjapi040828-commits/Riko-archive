// WAV -> MP3 변환 워커. 사이드 패널에서 만들어 쓴다.
// lame.min.js(변환 엔진)는 별도로 같은 폴더에 있어야 한다. (guide.html의 '변환 엔진 설치' 참고)
importScripts("lame.min.js", "convert-core.js");

self.onmessage = async function (e) {
  const msg = e.data || {};
  try {
    const res = await fetch(msg.url, { credentials: "include" });
    if (!res.ok) throw new Error("서버 응답 " + res.status);
    const len = Number(res.headers.get("content-length")) || msg.total || 0;
    const reader = res.body.getReader();
    async function* gen() {
      while (true) {
        const r = await reader.read();
        if (r.done) return;
        yield r.value;
      }
    }
    let last = -1;
    const parts = await self.WavMp3.wavToMp3({
      chunks: gen(),
      totalSize: len,
      kbps: msg.kbps || 320,
      Lame: self.lamejs,
      onProgress: function (p) {
        const pct = Math.floor(p * 100);
        if (pct !== last) {
          last = pct;
          self.postMessage({ type: "progress", pct: pct });
        }
      },
    });
    self.postMessage({ type: "done", parts: parts }, parts.map(function (p) { return p.buffer; }));
  } catch (err) {
    self.postMessage({ type: "error", message: String((err && err.message) || err) });
  }
};
