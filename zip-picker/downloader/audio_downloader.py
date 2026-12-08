#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
audio_downloader.py - 오디오 주소 수집기(audio-sniffer)가 만들어 주는 명령으로 쓰는 받기 도구

  python audio_downloader.py 주소 [--referer 페이지주소] [-o 저장폴더]
                             [--name 이름] [--folder 하위폴더] [--tracks 시간표.txt] [--keep-full]
                             [--mp3 음질] [--no-scan] [--no-popup] [--threads 12] [--fresh] [--events]

- 주소: m3u8(조각난 스트림) 또는 음성 파일(m4a/mp3/flac/opus/ogg/aac/wav) 주소
- 하는 일: 조각을 모두 받아 재인코딩 없이 파일 하나로 합친다 (음질 손실 없음)
- --tracks: "00:00:00 제목" 줄이 적힌 글자 파일(또는 파일 이름·건너뛰기를 지정하는 JSON). 그 시간대로 잘라 "01 제목.m4a" 식으로 저장한다
- --events: 수집기 패널이 진행 상황을 읽을 수 있게 '@@EVT {json}' 줄을 같이 출력한다
- --mp3 192: mp3로 바꿔 저장 (기본은 원본 그대로)
- 저장이 끝나면 Windows Defender로 저장한 파일을 검사한다 (--no-scan으로 끔)
- 암호화(DRM) 스트림은 지원하지 않는다
"""
import argparse
import concurrent.futures as cf
import glob
import hashlib
import itertools
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from urllib.parse import unquote, urljoin, urlparse

try:
    import requests
except ImportError:  # pragma: no cover
    requests = None

AUDIO_EXT = {"m4a", "mp3", "flac", "opus", "ogg", "aac", "wav"}
# ZIP 골라 받기가 mp3로 바꿔 달라고 할 수 있는 형식 (소리 + 영상. 영상은 소리만 뽑는다)
CONVERT_EXT = AUDIO_EXT | {"wma", "m4b", "mp4", "m4v", "avi", "mkv", "webm", "mov", "wmv", "flv", "mpg", "mpeg", "3gp"}
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
GENERIC = {"index", "playlist", "master", "main", "stream", "chunklist", "manifest", "audio", "media"}
MAX_SEGMENTS = 20000
CODEC_EXT = {"aac": "m4a", "mp3": "mp3", "opus": "opus", "flac": "flac", "vorbis": "ogg", "pcm_s16le": "wav"}


class DlError(Exception):
    def __init__(self, msg, code=1):
        super().__init__(msg)
        self.code = code


def say(msg):
    print(msg, flush=True)


EVENTS = False  # --events: 수집기 패널(연결 프로그램)이 읽기 쉬운 한 줄 JSON 알림도 같이 출력한다


def emit(event, **kw):
    """'@@EVT {json}' 한 줄을 출력한다 (--events일 때만). 사람이 읽는 줄은 그대로 따로 나간다"""
    if not EVENTS:
        return
    kw["event"] = event
    try:
        print("@@EVT " + json.dumps(kw, ensure_ascii=False), flush=True)
    except Exception:
        pass


# ---------- 이름 ----------
def sanitize_name(name, maxlen=100):
    """Windows가 거부하는 글자를 바꾼다: ~ ～ 〜 는 -, \\ / : * ? " < > | 는 _"""
    name = re.sub(r"[~～〜]", "-", str(name))
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", name)
    name = name.strip().rstrip(". ")
    if re.fullmatch(r"(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?", name, re.I):
        name = "_" + name
    return name[:maxlen].rstrip(". ") or "_"


def name_from_url(url):
    segs = [unquote(s) for s in urlparse(url).path.split("/") if s]
    for s in reversed(segs):
        base = re.sub(r"\.[A-Za-z0-9]{1,5}$", "", s)
        if base and base.lower() not in GENERIC:
            return sanitize_name(base)
    return "audio_" + time.strftime("%Y%m%d_%H%M%S")


def unique_path(path):
    if not os.path.exists(path):
        return path
    base, ext = os.path.splitext(path)
    n = 2
    while os.path.exists("%s (%d)%s" % (base, n, ext)):
        n += 1
    return "%s (%d)%s" % (base, n, ext)


# ---------- 시간표 ----------
def parse_tracks(text):
    """'00:00:00 제목' 줄들 -> [(시작초, 제목)] (시작 시각 순서)"""
    out = []
    for line in str(text).splitlines():
        line = line.replace("：", ":").replace("\u3000", " ").strip()
        if not line:
            continue
        m = re.match(r"^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.\d+)?\s*[\-–—:]?\s*(.*)$", line)
        if not m:
            continue
        h = int(m.group(1) or 0)
        sec = h * 3600 + int(m.group(2)) * 60 + int(m.group(3))
        out.append((sec, m.group(4).strip()))
    out.sort(key=lambda x: x[0])
    for a, b in zip(out, out[1:]):
        if a[0] == b[0]:
            raise DlError("시간표에 같은 시각이 두 번 나와요: %d초" % a[0], 2)
    return out


