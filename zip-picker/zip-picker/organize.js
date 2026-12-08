// 저장 정리 규칙 (화면과 상관없는 순수 계산 — Node 테스트에서도 쓴다)
// - SE있음/SE없음, 물소리(水音/水声) 있음/없음 판단 (폴더 이름과 파일 이름 모두)
// - 자막(srt/vtt) 판별, 같은 이름 txt 거르기
// - 저장 위치 계산: 작품폴더/ (음성), 작품폴더/Scr/ (자막), 작품폴더/Etc/ (그 밖의 전부)
(function (root) {
  "use strict";

  const SE_NO = /(?<![A-Za-z])SE\s*(なし|ナシ|無し?|无|抜き|ぬき|オフ|カット|off|cut|없음|제외)|(無|无|無し|无し)\s*(SE|音效|音效版|効果音)|効果音\s*(なし|無し?|抜き)|(?<![A-Za-z])(no|without)\s*SE|BGM\s*(のみ|only)|SE\s*없/i;
  const SE_YES = /(?<![A-Za-z])SE\s*(有|あり|アリ|付|つき|入り|on\b|있음|포함)|(有|带|帶)\s*(SE|音效|効果音)|効果音\s*(あり|有り?|付き|入り)|(?<![A-Za-z])with\s*SE/i;
  // 물소리(水音/水声): 예) 水音なし, 水音アリ, 无水声, 有水声
  const WATER_NO = /水[音声聲]\s*(なし|ナシ|無し?|无|抜き|ぬき|オフ|カット|off|없음)|(無|无)\s*水[音声聲]|(?<![A-Za-z])no\s*water/i;
  const WATER_YES = /水[音声聲]\s*(あり|アリ|有り?|付き|入り|on\b|있음)|(有|带|帶)\s*水[音声聲]/i;
  const norm = (s) => String(s || "").normalize("NFKC");
  // 음원 형식. 영상(mp4, avi...)도 소리를 뽑아 mp3로 바꿔 받을 수 있어서 같은 "음원"으로 친다 (폴더 맨 위에 둔다)
  const AUDIO_EXT = "mp3|wav|flac|m4a|aac|ogg|opus|wma|m4b";
  const VIDEO_EXT = "mp4|m4v|avi|mkv|webm|mov|wmv|flv|mpg|mpeg|3gp";
  const MEDIA = AUDIO_EXT + "|" + VIDEO_EXT;
  const MEDIA_FILE = new RegExp("\\.(" + MEDIA + ")$", "i");
  const MEDIA_SUB = new RegExp("^(" + MEDIA + ")\\.");
  const AUDIO_RE = new RegExp("^(" + MEDIA + ")$");
  const VIDEO_RE = new RegExp("^(" + VIDEO_EXT + ")$");
  const STRIP_RE = [SE_NO, SE_YES, WATER_NO, WATER_YES].map((r) => new RegExp(r.source, "gi"));

  // 이름 하나(폴더 또는 파일)를 보고 "yes"(있음) / "no"(없음) / ""(모름)
  function seState(name) {
    const n = norm(name);
    if (SE_NO.test(n) || WATER_NO.test(n)) return "no";
    if (SE_YES.test(n) || WATER_YES.test(n)) return "yes";
    return "";
  }
  // 파일 이름 -> 있음/없음 표시를 뺀 비교용 이름 (예: "03 제목 无水声.mp3" -> "03 제목")
  function baseKey(name) {
    let n = norm(String(name).split("/").pop())
      .replace(/\.(srt|vtt|txt|lrc)$/i, "")
      .replace(MEDIA_FILE, "");
    for (const re of STRIP_RE) n = n.replace(re, " ");
    return n.replace(/[\s_\-・\[\]【】()（）]+/g, "").toLowerCase();
  }
  // 경로에서 있음/없음 표시를 찾는다: 파일 이름을 먼저, 없으면 가장 안쪽 폴더부터
  function seOfPath(path) {
    const parts = String(path).split("/");
    for (let k = parts.length - 1; k >= 0; k--) {
      const s = seState(parts[k]);
      if (s) return s;
    }
    return "";
  }
  // 자막: srt, vtt (Tr01.srt, Tr01.mp3.vtt, Tr01.wav.vtt ...)
  function isSub(e) {
    return /(^|\.)(srt|vtt)$/.test(e.ext || "");
  }
  // 음성: 폴더 맨 위에 두고, 자막은 Scr/, 나머지(그림·pdf·txt 등)는 Etc/ 로 보낸다
  function isAudio(e) {
    return AUDIO_RE.test(e.ext || "");
  }
  function isVideo(e) {
    return VIDEO_RE.test(e.ext || "");
  }
  // 연결 프로그램(ffmpeg)이 mp3로 바꿔 줄 수 있는 음원/영상: mp3는 그대로, wav는 확장이 직접 바꾸니 빼고 나머지 전부
  function isConvertible(e) {
    return isAudio(e) && e.ext !== "mp3" && e.ext !== "wav";
  }
  // "m4a.vtt" 같은 자막이 따라가는 음원 형식 ("m4a"), 아니면 ""
  function mediaOfSub(e) {
    const m = String(e.ext || "").match(MEDIA_SUB);
    return m ? m[1] : "";
  }
  // 위험 파일: 열면 코드가 실행되는 것들(실행 파일, 스크립트, svg/html). 기본 해제 + 목록에 ⚠️ 표시
  // 저장할 때 sanitizeSeg가 이름 끝의 공백·마침표를 지우므로, 여기서도 같은 규칙으로 다듬은 뒤 확장자를 본다
  // ("setup.exe "처럼 끝에 공백이 붙으면 ext가 "exe "가 되어 검사를 빠져나가고, 저장은 setup.exe로 된다)
  function isRisky(e) {
    const name = String((e && e.name) || "").split("/").pop().replace(/[. ]+$/, "");
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : String((e && e.ext) || "").toLowerCase().replace(/[. ]+$/, "");
    return /^(exe|bat|cmd|com|scr|msi|lnk|ps1|py|vbs|js|jar|svg|html|htm|hta)$/.test(ext);
  }
  function subDirOf(e) {
    return isSub(e) ? "Scr/" : isAudio(e) ? "" : "Etc/";
  }
  // 글자들(파일 이름, 주소, 탭 제목 등)에서 작품 코드를 찾는다. DLsite 파일 주소에는 작품이 속한 천 단위 폴더(RJ01661856 → RJ01662000)가
  // 작품 번호 앞에 붙어 있어서, 000으로 끝나는 코드는 다른 코드가 있으면 뒤로 미룬다 (000으로 끝나는 진짜 작품도 있어서 다른 코드가 없을 때만 쓴다)
  function pickCode(hay) {
    const found = [];
    for (const h of hay) for (const m of String(h || "").match(/[RBV][JE]\d{6,8}/gi) || []) found.push(m.toUpperCase());
    return found.find((c) => !/000$/.test(c)) || found[0] || "";
  }
  // 작품 폴더를 담는 윗 폴더 이름: 자막 없음 → "자막필요"(추출 필요), 한국어 자막 → "한글자막", 그 밖의 자막 → "번역필요"
  function groupOf(list, ko) {
    return !list.some(isSub) ? "자막필요" : ko ? "한글자막" : "번역필요";
  }
  // 자막 글이 한국어인가: 한글이 가나·한자보다 많으면 한국어
  function isKoText(t) {
    const ko = (String(t).match(/[가-힣]/g) || []).length;
    return ko > 0 && ko > (String(t).match(/[぀-ヿ一-鿿]/g) || []).length;
  }
  const baseOf = (name) =>
    norm(name)
      .replace(/\.(srt|vtt|txt)$/i, "")
      .replace(MEDIA_FILE, "")
      .toLowerCase()
      .trim();
  // 같은 이름의 자막이 있어서 받을 필요 없는 txt인가
  function txtShadowedBySub(e, files) {
    if (e.ext !== "txt") return false;
    const b = baseOf(e.name);
    return files.some((o) => o !== e && o.supported && isSub(o) && baseOf(o.name) === b);
  }

  // 기본으로 받지 않을 "없음" 파일들(SE없음/물소리없음)을 찾는다. 돌려주는 값: Set(항목 번호)
  // - "있음" 표시가 붙은 파일이 하나라도 있으면 "없음" 표시는 모두 뺀다
  // - 없으면, 표시를 뺀 이름이 같은 짝(표시 없는 것)이 있는 "없음" 파일만 뺀다 (짝이 없으면 그대로 둔다)
  function seExcluded(files) {
    const ok = files.filter((e) => e.supported);
    const states = new Map(ok.map((e) => [e.i, seOfPath(e.path)]));
    const hasYes = Array.from(states.values()).includes("yes");
    const out = new Set();
    const keyed = (e) => isAudio(e) || isSub(e) || MEDIA_SUB.test(e.ext || "");
    const partner = new Set(ok.filter((e) => keyed(e) && states.get(e.i) !== "no").map((e) => baseKey(e.name)));
    for (const e of ok) {
      if (states.get(e.i) !== "no") continue;
      if (hasYes || (keyed(e) && partner.has(baseKey(e.name)))) out.add(e.i);
    }
    return out;
  }

  // 기본 선택에 규칙을 덧씌운다. sel(Set)에서 빼야 할 것을 빼고, 빠진 이유를 알린다.
  // opts.videoAuto: mp3로 바꿀 수 있는 상태(연결 프로그램 준비됨)일 때만 true. 이때 소리 파일이 영상뿐이면 영상을 자동으로 고른다
  function refine(files, sel, log, opts) {
    const ok = files.filter((e) => e.supported);
    const gone = seExcluded(files);
    for (const e of ok) if (gone.has(e.i) && sel.delete(e.i)) log("없음(SE/물소리) 표시라 제외: " + e.path);
    for (const e of ok) if (isRisky(e) && sel.delete(e.i)) log("위험 확장자라 제외: " + e.path);
    // 영상은 용량이 커서 기본 해제. 다만 받을 소리가 영상뿐이고 mp3로 바꿀 수 있으면 그 영상(과 자막)을 고른다
    const onlyVideo = !!(opts && opts.videoAuto) && !ok.some((e) => isAudio(e) && !isVideo(e) && !gone.has(e.i));
    for (const e of ok) {
      if (isVideo(e)) {
        if (onlyVideo && !gone.has(e.i)) {
          sel.add(e.i);
          log("소리 파일이 영상뿐이라 영상을 선택(mp3로 변환): " + e.path);
        } else if (sel.delete(e.i)) log("영상이라 기본 해제(용량이 커서): " + e.path);
      } else if (onlyVideo && isSub(e) && isVideo({ ext: mediaOfSub(e) }) && !gone.has(e.i)) sel.add(e.i);
    }
    const subBases = new Set(ok.filter(isSub).map((o) => baseOf(o.name)));
    for (const e of ok) {
      if (sel.has(e.i) && e.ext === "txt" && subBases.has(baseOf(e.name))) {
        sel.delete(e.i);
        log("같은 이름 자막이 있어 txt 제외: " + e.path);
      }
    }
  }

  // 제목에 섞인 작품 코드만 뺀다. 제목의 [ ]【 】( )는 남긴다 (코드만 감싼 괄호는 같이 뺀다)
  function stripCode(title, code) {
    const t = String(title || "").trim();
    if (!code) return t;
    const c = "(?:\\[\\s*C\\s*\\]|【\\s*C\\s*】|\\(\\s*C\\s*\\)|（\\s*C\\s*）|C)".replace(/C/g, code);
    return t.replace(new RegExp("(?:\\s+[-–—:|·])?\\s*" + c + "(?:[-–—:|·_]|\\s*[-–—:|·](?=\\s))?\\s*", "i"), " ").trim();
  }

  // 저장 위치 계산. fixName: 파일 이름 바꾸기(wav→mp3), san: 이름 정리 함수
  // 반환: Map(항목 번호 -> "작품폴더/[Scr/|Etc/]파일")
  function plan(list, work, san, fixName) {
    const out = new Map();
    const used = new Map(); // 소문자 경로 -> 항목 번호
    for (const e of list) {
      const parts = e.path.split("/");
      const rawFile = parts.pop();
      const dirs = parts.map(san);
      const file = fixName ? fixName(e, san(rawFile)) : san(rawFile);
      const sub = subDirOf(e);
      let rel = work + "/" + sub + file;
      let key = rel.toLowerCase();
      if (used.has(key)) {
        // 이름이 겹치면 가장 가까운 폴더 이름을 앞에 붙이고, 그래도 겹치면 번호를 붙인다
        const near = dirs[dirs.length - 1];
        if (near) {
          rel = work + "/" + sub + near + "_" + file;
          key = rel.toLowerCase();
        }
        let n = 2;
        while (used.has(key)) {
          const dot = file.lastIndexOf(".");
          const f2 = dot > 0 ? file.slice(0, dot) + "_" + n + file.slice(dot) : file + "_" + n;
          rel = work + "/" + sub + (near ? near + "_" : "") + f2;
          key = rel.toLowerCase();
          n++;
        }
      }
      used.set(key, e.i);
      out.set(e.i, rel);
    }
    return out;
  }

  const api = { seState, seOfPath, seExcluded, baseKey, isSub, isAudio, isVideo, isConvertible, mediaOfSub, isRisky, subDirOf, groupOf, isKoText, pickCode, stripCode, txtShadowedBySub, refine, plan };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Organize = api;
})(typeof self !== "undefined" ? self : this);
