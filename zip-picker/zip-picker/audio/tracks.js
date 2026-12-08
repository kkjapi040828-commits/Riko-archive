// 트랙 리스트(시간 + 제목) 처리: 글자에서 읽기, 페이지 글자에서 찾기, 받기 요청용 목록 만들기
// 화면과 상관없는 순수 계산이라 Node로 시험할 수 있다 (tests/tracks.test.js)
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.Tracks = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // "00:16:56" "16:56" "1:00:01.5" -> 초. 시간 모양이 아니면 null
  // 줄 앞에 붙는 장식도 같이 넘긴다: "[00:00:00] 제목", "01. 00:00:00 제목", "(00:00:00) 제목"
  const TIME_START = /^[\s[【(（]*(?:\d{1,3}[.)、．]\s*)?(?:(?:(\d{1,3}):)?(\d{1,2}):(\d{2})(?:\.\d+)?)(?![\d:])/;

  function norm(line) {
    return String(line)
      .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/：/g, ":")
      .replace(/[　 ]/g, " ")
      .trim();
  }

  function parseTime(s) {
    const m = TIME_START.exec(norm(s));
    if (!m) return null;
    return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }

  function fmtTime(sec) {
    const s = Math.max(0, Math.round(sec));
    const p = (n) => String(n).padStart(2, "0");
    return p(Math.floor(s / 3600)) + ":" + p(Math.floor((s % 3600) / 60)) + ":" + p(s % 60);
  }

  // 글자를 줄 순서대로 훑어서 [{start, title}]을 만든다 (정렬하지 않는다).
  // "00:00:00 제목", "00:00:00<탭>제목", 시간만 있는 줄 다음 줄이 제목인 모양을 모두 읽는다
  function scan(text) {
    const lines = String(text || "")
      .split(/\r?\n/)
      .map(norm)
      .filter(Boolean);
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const m = TIME_START.exec(lines[i]);
      if (!m) continue;
      const start = Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
      let title = lines[i].slice(m[0].length).replace(/^[\s\-–—:·)\].]+/, "").trim();
      if (!title && i + 1 < lines.length && !TIME_START.test(lines[i + 1])) {
        title = lines[i + 1];
        i++;
      }
      out.push({ start, title });
    }
    return out;
  }

  // 붙여넣은 글자 -> 시작 시각 순서의 목록 (같은 시각이 두 번 나오면 뒤엣것은 버린다)
  function parseText(text) {
    const seen = new Set();
    return scan(text)
      .filter((t) => (seen.has(t.start) ? false : (seen.add(t.start), true)))
      .sort((a, b) => a.start - b.start);
  }

  // 페이지 전체 글자에서 트랙 리스트를 찾는다: 시각이 계속 늘어나는 가장 긴 줄(연속 구간)을 고른다.
  // 목록 중간에 "댓글 05:30" 같은 잡음 줄이 하나 끼어도 앞 곡들이 버려지지 않게, 빠진 줄에 작은 벌점을 준다.
  // (연속으로 이어지는 구간이 언제나 가장 높은 점수를 받는다. 두 목록이 섞여 있으면 긴 쪽 하나만 고른다)
  function extractFromPageText(text, minCount) {
    minCount = minCount || 2;
    const all = scan(text);
    if (all.length < minCount) return [];
    const SKIP_PENALTY = 0.5; // 줄 하나를 건너뛸 때 잃는 점수
    // best[i] = i번째 줄에서 끝나는 가장 좋은 사슬 {score, len, skips, prev}
    const best = [];
    for (let i = 0; i < all.length; i++) {
      const t = all[i];
      let pick = { score: 1, len: 1, skips: 0, prev: -1 };
      for (let j = 0; j < i; j++) {
        if (all[j].start >= t.start) continue; // 시각이 늘어나야 같은 목록이다
        const p = best[j];
        const skipped = i - j - 1; // j와 i 사이에 끼어 건너뛴 줄 수
        const score = p.score + 1 - SKIP_PENALTY * skipped;
        if (score > pick.score + 1e-9 || (Math.abs(score - pick.score) < 1e-9 && p.len + 1 > pick.len)) {
          pick = { score, len: p.len + 1, skips: p.skips + skipped, prev: j };
        }
      }
      best.push(pick);
    }
    let end = 0;
    for (let i = 1; i < best.length; i++) {
      if (best[i].score > best[end].score + 1e-9) end = i;
    }
    const chain = [];
    for (let i = end; i >= 0; i = best[i].prev) {
      chain.push(all[i]);
      if (best[i].prev < 0) break;
    }
    chain.reverse();
    return chain.length >= minCount ? chain : [];
  }

  function fullWidth(s) {
    return s.replace(/\d/g, (d) => String.fromCharCode(0xff10 + Number(d)));
  }
  // 수집기가 평소 쓰던 번호 모양: 전각 【１】 / 반각 【01】 / 번호 없음("")
  function numLabel(n, total, style) {
    if (style === "none") return "";
    if (style === "half") return "【" + String(n).padStart(2, "0") + "】";
    return "【" + fullWidth(String(n).padStart(total >= 10 ? 2 : 1, "0")) + "】";
  }

  // 화면의 행 [{start, title, on}] -> 연결 프로그램에 보낼 목록 [{start, label, title, skip}]
  function toPayload(rows, style) {
    const total = rows.length;
    return rows.map((r, i) => {
      const title = String(r.title || "").trim();
      return { start: r.start, title, label: numLabel(i + 1, total, style) + (title || "Track" + String(i + 1).padStart(2, "0")), skip: !r.on };
    });
  }

  // 한 줄 요약: "12곡 · 00:00:00 ~ 01:53:22" (제외한 곡이 있으면 덧붙인다)
  function summary(rows) {
    if (!rows.length) return "";
    const on = rows.filter((r) => r.on).length;
    let s = on + "곡 · " + fmtTime(rows[0].start) + " ~ " + fmtTime(rows[rows.length - 1].start);
    if (on !== rows.length) s += " (" + (rows.length - on) + "곡 제외)";
    return s;
  }

  return { parseTime, fmtTime, scan, parseText, extractFromPageText, numLabel, toPayload, summary };
});