def load_tracks(path):
    """시간표 파일 -> [{start, label, title, skip}] (시작 시각 순서).
    글자 파일('00:00:00 제목' 줄)이거나 JSON 목록([{"start":초, "label":파일이름, "title":제목, "skip":true/false}])이다.
    label이 있으면 파일 이름으로 그대로 쓰고, skip이 true인 곡은 저장하지 않는다(다른 곡의 경계로는 쓴다)"""
    with open(path, encoding="utf-8-sig") as f:
        text = f.read()
    if text.lstrip().startswith("["):
        try:
            raw = json.loads(text)
        except ValueError as e:
            raise DlError("시간표 JSON을 읽지 못했어요: %s" % e, 2)
        out = []
        for t in raw:
            try:
                start = float(t["start"])
            except (KeyError, TypeError, ValueError):
                raise DlError("시간표에 시작 시각이 없는 곡이 있어요", 2)
            if start < 0:
                raise DlError("시간표에 0보다 작은 시각이 있어요", 2)
            out.append({"start": start, "label": str(t.get("label") or ""), "title": str(t.get("title") or ""), "skip": bool(t.get("skip"))})
        out.sort(key=lambda x: x["start"])
        for a, b in zip(out, out[1:]):
            if a["start"] == b["start"]:
                raise DlError("시간표에 같은 시각이 두 번 나와요: %d초" % a["start"], 2)
        return out
    return [{"start": s, "label": "", "title": t, "skip": False} for s, t in parse_tracks(text)]


# ---------- 받기 ----------
def make_session(referer):
    if requests is None:
        raise DlError("requests가 없어요. pip install requests 를 먼저 실행하세요")
    s = requests.Session()
    adapter = requests.adapters.HTTPAdapter(pool_connections=4, pool_maxsize=32)  # 동시에 여러 조각을 받아도 연결이 모자라지 않게
    s.mount("https://", adapter)
    s.mount("http://", adapter)
    s.headers["User-Agent"] = UA
    if referer:
        s.headers["Referer"] = referer
        u = urlparse(referer)
        if u.scheme and u.netloc:  # 많은 사이트가 Referer와 함께 Origin도 확인한다
            s.headers["Origin"] = "%s://%s" % (u.scheme, u.netloc)
    return s


def fetch(session, url, retries=3, timeout=30):
    last = None
    for i in range(retries):
        try:
            r = session.get(url, timeout=timeout)
            if r.status_code not in (200, 206):
                raise DlError("HTTP %d (%s)" % (r.status_code, urlparse(url).path.split("/")[-1]))
            want = r.headers.get("Content-Length")
            if want and want.isdigit() and not r.headers.get("Content-Encoding") and len(r.content) != int(want):
                raise DlError("받은 크기가 달라요 (%d / %s)" % (len(r.content), want))
            return r.content
        except (requests.RequestException, DlError) as e:
            last = e
            time.sleep(0.5 * (i + 1))
    raise DlError("받지 못했어요: %s" % last)


def parse_playlist(text, base):
    lines = [l.strip() for l in text.splitlines() if l.strip()]
    if not lines or not lines[0].startswith("#EXTM3U"):
        raise DlError("m3u8 형식이 아니에요")
    pl = {"variants": [], "segments": [], "init": None, "encrypted": False, "media": []}
    i = 0
    while i < len(lines):
        l = lines[i]
        if l.startswith("#EXT-X-STREAM-INF"):
            bw = re.search(r"BANDWIDTH=(\d+)", l)
            if i + 1 < len(lines) and not lines[i + 1].startswith("#"):
                pl["variants"].append((int(bw.group(1)) if bw else 0, urljoin(base, lines[i + 1])))
                i += 1
        elif l.startswith("#EXT-X-MEDIA") and "TYPE=AUDIO" in l:
            u = re.search(r'URI="([^"]+)"', l)
            if u:
                pl["media"].append((("DEFAULT=YES" in l), urljoin(base, u.group(1))))
        elif l.startswith("#EXT-X-KEY"):
            m = re.search(r"METHOD=([^,]+)", l)
            if m and m.group(1) != "NONE":
                pl["encrypted"] = True
        elif l.startswith("#EXT-X-MAP"):
            u = re.search(r'URI="([^"]+)"', l)
            if u:
                pl["init"] = urljoin(base, u.group(1))
        elif not l.startswith("#"):
            pl["segments"].append(urljoin(base, l))
        i += 1
    return pl


