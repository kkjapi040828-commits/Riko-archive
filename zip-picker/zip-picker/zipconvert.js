// ZIP 안의 WAV 하나를 받아서 MP3 조각들로 바꾼다. (워커와 테스트가 같이 쓴다)
// 변환기는 WAV 데이터가 끝나면 읽기를 멈추는데, 그러면 ZIP 쪽 크기/CRC 검사가 실행되지 않는다.
// 그래서 남은 부분까지 끝까지 읽어서 검사를 마친다.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ZipConvert = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  async function convertEntry(o) {
    var it = o.ZipIndex.iterate(o.url, o.entry, { signal: o.signal })[Symbol.asyncIterator]();
    // return()을 넘겨주지 않아서, 변환기가 break 해도 제너레이터가 닫히지 않는다
    var chunks = {
      [Symbol.asyncIterator]: function () {
        return { next: function () { return it.next(); } };
      },
    };
    var parts = await o.WavMp3.wavToMp3({
      chunks: chunks,
      totalSize: o.entry.usize,
      kbps: o.kbps || 320,
      Lame: o.Lame,
      onProgress: o.onProgress,
    });
    for (;;) {
      var r = await it.next();
      if (r.done) break;
    }
    return parts;
  }
  // 폴더식 사이트의 WAV 파일 하나(주소로 받음)를 MP3 조각들로 바꾼다
  async function convertUrl(o) {
    var it = o.TracksSource.iterate(o.url, o.size, { signal: o.signal })[Symbol.asyncIterator]();
    var chunks = {
      [Symbol.asyncIterator]: function () {
        return { next: function () { return it.next(); } };
      },
    };
    var parts = await o.WavMp3.wavToMp3({
      chunks: chunks,
      totalSize: o.size,
      kbps: o.kbps || 320,
      Lame: o.Lame,
      onProgress: o.onProgress,
    });
    for (;;) {
      var r = await it.next();
      if (r.done) break;
    }
    return parts;
  }
  return { convertEntry: convertEntry, convertUrl: convertUrl };
});