def download_hls(session, url, text, tmpdir, workers=12, fresh=False):
    """m3u8 -> (조각을 이어 붙인 파일 경로, 이어받기 보관 폴더). 암호화 스트림은 DlError(code=3)"""
    base = url
    pl = parse_playlist(text, base)
    for _ in range(2):  # 마스터 목록이면 가장 높은 음질의 목록으로 들어간다
        if pl["segments"]:
            break
        if pl["media"]:  # 음성 전용(TYPE=AUDIO) 트랙이 있으면 영상 목록보다 먼저 고른다
            base = sorted(pl["media"], reverse=True)[0][1]
        elif pl["variants"]:
            base = max(pl["variants"])[1]
        else:
            break
        pl = parse_playlist(fetch(session, base).decode("utf-8", "replace"), base)
    if pl["encrypted"]:
        raise DlError("암호화(DRM) 스트림은 지원하지 않아요", 3)
    segs = pl["segments"]
    if not segs:
        raise DlError("받을 조각이 없어요")
    if len(segs) > MAX_SEGMENTS:
        raise DlError("조각이 너무 많아요 (%d개)" % len(segs))
    # 이어받기: 조각을 하나씩 파일로 보관한다. 목록 주소와 조각 주소(? 뒤 제외)가 같아야 같은 보관 폴더를 쓴다
    sig = hashlib.sha1("\n".join([strip_query(url), strip_query(base), strip_query(pl["init"])] + [strip_query(u) for u in segs]).encode("utf-8")).hexdigest()[:20]
    cache = os.path.join(cache_root(), sig)
    if fresh:
        shutil.rmtree(cache, ignore_errors=True)
    os.makedirs(cache, exist_ok=True)
    os.utime(cache, None)
    emit("workdirs", cache=cache)  # 연결 프로그램이 중단할 때 지울 수 있게 알린다
    for p in glob.glob(os.path.join(cache, "*.part")):  # 끊길 때 쓰던 반쪽 파일은 버린다
        os.remove(p)
    initp = os.path.join(cache, "init.seg")
    segp = [os.path.join(cache, "%05d.seg" % i) for i in range(len(segs))]

    def have_file(p):
        return os.path.exists(p) and os.path.getsize(p) > 0

    todo = [i for i in range(len(segs)) if not have_file(segp[i])]
    skipped = len(segs) - len(todo)
    if skipped:
        say("  이어받기: 이미 받은 조각 %d/%d개는 건너뛰어요" % (skipped, len(segs)))
        emit("resume", skipped=skipped, total=len(segs))

    def get(u, path):
        data = fetch(session, u)
        part = path + ".part"
        with open(part, "wb") as f:
            f.write(data)
        os.replace(part, path)  # 다 받은 조각만 이름이 붙는다
        return len(data)

    try:
        if pl["init"] and not have_file(initp):
            get(pl["init"], initp)
        nbytes = 0
        fresh_n = 0
        t0 = time.time()
        last = 0.0
        with cf.ThreadPoolExecutor(workers) as ex:
            futs = [ex.submit(get, segs[i], segp[i]) for i in todo]
            try:
                for fu in cf.as_completed(futs):
                    nbytes += fu.result()
                    fresh_n += 1
                    now = time.time()
                    if now - last >= 1.0 or fresh_n == len(todo):
                        last = now
                        el = max(now - t0, 0.001)
                        eta = int((len(todo) - fresh_n) * el / fresh_n)
                        say("  조각 %d/%d · %.1fMB · %.1fMB/s · 남은 시간 약 %d분 %d초" % (skipped + fresh_n, len(segs), nbytes / 1048576, nbytes / 1048576 / el, eta // 60, eta % 60))
                        emit("progress", done=skipped + fresh_n, total=len(segs), mb=round(nbytes / 1048576, 1), mbps=round(nbytes / 1048576 / el, 2), eta=eta)
            except BaseException:
                ex.shutdown(wait=False, cancel_futures=True)
                raise
    except BaseException:
        got = sum(1 for p in segp if have_file(p))
        say("  받은 조각 %d/%d개는 보관했어요. 같은 명령을 다시 실행하면 이어서 받아요" % (got, len(segs)))
        raise
    out = os.path.join(tmpdir, "stream.bin")
    with open(out, "wb") as f:
        for p in ([initp] if pl["init"] else []) + segp:
            with open(p, "rb") as src:
                shutil.copyfileobj(src, f)
    return out, cache


def strip_query(u):
    return (u or "").split("?")[0]


def cache_root():
    base = os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(base, "audio_downloader", "cache")


def clean_old_cache(days=7):
    """오래된 이어받기 보관 폴더를 지운다"""
    root = cache_root()
    if not os.path.isdir(root):
        return
    limit = time.time() - days * 86400
    for d in os.listdir(root):
        p = os.path.join(root, d)
        try:
            if os.path.isdir(p) and os.path.getmtime(p) < limit:
                shutil.rmtree(p, ignore_errors=True)
        except OSError:
            pass


def download_dash(session, url, tmpdir, referer=""):
    """DASH(.mpd)는 조각을 하나씩 받지 않고 ffmpeg에게 통째로 맡긴다. 반환: 합쳐진 파일 경로.
    ffmpeg가 .mpd를 읽고 조각을 받아 matroska(.mka) 하나로 합친다. 음성은 다시 인코딩하지 않는다."""
    ff = get_ffmpeg()
    out = os.path.join(tmpdir, "dash.mka")
    headers = ""
    if referer:
        headers = "Referer: %s\r\n" % referer
        u = urlparse(referer)
        if u.scheme and u.netloc:  # m3u8과 같이 Origin도 확인하는 사이트가 있다
            headers += "Origin: %s://%s\r\n" % (u.scheme, u.netloc)
    def go(extra):
        args = ["-headers", headers] if headers else []
        return run_ff(ff, args + ["-i", url] + extra + [out])
    ok, err = go(["-vn", "-c:a", "copy"])
    if not ok:  # 합칠 수 없는 코덱이면 형식만 바꿔 다시 시도한다
        ok, err = go(["-vn"])
    if not ok or not os.path.exists(out):
        low = (err or "").lower()
        if "403" in low or "forbidden" in low:
            raise DlError("받지 못했어요 (DASH): HTTP 403 (mpd)")
        line = [l for l in (err or "").splitlines() if l.strip()]
        raise DlError("받지 못했어요 (DASH): " + (line[-1][:200] if line else "알 수 없는 오류"))
    say("  DASH: ffmpeg로 조각을 받아 합쳤어요")
    return out


def ext_from_content_type(ct):
    """Content-Type -> 음성 확장자. 모르면 "" (확장자가 없는 주소를 받을 때 쓴다)"""
    ct = (ct or "").split(";")[0].strip().lower()
    if not ct:
        return ""
    if "mpegurl" in ct:
        return "m3u8"
    if "dash+xml" in ct:
        return "mpd"
    if "mp3" in ct or "mpeg" in ct:  # audio/mpeg, audio/mp3
        return "mp3"
    if "mp4" in ct or "m4a" in ct:
        return "m4a"
    if "aac" in ct:
        return "aac"
    for ext in ("wav", "flac", "opus", "ogg"):
        if ext in ct:
            return ext
    if ct.startswith("audio/"):
        return "m4a"  # 종류를 모르는 audio/* : ffmpeg가 형식을 알아서 읽는다
    return ""


def looks_like_mpd(first):
    head = (first or b"")[:4096].lstrip()
    return head.startswith(b"<?xml") or head.startswith(b"<MPD")


def download_direct(session, url, first, resp, tmpdir, ext=""):
    """직접 파일 주소를 받는다. ext를 안 주면 주소의 확장자를 쓴다 (없으면 받은 Content-Type으로 정한다)"""
    if not ext:
        ext = os.path.splitext(urlparse(url).path)[1].lstrip(".").lower()
    if ext not in AUDIO_EXT:
        ext = ext_from_content_type(resp.headers.get("Content-Type"))
    if ext not in AUDIO_EXT:
        raise DlError("음성 파일 주소가 아니에요 (허용: %s)" % ", ".join(sorted(AUDIO_EXT)))
    out = os.path.join(tmpdir, "direct." + ext)
    got = 0
    want = resp.headers.get("Content-Length")
    total = int(want) if want and want.isdigit() else 0
    t0 = time.time()
    last = 0.0
    with open(out, "wb") as f:
        f.write(first)
        got += len(first)
        try:
            for chunk in resp.iter_content(1 << 20):
                f.write(chunk)
                got += len(chunk)
                now = time.time()
                if now - last >= 1.0:  # 1초에 한 번 진행 상황을 보여 준다 (안 보이면 멈춘 줄 안다)
                    last = now
                    mb = got / 1048576
                    mbps = mb / max(now - t0, 0.001)
                    eta = int((total - got) / (mbps * 1048576)) if total and mbps > 0 else 0
                    say("  %.1fMB%s · %.1fMB/s%s" % (mb, " / %.1fMB" % (total / 1048576) if total else "", mbps, " · 남은 시간 약 %d분 %d초" % (eta // 60, eta % 60) if total else ""))
                    emit("progress", direct=True, done=got, total=total, mb=round(mb, 1), mbps=round(mbps, 2), eta=eta)
        except requests.RequestException as e:
            raise DlError("받는 중 연결이 끊겼어요: %s" % e)
    if want and want.isdigit() and not resp.headers.get("Content-Encoding") and got != int(want):
        raise DlError("받은 크기가 달라요 (%d / %s)" % (got, want))
    return out


def download(session, url, tmpdir, workers=12, fresh=False, referer=""):
    """주소 하나 -> (합쳐진 원본 파일 경로, 이어받기 보관 폴더 또는 None)"""
    if urlparse(url).scheme not in ("http", "https"):
        raise DlError("http:// 또는 https:// 주소만 받을 수 있어요", 2)
    path_ext = os.path.splitext(urlparse(url).path)[1].lstrip(".").lower()
    if path_ext == "mpd":  # DASH는 조각 받기를 직접 하지 않고 ffmpeg에게 맡긴다
        return download_dash(session, url, tmpdir, referer), None
    if path_ext == "m3u8":
        return download_hls(session, url, fetch(session, url).decode("utf-8", "replace"), tmpdir, workers, fresh)
    try:
        r = session.get(url, stream=True, timeout=30)
    except requests.RequestException as e:
        raise DlError("연결하지 못했어요: %s" % e)
    if r.status_code not in (200, 206):
        raise DlError("HTTP %d" % r.status_code)
    ct_ext = ext_from_content_type(r.headers.get("Content-Type"))
    if ct_ext == "mpd":  # 확장자가 없어도 Content-Type이 DASH면 그쪽으로
        r.close()
        return download_dash(session, url, tmpdir, referer), None
    it = r.iter_content(8192)
    first = next(it, b"")
    if first.startswith(b"#EXTM3U"):
        text = first + b"".join(itertools.islice(it, 256))
        return download_hls(session, url, text.decode("utf-8", "replace"), tmpdir, workers, fresh)
    if looks_like_mpd(first):  # 주소에 확장자가 없고 본문이 MPD XML인 경우
        text = first + b"".join(itertools.islice(it, 256))
        if b"<MPD" in text or b"<mpd" in text.lower():
            r.close()
            return download_dash(session, url, tmpdir, referer), None
    # it은 이미 한 덩어리를 읽었으니, 나머지는 download_direct가 이어서 읽는다
    return download_direct(session, url, first, r, tmpdir, ct_ext), None


# ---------- ffmpeg ----------
def get_ffmpeg():
    try:
        import imageio_ffmpeg

        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        pass
    p = shutil.which("ffmpeg")
    if p:
        return p
    raise DlError("ffmpeg를 찾지 못했어요. pip install imageio-ffmpeg 를 먼저 실행하세요")


def probe_detail(ff, path):
    """길이(초), 오디오 코덱, 음질(kbps)을 ffmpeg -i 1회 실행으로 함께 읽는다"""
    r = subprocess.run([ff, "-hide_banner", "-i", path], capture_output=True, text=True, encoding="utf-8", errors="replace", creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    txt = r.stderr
    m = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", txt)
    dur = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3)) if m else 0.0
    c = re.search(r"Audio:\s*([A-Za-z0-9_]+)", txt)
    codec = c.group(1).lower() if c else ""
    km = re.search(r"Audio:[^\n]*?(\d+)\s*kb/s", txt) or re.search(r"bitrate:\s*(\d+)\s*kb/s", txt)
    if km:
        kbps = int(km.group(1))
    else:
        try:
            kbps = int(os.path.getsize(path) * 8 / dur / 1000) if dur else 0
        except OSError:
            kbps = 0
    return dur, codec, kbps


def probe(ff, path):
    dur, codec, _ = probe_detail(ff, path)
    return dur, codec


MP3_STEPS = (64, 96, 128, 160, 192, 224, 256, 320)  # 만들 mp3 음질 단계(kbps)


def audio_kbps(ff, path, dur=None):
    """원본 소리의 음질(kbps). 소리 줄에 적힌 값 → 파일 전체 값 → 파일 크기÷길이 순으로 찾고, 알 수 없으면 0"""
    d, _, kbps = probe_detail(ff, path)
    if kbps:
        return kbps
    if dur:
        try:
            return int(os.path.getsize(path) * 8 / dur / 1000)
        except OSError:
            return 0
    return 0


def mp3_target(src_kbps, cap):
    """원본 음질에 맞는 mp3 음질. cap은 올릴 수 있는 최대치(패널의 음질). 원본이 193이면 192, 128이면 128 (올려 봐야 용량만 커진다)"""
    if not cap:
        return 0
    if not src_kbps:
        return cap  # 원본 음질을 모르면 지정한 값 그대로
    for s in MP3_STEPS:
        if s >= src_kbps * 0.95:
            return min(s, cap)
    return cap


def run_ff(ff, args, on_proc=None):
    """ffmpeg를 돌린다. on_proc를 주면 시작한 프로세스를 넘겨 준다 (밖에서 강제로 끝낼 수 있게)"""
    # stdin을 막는다: 연결 프로그램은 크롬과 stdin으로 대화하는데, ffmpeg가 그걸 같이 읽으면 취소 같은 메시지를 가로챈다
    p = subprocess.Popen([ff, "-nostdin", "-hide_banner", "-loglevel", "error", "-y"] + args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace", creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if on_proc:
        on_proc(p)
    _, err = p.communicate()
    return p.returncode == 0, (err or "").strip()


def export(ff, src, out, start=None, dur=None, mp3_kbps=None, title=None, on_proc=None):
    """원본(src)의 일부(또는 전체)를 out으로 저장. mp3_kbps가 없으면 재인코딩 없이 복사"""
    pre = []
    if start is not None:
        pre += ["-ss", "%.3f" % start]
    pre += ["-i", src]
    if dur is not None:
        pre += ["-t", "%.3f" % dur]
    pre += ["-vn", "-map_metadata", "-1"]
    if title:
        pre += ["-metadata", "title=" + title]
    codec = ["-c:a", "libmp3lame", "-b:a", "%dk" % mp3_kbps] if mp3_kbps else ["-c:a", "copy"]
    ok, err = run_ff(ff, pre + codec + [out], on_proc)
    if not ok and not mp3_kbps:  # ts 안의 AAC는 변환 필터가 필요할 때가 있다
        ok, err = run_ff(ff, pre + codec + ["-bsf:a", "aac_adtstoasc", out], on_proc)
    if not ok:
        if os.path.exists(out):  # 중단·실패로 반쪽만 만들어진 파일은 남기지 않는다
            try:
                os.remove(out)
            except OSError:
                pass
        raise DlError("ffmpeg 오류: " + err[-300:])


def export_atomic(ff, src, dest, start=None, dur=None, mp3_kbps=None, title=None, on_proc=None, tmpdir=None):
    """export와 같지만 반쪽 파일이 '최종 저장 경로'에 생기지 않게 한다.
    같은 폴더 안의 임시 이름(.adl_part…)에 만든 뒤 다 되면 최종 이름으로 바꾼다(os.replace).
    중단([중단]·패널 닫기)이나 오류로 ffmpeg가 중간에 죽으면 임시 파일을 지우고 예외를 올린다."""
    folder = os.path.dirname(os.path.abspath(dest))
    tmp = os.path.join(folder, ".adl_part_%d_%d%s" % (os.getpid(), next(_part_seq), os.path.splitext(dest)[1]))
    try:
        export(ff, src, tmp, start, dur, mp3_kbps, title, on_proc)
        os.replace(tmp, dest)  # 같은 폴더라서 순간 이동이다 (다 되기 전에는 최종 이름이 안 생긴다)
        return dest
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


_part_seq = itertools.count(1)


# ---------- Defender 검사 ----------
# ---------- 완료 팝업 ----------
def notify(title, msg, folder=None):
    """Windows 창으로 알린다. folder를 주면 '폴더를 열까요?'(예/아니오)를 묻는다"""
    if os.name != "nt":
        return
    try:
        import ctypes

        flags = 0x40000 | 0x10000  # 맨 앞에 표시
        flags |= (0x4 | 0x40) if folder else 0x10  # 예/아니오+정보 아이콘 | 확인+오류 아이콘
        if ctypes.windll.user32.MessageBoxW(0, msg, title, flags) == 6 and folder:
            os.startfile(folder)
    except Exception:
        pass


_MPCMD_CACHE = None


def find_mpcmdrun():
    global _MPCMD_CACHE
    if _MPCMD_CACHE is not None:
        if not _MPCMD_CACHE or os.path.exists(_MPCMD_CACHE):
            return _MPCMD_CACHE
    cands = glob.glob(r"C:\ProgramData\Microsoft\Windows Defender\Platform\*\MpCmdRun.exe")
    cands.sort()
    if cands:
        _MPCMD_CACHE = cands[-1]
        return _MPCMD_CACHE
    p = r"C:\Program Files\Windows Defender\MpCmdRun.exe"
    _MPCMD_CACHE = p if os.path.exists(p) else ""
    return _MPCMD_CACHE


def defender_scan(path):
    """저장한 파일 하나를 Defender로 검사. 반환: 'clean' | 'threat' | 'unavailable'"""
    exe = find_mpcmdrun()
    if not exe or os.name != "nt" or not os.path.exists(path):
        return "unavailable"
    try:
        r = subprocess.run([exe, "-Scan", "-ScanType", "3", "-File", path], capture_output=True, text=True, errors="replace", timeout=600, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except Exception:
        return "unavailable"
    # 종료 코드는 위협을 발견해도 0이라서 믿을 수 없다. 출력 문장("found 1 threats" / "found no threats")으로 판단한다
    # (2026-10-15 시험: EICAR 검사가 종료 코드 0이었고 출력에 "found 1 threats"가 있었다)
    out = r.stdout or ""
    m = re.search(r"found\s+(\d+)\s+threats?", out, re.I)
    if m and int(m.group(1)) > 0:
        return "threat"
    if not os.path.exists(path):  # 검사 중에 Defender가 파일을 지웠다(격리)
        return "threat"
    if re.search(r"found\s+no\s+threats?", out, re.I) and r.returncode == 0:
        return "clean"
    return "unavailable"


_ORIG_DEFENDER_SCAN = defender_scan


def defender_scan_many(paths, folder=None, stop_fn=None):
    """여러 파일을 검사한다. 공통 폴더 1회 스캔으로 이상 없음이면 끝내고, 아니면 개별 스캔으로 가린다."""
    if not paths:
        return []
    if len(paths) >= 2 and folder and os.path.isdir(folder) and defender_scan is _ORIG_DEFENDER_SCAN:
        try:
            abs_dir = os.path.normcase(os.path.abspath(folder))
            if all(os.path.normcase(os.path.abspath(p)).startswith(abs_dir + os.sep) for p in paths):
                if defender_scan(folder) == "clean" and all(os.path.exists(p) for p in paths):
                    return ["clean"] * len(paths)
        except Exception:
            pass
    out = []
    for p in paths:
        if stop_fn and stop_fn():
            break
        out.append(defender_scan(p))
    return out


# ---------- 전체 흐름 ----------
# -o를 안 줬을 때 저장할 폴더 (사용자 요청 2026-10-15, 2026-11-01 자막필요로 바꿈: 그 폴더의 watch .ps1이 자막 정리·번역필요 이동을 한다). 이 폴더가 없으면 다운로드 폴더를 쓴다
PREFERRED_OUTDIR = os.path.join(os.path.expanduser("~"), "Desktop", "자작", "자막필요")


def default_outdir():
    if os.path.isdir(PREFERRED_OUTDIR):
        return PREFERRED_OUTDIR
    return os.path.join(os.path.expanduser("~"), "Downloads")


def adopt_file(src, outdir, folder, name, no_scan=False, expect_size=0, mp3=0):
    """크롬이 대신 받은 음성 파일 하나를 검사하고 저장 폴더로 옮긴다 (통신사가 파이썬 접속만 막을 때의 대체 경로).
    위협이면 옮기지 않고 그 자리에 둔 채 오류로 끝낸다. mp3(상한 kbps)를 주면 mp3가 아닌 소리는 검사한 뒤 원본 음질에 맞춰 mp3로 바꿔 옮긴다.
    반환: (옮긴 경로, 검사 결과)"""
    src = os.path.abspath(src)
    ext = os.path.splitext(src)[1].lstrip(".").lower()
    if ext not in AUDIO_EXT:
        raise DlError("음성 파일이 아니라서 옮기지 않아요 (허용: %s)" % ", ".join(sorted(AUDIO_EXT)))
    if os.path.islink(src) or not os.path.isfile(src):
        raise DlError("받은 파일을 찾지 못했어요: " + src)
    if time.time() - os.path.getmtime(src) > 3600:
        raise DlError("방금 받은 파일이 아니라서 옮기지 않아요: " + src)  # 아무 오래된 파일이나 옮기지 못하게
    if expect_size and os.path.getsize(src) != expect_size:
        raise DlError("받은 크기가 달라요 (%d / %d)" % (os.path.getsize(src), expect_size))
    scan = "skipped"
    if not no_scan:
        res = defender_scan(src)
        if res == "threat":
            raise DlError("Defender가 위협을 발견했어요. 받은 파일을 열지 마세요: " + src, 4)
        scan = "clean" if res == "clean" else "unavailable"
    if mp3 and ext != "mp3":
        # 검사를 통과한 파일만 ffmpeg로 변환한다. 변환이 끝나면 크롬이 받은 원본은 지운다(어차피 옮기려던 파일이다)
        ff = get_ffmpeg()
        kbps = mp3_target(audio_kbps(ff, src), mp3)
        conv = os.path.splitext(src)[0] + ".adl.mp3"
        try:
            export(ff, src, conv, mp3_kbps=kbps)
        except DlError:
            if os.path.exists(conv):
                os.remove(conv)
            raise
        os.remove(src)
        src, ext = conv, "mp3"
    base = os.path.abspath(outdir or default_outdir())
    if folder:
        base = os.path.join(base, sanitize_name(folder))
    os.makedirs(base, exist_ok=True)
    dest = unique_path(os.path.join(base, sanitize_name(name or name_from_url(src)) + "." + ext))
    shutil.move(src, dest)
    parent = os.path.dirname(src)
    if folder and os.path.basename(parent) == sanitize_name(folder) and os.path.normcase(parent) != os.path.normcase(base):
        try:
            os.rmdir(parent)  # 크롬이 만든 빈 폴더만 치운다 (비어 있지 않으면 그대로 둔다)
        except OSError:
            pass
    return dest, scan


def convert_in_place(src, out_name, mp3=320, no_scan=False, on_proc=None):
    """ZIP 골라 받기가 저장 폴더에 쓴 파일(소리 또는 영상) 하나를 검사하고 같은 폴더의 mp3로 바꾼다. 바꾼 뒤 원본은 지운다.
    out_name: 만들 mp3의 파일 이름(폴더 없이, 같은 이름이 있으면 " (2)"를 붙인다). mp3: 올릴 수 있는 최대 음질(kbps).
    위협이면 아무것도 바꾸지 않고 오류로 끝낸다. 반환: (mp3 경로, 검사 결과, 만든 음질)"""
    src = os.path.abspath(src)
    ext = os.path.splitext(src)[1].lstrip(".").lower()
    if ext not in CONVERT_EXT:
        raise DlError("소리나 영상 파일이 아니라서 바꾸지 않아요: " + os.path.basename(src))
    if os.path.islink(src) or not os.path.isfile(src):
        raise DlError("바꿀 파일을 찾지 못했어요: " + src)
    if time.time() - os.path.getmtime(src) > 3600:
        raise DlError("방금 받은 파일이 아니라서 바꾸지 않아요: " + src)  # 아무 오래된 파일이나 바꾸지 못하게
    if not out_name or out_name != os.path.basename(out_name) or not out_name.lower().endswith(".mp3"):
        raise DlError("저장 이름이 올바르지 않아요: " + str(out_name))
    scan = "skipped"
    if not no_scan:
        res = defender_scan(src)
        if res == "threat":
            raise DlError("Defender가 위협을 발견했어요. 받은 파일을 열지 마세요: " + src, 4)
        scan = "clean" if res == "clean" else "unavailable"
    ff = get_ffmpeg()
    dur, codec, src_kbps = probe_detail(ff, src)
    if not codec:
        raise DlError("소리가 들어 있지 않은 파일이에요")
    kbps = mp3_target(src_kbps, mp3 or 320)
    conv = os.path.splitext(src)[0] + ".zpconv.mp3"
    try:
        export(ff, src, conv, mp3_kbps=kbps, on_proc=on_proc)
    except DlError:
        if os.path.exists(conv):
            os.remove(conv)
        raise
    dest = unique_path(os.path.join(os.path.dirname(src), out_name))
    shutil.move(conv, dest)
    os.remove(src)
    return dest, scan, kbps


def run(args):
    outdir = os.path.abspath(args.o or default_outdir())
    os.makedirs(outdir, exist_ok=True)
    tracks = None
    if args.tracks:
        tracks = load_tracks(args.tracks)
        if not tracks:
            raise DlError("시간표에서 '00:00:00 제목' 줄을 찾지 못했어요", 2)
        if all(t["skip"] for t in tracks):
            raise DlError("저장할 곡이 하나도 선택되지 않았어요", 2)
    name = sanitize_name(args.name) if args.name else name_from_url(args.url)
    base = outdir  # 저장 위치. --folder가 있으면 그 안의 하위 폴더
    if args.folder:
        base = os.path.join(outdir, sanitize_name(args.folder))  # 폴더는 저장할 때 만든다 (받기에 실패하면 빈 폴더가 남지 않게)
    ff = get_ffmpeg()
    session = make_session(args.referer)
    tmp = tempfile.mkdtemp(prefix=".adl_", dir=outdir)
    emit("workdirs", tmp=tmp)  # 강제로 끊기면 finally가 안 돌아서, 연결 프로그램이 대신 지울 수 있게 알린다
    saved = []
    cache = None
    made_folders = []  # 이번에 우리가 만든 폴더. 첫 곡 저장 전에 실패하면 지워서 빈 폴더가 안 남게 한다
    scan_dir = None

    def ensure_dir(p):
        if not os.path.isdir(p):
            os.makedirs(p, exist_ok=True)
            made_folders.append(p)

    try:
        say("[1/3] 받는 중…")
        emit("stage", n=1, of=3, text="받는 중")
        raw, cache = download(session, args.url, tmp, max(1, min(args.threads, 16)), args.fresh, args.referer or "")
        if cache:
            clean_old_cache()
        say("[2/3] 합치는 중…")
        emit("stage", n=2, of=3, text="합치는 중")
        dur, codec, _ = probe_detail(ff, raw)
        ext = CODEC_EXT.get(codec)
        if not ext:
            raise DlError("지원하지 않는 음성 형식이에요 (%s)" % (codec or "알 수 없음"))
        full = os.path.join(tmp, "full." + ext)
        export(ff, raw, full)
        dur, _, full_kbps = probe_detail(ff, full)
        # 이미 mp3면 다시 인코딩하지 않는다 (음질은 그대로고 용량만 커진다). m4a·wav는 원본 음질에 맞춰 mp3로 바꾼다 (--mp3 값은 상한)
        mp3 = 0 if ext == "mp3" or not args.mp3 else mp3_target(full_kbps, args.mp3)
        out_ext = "mp3" if mp3 else ext
        say("[3/3] 저장하는 중… (%s, %d분 %d초%s)" % (ext, dur // 60, dur % 60, ", mp3 %dkbps" % mp3 if mp3 else ""))
        emit("stage", n=3, of=3, text="자르고 저장하는 중" if tracks else "저장하는 중", seconds=round(dur))
        if tracks:
            if tracks[-1]["start"] >= dur:
                raise DlError("시간표의 %d초가 파일 길이(%d초)보다 길어요. 시간표를 확인하세요" % (tracks[-1]["start"], dur), 2)
            folder = base if args.folder else os.path.join(base, name)  # --folder가 있으면 트랙을 그 폴더에 바로 넣는다
            if not os.path.isdir(folder):
                scan_dir = folder
            todo = [i for i, t in enumerate(tracks) if not t["skip"]]
            for k, i in enumerate(todo):
                t = tracks[i]
                end = tracks[i + 1]["start"] if i + 1 < len(tracks) else dur  # 건너뛴 곡도 다음 곡의 경계로는 쓴다
                label = sanitize_name(t["label"] if t["label"] else "%02d %s" % (i + 1, t["title"] or "Track%02d" % (i + 1)))
                ensure_dir(folder)  # 실제로 저장하는 순간에 만든다
                path = unique_path(os.path.join(folder, label + "." + out_ext))
                export_atomic(ff, full, path, start=t["start"], dur=end - t["start"], mp3_kbps=mp3, title=t["title"] or None)
                saved.append(path)
                say("  저장: " + os.path.basename(path))
                emit("saved", path=path, n=k + 1, of=len(todo))
            if args.keep_full:
                ensure_dir(base)
                path = unique_path(os.path.join(base, name + "." + ext))
                shutil.move(full, path)
                saved.append(path)
                scan_dir = None  # keep_full은 상위 폴더에도 저장하므로 개별 스캔
        else:
            ensure_dir(base)
            path = unique_path(os.path.join(base, name + "." + out_ext))
            if mp3:
                export_atomic(ff, full, path, mp3_kbps=mp3)
            else:
                shutil.move(full, path)
            saved.append(path)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
        if not saved:  # 아무것도 저장하지 못했으면 이번에 만든 빈 폴더를 치운다
            for p in reversed(made_folders):
                try:
                    os.rmdir(p)
                except OSError:
                    pass
    if cache:  # 끝까지 저장했으니 이어받기용 보관 조각은 더 필요 없다 (실패하면 여기까지 오지 않아 보관된다)
        shutil.rmtree(cache, ignore_errors=True)
    scan = "skipped"
    if not args.no_scan:
        say("바이러스 검사 중… (Windows Defender)")
        emit("stage", n=4, of=4, text="바이러스 검사")
        res = defender_scan_many(saved, folder=scan_dir)
        if "threat" in res:
            raise DlError("Defender가 위협을 발견했어요. 받은 파일을 열지 마세요: " + os.path.dirname(saved[0]), 4)
        if "unavailable" in res:
            say("  검사하지 못했어요 (Defender를 찾지 못함). 파일은 저장됐어요")
            scan = "unavailable"
        else:
            say("  이상 없음")
            scan = "clean"
    say("완료: %d개 저장 -> %s" % (len(saved), os.path.dirname(saved[0])))
    emit("done", saved=saved, folder=os.path.dirname(saved[0]), scan=scan)
    return saved


def main(argv=None):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    ap = argparse.ArgumentParser(description="m3u8/음성 주소를 받아 파일 하나로 저장 (선택: 시간표로 자르기)")
    ap.add_argument("url")
    ap.add_argument("--referer")
    ap.add_argument("-o", metavar="폴더")
    ap.add_argument("--name", help="저장할 파일 이름 (확장자 빼고)")
    ap.add_argument("--folder", metavar="폴더이름", help="저장 폴더(-o) 안에 이 이름의 하위 폴더를 만들어 그 안에 저장")
    ap.add_argument("--tracks", metavar="시간표.txt")
    ap.add_argument("--keep-full", action="store_true", help="자른 뒤에도 합친 전체 파일을 남긴다")
    ap.add_argument("--mp3", type=int, metavar="KBPS", help="mp3로 변환해 저장 (예: 192)")
    ap.add_argument("--no-scan", action="store_true", help="저장 후 Defender 검사를 끈다")
    ap.add_argument("--no-popup", action="store_true", help="끝났을 때 알림 창을 띄우지 않는다")
    ap.add_argument("--fresh", action="store_true", help="이어받지 않고 처음부터 다시 받는다 (보관된 조각을 지운다)")
    ap.add_argument("--threads", type=int, default=12, metavar="N", help="동시에 받는 조각 수 (기본 12, 최대 16)")
    ap.add_argument("--events", action="store_true", help="수집기 패널용: 진행 상황을 '@@EVT {json}' 줄로도 출력한다")
    args = ap.parse_args(argv)
    global EVENTS
    EVENTS = bool(args.events)
    try:
        saved = run(args)
        if not args.no_popup:
            notify("받기 완료", "%d개 저장했어요.\n\n%s\n\n폴더를 열까요?" % (len(saved), os.path.dirname(saved[0])), os.path.dirname(saved[0]))
    except DlError as e:
        print("오류: %s" % e, file=sys.stderr, flush=True)
        emit("error", message=str(e), code=e.code, http=403 if "HTTP 403" in str(e) else 0, referer=bool(args.referer))
        if not args.no_popup:
            notify("받기 실패", str(e))
        if "HTTP 403" in str(e):
            if not args.referer:
                print("  사이트가 접근을 막았어요. 수집기 설정(⚙)에서 '403 오류가 나면 켜기'를 체크하고, 사이트 페이지를 보는 상태에서 명령어를 다시 복사해 보세요. (--referer)", file=sys.stderr, flush=True)
            else:
                print("  출처(Referer)를 보냈는데도 막혔어요. 사이트가 로그인 정보나 시간이 지나면 만료되는 주소를 쓰는 것일 수 있어요. 사이트 페이지를 새로고침해서 재생한 뒤 명령어를 다시 복사해 보세요.", file=sys.stderr, flush=True)
        return e.code
    except KeyboardInterrupt:
        print("중단했어요", file=sys.stderr)
        emit("error", message="중단했어요", code=130, http=0, referer=bool(args.referer))
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())
