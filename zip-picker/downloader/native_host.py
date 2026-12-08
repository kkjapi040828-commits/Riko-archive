#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
native_host.py - 오디오 수집기(크롬 확장)와 audio_downloader.py를 이어 주는 연결 프로그램 (네이티브 메시징)

크롬이 이 프로그램을 직접 실행하고, 서로 "4바이트 길이 + JSON" 글자로 주고받는다.
확장 -> 연결 프로그램:  hello / start / cancel / open / finish(크롬이 받은 음성 파일을 검사하고 저장 폴더로 옮김)
연결 프로그램 -> 확장:  hello / event(진행 알림) / log / exit / opened / finished / error
(finish에 mp3(상한 kbps)를 주면 mp3가 아닌 소리는 검사 뒤 원본 음질에 맞춰 mp3로 바꿔 옮긴다)

안전 규칙 (임의의 명령은 절대 실행하지 않는다)
- 실행하는 것은 audio_downloader.py 하나뿐이고, 인자는 목록으로만 넘긴다 (shell 없음)
- 주소는 http/https만, 폴더 이름·파일 이름은 도구가 다시 한 번 정리한다
- "폴더 열기"는 이 프로그램이 직접 알려 준 저장 폴더만 연다
"""
import json
import os
import time
import struct
import subprocess
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(HERE, "audio_downloader.py")
sys.dont_write_bytecode = True  # 저장소 안에 __pycache__를 남기지 않는다(자동 동기화가 올린다)
sys.path.insert(0, HERE)
VERSION = 1
MAX_TRACKS = 500
MP3_OK = (0, 96, 128, 160, 192, 256, 320)

lock = threading.Lock()
state_lock = threading.Lock()
state = {"proc": None, "id": None, "tmp": None, "cancelled": False, "closing": False}
open_ok = set()  # 열어도 되는 폴더 (도구가 "done"으로 알려 준 것만)


# ---------- 크롬과 주고받기 ----------
def read_msg(stream=None):
    stream = stream or sys.stdin.buffer
    head = stream.read(4)
    if len(head) < 4:
        return None
    n = struct.unpack("<I", head)[0]
    if n > 1024 * 1024:
        raise ValueError("메시지가 너무 커요")
    data = stream.read(n)
    if len(data) < n:
        return None
    return json.loads(data.decode("utf-8"))


def send(obj, stream=None):
    stream = stream or sys.stdout.buffer
    data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    with lock:
        stream.write(struct.pack("<I", len(data)))
        stream.write(data)
        stream.flush()


# ---------- 요청 검사 ----------
def check_start(m):
    """start 메시지를 검사해서 도구에 넘길 인자 목록과 시간표 JSON을 돌려준다. 문제가 있으면 ValueError"""
    url = str(m.get("url") or "")
    if not (url.startswith("http://") or url.startswith("https://")):
        raise ValueError("주소가 http:// 또는 https:// 로 시작해야 해요")
    args = [url]
    ref = str(m.get("referer") or "")
    if ref:
        if not (ref.startswith("http://") or ref.startswith("https://")):
            raise ValueError("출처 주소가 올바르지 않아요")
        args += ["--referer", ref]
    outdir = str(m.get("outdir") or "")
    if outdir:
        if not os.path.isabs(outdir):
            raise ValueError("저장 위치는 C:\\...처럼 전체 경로여야 해요")
        args += ["-o", outdir]
    folder = str(m.get("folder") or "")[:200]
    if folder:
        args += ["--folder", folder]
    name = str(m.get("name") or "")[:200]
    if name:
        args += ["--name", name]
    mp3 = int(m.get("mp3") or 0)
    if mp3 not in MP3_OK:
        raise ValueError("MP3 음질 값이 올바르지 않아요")
    if mp3:
        args += ["--mp3", str(mp3)]
    threads = max(1, min(int(m.get("threads") or 12), 16))
    args += ["--threads", str(threads)]
    if m.get("keepFull"):
        args.append("--keep-full")
    if m.get("fresh"):
        args.append("--fresh")
    if m.get("noScan"):
        args.append("--no-scan")
    tracks = m.get("tracks")
    tracks_json = None
    if tracks:
        if not isinstance(tracks, list) or len(tracks) > MAX_TRACKS:
            raise ValueError("시간표가 너무 길거나 모양이 달라요")
        clean = []
        for t in tracks:
            if not isinstance(t, dict):
                raise ValueError("시간표 모양이 달라요")
            start = float(t.get("start"))
            if start < 0 or start > 24 * 3600:
                raise ValueError("시간표의 시각이 올바르지 않아요")
            clean.append({"start": start, "label": str(t.get("label") or "")[:200], "title": str(t.get("title") or "")[:200], "skip": bool(t.get("skip"))})
        tracks_json = json.dumps(clean, ensure_ascii=False)
    return args, tracks_json


# ---------- 도구 실행 ----------
def kill_tree(proc):
    """받기 프로세스와 그 자식(ffmpeg)을 끝낸다.
    taskkill을 먼저 쓰고, 막히면(권한·정책) proc.kill()로 확실히 끝낸다 (전엔 try에서 조용히 실패해 안 멈췄다)"""
    try:
        if os.name == "nt":
            r = subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            if r.returncode == 0:
                return
    except Exception:
        pass
    try:
        proc.kill()  # taskkill이 안 되면 최소한 이 프로세스는 끝낸다
    except Exception:
        pass


def show_popup(title, msg, folder=None):
    """받기가 끝났거나 실패했을 때 윈도우 알림 창을 띄운다 (패널이 가려져 있어도 알 수 있게).
    folder를 주면 '폴더를 열까요?'(예/아니오). 창이 닫힐 때까지 기다리므로 별도 스레드에서 부른다"""
    log = os.environ.get("AUDIO_DL_POPUP_LOG")
    if log:  # 시험용: 창 대신 파일에 적는다
        with open(log, "a", encoding="utf-8") as f:
            f.write(json.dumps({"title": title, "msg": msg, "folder": folder}, ensure_ascii=False) + "\n")
        return
    try:
        import audio_downloader as ad

        ad.notify(title, msg, folder)
    except Exception:
        pass


def cache_root():
    base = os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(base, "audio_downloader", "cache")


def remove_work(work, cache):
    """강제로 끊은 받기가 남긴 임시 폴더(.adl_…)를 지운다. cache=True면 이어받기용 보관 조각도 지운다. 엉뚱한 폴더는 건드리지 않게 이름·위치를 확인한다"""
    import shutil

    tmp = work.get("tmp")
    if tmp and os.path.basename(tmp).startswith(".adl_"):
        shutil.rmtree(tmp, ignore_errors=True)
    c = work.get("cache")
    if cache and c:
        root = os.path.normcase(os.path.abspath(cache_root())) + os.sep
        if os.path.normcase(os.path.abspath(c)).startswith(root):
            shutil.rmtree(c, ignore_errors=True)


def pump(proc, jid, tmp, popup=True):
    """도구의 출력을 한 줄씩 읽어 확장으로 넘긴다. 끝나면 exit 메시지를 보내고, 알림 창을 띄운다"""
    done_ev = None
    err_ev = None
    work = {}
    try:
        for raw in iter(proc.stdout.readline, b""):
            line = raw.decode("utf-8", "replace").rstrip("\r\n")
            if line.startswith("@@EVT "):
                try:
                    ev = json.loads(line[6:])
                except ValueError:
                    continue
                if ev.get("event") == "done" and ev.get("folder"):
                    with state_lock:
                        open_ok.add(os.path.normcase(os.path.abspath(ev["folder"])))
                    done_ev = ev
                elif ev.get("event") == "error":
                    err_ev = ev
                elif ev.get("event") == "workdirs":
                    work.update({k: ev[k] for k in ("tmp", "cache") if ev.get(k)})
                    continue  # 연결 프로그램 안에서만 쓰는 알림이라 패널에는 보내지 않는다
                send({"type": "event", "id": jid, "event": ev})
            elif line:
                send({"type": "log", "id": jid, "line": line})
    except Exception as e:  # pragma: no cover
        send({"type": "log", "id": jid, "line": "연결 프로그램 오류: %s" % e})
    code = proc.wait()
    with state_lock:
        cancelled = state["cancelled"]
        closing = state["closing"]
        state.update(proc=None, id=None, cancelled=False)
    if cancelled or closing:
        remove_work(work, cache=cancelled)  # 중단하면 임시 폴더와 받은 조각을 지운다. 패널만 닫힌 경우는 조각을 남겨 이어받게 한다
    if tmp:
        try:
            import shutil

            shutil.rmtree(tmp, ignore_errors=True)
        except Exception:
            pass
    send({"type": "exit", "id": jid, "code": code, "cancelled": cancelled})
    if popup and not cancelled:
        if code == 0 and done_ev:
            n = len(done_ev.get("saved") or [])
            threading.Thread(target=show_popup, args=("받기 완료", "%d개 저장했어요.\n\n%s\n\n폴더를 열까요?" % (n, done_ev["folder"]), done_ev["folder"]), daemon=True).start()
        elif code != 0:
            msg = (err_ev or {}).get("message") or "받지 못했어요 (종료 번호 %s)" % code
            threading.Thread(target=show_popup, args=("받기 실패", msg), daemon=True).start()


def handle_start(m):
    jid = m.get("id")
    with state_lock:
        if state["proc"] is not None:
            send({"type": "error", "id": jid, "message": "이미 받는 중이에요"})
            return
    try:
        args, tracks_json = check_start(m)
    except (ValueError, TypeError) as e:
        send({"type": "error", "id": jid, "message": str(e)})
        return
    if not os.path.exists(TOOL):
        send({"type": "error", "id": jid, "message": "audio_downloader.py를 찾지 못했어요: " + TOOL})
        return
    tmp = None
    cmd = [sys.executable, "-u", TOOL] + args + ["--events", "--no-popup"]
    if tracks_json:
        tmp = tempfile.mkdtemp(prefix="adl_host_")
        tp = os.path.join(tmp, "tracks.json")
        with open(tp, "w", encoding="utf-8") as f:
            f.write(tracks_json)
        cmd += ["--tracks", tp]
    env = dict(os.environ, PYTHONIOENCODING="utf-8")
    try:
        proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except OSError as e:
        send({"type": "error", "id": jid, "message": "도구를 실행하지 못했어요: %s" % e})
        return
    with state_lock:
        state.update(proc=proc, id=jid, tmp=tmp, cancelled=False)
    send({"type": "started", "id": jid})
    threading.Thread(target=pump, args=(proc, jid, tmp, m.get("popup", True) is not False), daemon=True).start()


def handle_cancel(m):
    if handle_cancel_convert(m) or handle_cancel_scan(m):
        return
    with state_lock:
        proc = state["proc"]
        cur_id = state["id"]
        if proc is None:
            send({"type": "error", "id": m.get("id"), "message": "받는 중이 아니에요"})
            return
        # 요청 번호가 다르면 늦게 도착한 옛 작업의 취소다. 그대로 죽이면 지금 받는 다른 작업이 죽으므로 무시한다
        if m.get("id") is not None and cur_id is not None and m.get("id") != cur_id:
            send({"type": "error", "id": m.get("id"), "message": "이미 끝난 작업이에요"})
            return
        if proc.poll() is not None:  # 이미 끝난 프로세스면 취소로 뒤집지 않는다 (성공한 받기가 '중단'이 되면 안 됨)
            send({"type": "error", "id": m.get("id"), "message": "이미 끝난 작업이에요"})
            return
        state["cancelled"] = True
    kill_tree(proc)


def handle_open(m):
    path = os.path.normcase(os.path.abspath(str(m.get("path") or "")))
    with state_lock:
        allowed = path in open_ok
    if not allowed or not os.path.isdir(path):
        send({"type": "error", "id": m.get("id"), "message": "열 수 없는 폴더예요"})
        return
    if not os.environ.get("AUDIO_DL_NO_OPEN"):  # 시험에서는 탐색기를 띄우지 않는다
        try:
            os.startfile(path)
        except Exception as e:
            send({"type": "error", "id": m.get("id"), "message": "폴더를 열지 못했어요: %s" % e})
            return
    send({"type": "opened", "id": m.get("id")})


def finish_job(m):
    """크롬이 대신 받은 파일을 검사하고 저장 폴더로 옮긴다 (별도 스레드. 검사가 오래 걸릴 수 있어서)"""
    jid = m.get("id")
    import audio_downloader as ad

    try:
        outdir = str(m.get("outdir") or "")
        if outdir and not os.path.isabs(outdir):
            raise ValueError("저장 위치는 C:\\...처럼 전체 경로여야 해요")
        path = str(m.get("path") or "")
        if not os.path.isabs(path):
            raise ValueError("받은 파일의 전체 경로가 필요해요")
        mp3 = int(m.get("mp3") or 0)
        if mp3 not in MP3_OK:
            raise ValueError("MP3 음질 값이 올바르지 않아요")
        dest, scan = ad.adopt_file(path, outdir, str(m.get("folder") or "")[:200], str(m.get("name") or "")[:200], bool(m.get("noScan")), int(m.get("size") or 0), mp3)
    except (ValueError, TypeError, ad.DlError) as e:
        send({"type": "error", "id": jid, "message": str(e), "code": getattr(e, "code", 1)})
        return
    except Exception as e:  # pragma: no cover
        send({"type": "error", "id": jid, "message": "옮기지 못했어요: %s" % e})
        return
    folder = os.path.dirname(dest)
    with state_lock:
        open_ok.add(os.path.normcase(os.path.abspath(folder)))
    send({"type": "finished", "id": jid, "saved": dest, "folder": folder, "scan": scan})


def handle_finish(m):
    threading.Thread(target=finish_job, args=(m,), daemon=True).start()


def handle_hello(m):
    try:
        import audio_downloader as ad

        outdir = ad.default_outdir()
    except Exception:
        outdir = ""
    send({"type": "hello", "id": m.get("id"), "ok": True, "version": VERSION, "tool": os.path.exists(TOOL), "defaultOutdir": outdir, "python": sys.version.split()[0], "convRoot": conv_root()})


# ---------- ZIP 골라 받기용: 변환 폴더 고르기 / 저장 폴더 안의 파일을 mp3로 바꾸기 ----------
# 크롬은 사용자가 고른 폴더의 실제 경로를 알려주지 않는다. 그래서 윈도우 폴더 선택창으로 한 번 고르게 하고(pickdir),
# 변환은 그 폴더 안의 파일에만 한다. (이 폴더가 크롬에서 고른 저장 폴더와 같은지는 확장이 시험 파일로 확인한다 = exists)
def conf_path():
    base = os.environ.get("AUDIO_DL_CONF") or os.path.join(os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), ".cache"), "audio_downloader")
    return os.path.join(base, "zp_root.txt")


def conv_root():
    try:
        with open(conf_path(), encoding="utf-8") as f:
            p = f.read().strip()
    except OSError:
        return ""
    return p if p and os.path.isabs(p) and os.path.isdir(p) else ""


def ask_dir(initial):
    """윈도우 폴더 선택창. 고르지 않으면 "" (시험에서는 AUDIO_DL_PICK 값을 그대로 돌려준다)"""
    fake = os.environ.get("AUDIO_DL_PICK")
    if fake is not None:
        return fake
    import tkinter as tk
    from tkinter import filedialog

    r = tk.Tk()
    r.withdraw()
    r.attributes("-topmost", True)
    try:
        return filedialog.askdirectory(parent=r, initialdir=initial or None, mustexist=True, title="ZIP 골라 받기에서 고른 저장 폴더와 같은 폴더를 고르세요")
    finally:
        r.destroy()


def pick_job(m):
    jid = m.get("id")
    try:
        p = ask_dir(conv_root())
        if p:
            p = os.path.normpath(p)
            if not os.path.isabs(p) or not os.path.isdir(p):
                raise ValueError("폴더를 찾을 수 없어요")
            if os.path.dirname(p) == p:
                raise ValueError("드라이브 전체는 고를 수 없어요. 그 안의 폴더를 고르세요")
            os.makedirs(os.path.dirname(conf_path()), exist_ok=True)
            with open(conf_path(), "w", encoding="utf-8") as f:
                f.write(p)
    except Exception as e:
        send({"type": "error", "id": jid, "message": "폴더를 고르지 못했어요: %s" % e})
        return
    send({"type": "picked", "id": jid, "path": p, "convRoot": conv_root()})


def handle_pickdir(m):
    threading.Thread(target=pick_job, args=(m,), daemon=True).start()


def under_root(rel):
    """변환 폴더 안의 파일 경로로 바꾼다. 폴더 밖이거나 이상한 경로면 ValueError"""
    root = conv_root()
    if not root:
        raise ValueError("변환 폴더를 아직 고르지 않았어요")
    rel = str(rel or "")
    parts = rel.split("/")
    if not rel or rel.startswith("/") or ":" in rel or "\\" in rel or any(p in ("", ".", "..") for p in parts):
        raise ValueError("경로가 올바르지 않아요")
    real_root = os.path.realpath(root)
    real = os.path.realpath(os.path.join(root, *parts))
    if real == real_root or os.path.commonpath([real_root, real]) != real_root:
        raise ValueError("변환 폴더 밖이에요")
    return os.path.join(root, *parts)


def handle_exists(m):
    try:
        p = under_root(m.get("rel"))
    except ValueError as e:
        send({"type": "error", "id": m.get("id"), "message": str(e)})
        return
    send({"type": "exists", "id": m.get("id"), "exists": os.path.isfile(p)})


conv_state = {"proc": None, "id": None, "cancelled": False, "busy": False}


def convert_job(m):
    jid = m.get("id")
    import audio_downloader as ad

    def on_proc(p):
        with state_lock:
            conv_state["proc"] = p
            c = conv_state["cancelled"]
        if c:  # 검사·분석 중에 이미 취소가 왔으면 바로 끝낸다
            kill_tree(p)

    try:
        src = under_root(m.get("rel"))
        mp3 = int(m.get("mp3") or 0) or 320
        if mp3 not in MP3_OK:
            raise ValueError("MP3 음질 값이 올바르지 않아요")
        dest, scan, kbps = ad.convert_in_place(src, str(m.get("name") or ""), mp3, bool(m.get("noScan")), on_proc)
        root = os.path.realpath(conv_root())
        rel = os.path.relpath(os.path.realpath(dest), root).replace(os.sep, "/")
    except (ValueError, TypeError, ad.DlError) as e:
        with state_lock:
            cancelled = conv_state["cancelled"]
            conv_state.update(proc=None, id=None, cancelled=False, busy=False)
        if cancelled:
            send({"type": "cancelled", "id": jid})
        else:
            send({"type": "error", "id": jid, "message": str(e), "code": getattr(e, "code", 1)})
        return
    except Exception as e:  # pragma: no cover
        with state_lock:
            conv_state.update(proc=None, id=None, cancelled=False, busy=False)
        send({"type": "error", "id": jid, "message": "바꾸지 못했어요: %s" % e})
        return
    with state_lock:
        conv_state.update(proc=None, id=None, cancelled=False, busy=False)
    send({"type": "converted", "id": jid, "saved": dest, "rel": rel, "scan": scan, "kbps": kbps})


def handle_convert(m):
    with state_lock:
        if conv_state["busy"]:
            send({"type": "error", "id": m.get("id"), "message": "이미 변환 중이에요"})
            return
        conv_state.update(busy=True, id=m.get("id"), cancelled=False, proc=None)
    threading.Thread(target=convert_job, args=(m,), daemon=True).start()


def handle_cancel_convert(m):
    with state_lock:
        if not conv_state["busy"] or conv_state["id"] != m.get("id"):
            return False
        conv_state["cancelled"] = True
        p = conv_state["proc"]
    if p is not None:
        kill_tree(p)
    return True


scan_state = {"busy": False, "stop": False, "id": None}
SCAN_MAX = 5000


def scan_job(m):
    """ZIP 골라 받기가 변환 폴더에 그냥 저장한 파일들(rels)을 하나씩 Defender로 검사한다. 파일은 바꾸거나 옮기지 않는다.
    답: scanned {total, clean, unavailable, threats:[rel…]}. 검사하는 사이 파일이 사라졌으면(Defender가 격리) 위협으로 센다(defender_scan)"""
    jid = m.get("id")
    import audio_downloader as ad

    try:
        rels = m.get("rels")
        expect_exists = bool(m.get("expectExists"))
        if not isinstance(rels, list) or not rels or len(rels) > SCAN_MAX:
            raise ValueError("검사할 파일 목록이 올바르지 않아요")
        paths = [under_root(r) for r in rels]  # 하나라도 폴더 밖이면 아무것도 검사하지 않는다
        clean = unavailable = 0
        threats = []
        missing = []
        existing = []
        for rel, p in zip(rels, paths):
            if not os.path.isfile(p):
                missing.append(rel)
            else:
                existing.append((rel, p))
        if expect_exists:
            # 방금 저장한 파일이 검사 전에 사라졌으면 실시간 보호가 먼저 격리했을 가능성이 있다
            threats.extend(missing)
        else:
            unavailable += len(missing)
        folder = None
        if len(existing) >= 2:
            try:
                common = os.path.realpath(os.path.commonpath([os.path.dirname(os.path.abspath(p)) for _, p in existing]))
                root_real = os.path.realpath(conv_root())
                if common != root_real and os.path.commonpath([root_real, common]) == root_real:
                    folder = common
            except ValueError:
                folder = None
        def stopped_now():
            with state_lock:
                return scan_state["stop"]

        results = ad.defender_scan_many([p for _, p in existing], folder=folder, stop_fn=stopped_now)
        for (rel, _), res in zip(existing, results):
            with state_lock:
                if scan_state["stop"]:
                    break
            if res == "threat":
                threats.append(rel)
            elif res == "clean":
                clean += 1
            else:
                unavailable += 1
    except ValueError as e:
        with state_lock:
            scan_state.update(busy=False, stop=False, id=None)
        send({"type": "error", "id": jid, "message": str(e)})
        return
    except Exception as e:  # pragma: no cover
        with state_lock:
            scan_state.update(busy=False, stop=False, id=None)
        send({"type": "error", "id": jid, "message": "검사하지 못했어요: %s" % e})
        return
    with state_lock:
        stopped = scan_state["stop"]
        scan_state.update(busy=False, stop=False, id=None)
    if stopped:
        send({"type": "cancelled", "id": jid})
    else:
        send({"type": "scanned", "id": jid, "total": len(rels), "clean": clean, "unavailable": unavailable, "threats": threats})


def handle_cancel_scan(m):
    with state_lock:
        if not scan_state["busy"] or scan_state["id"] != m.get("id"):
            return False
        scan_state["stop"] = True
    return True


def handle_scan(m):
    with state_lock:
        if scan_state["busy"]:
            send({"type": "error", "id": m.get("id"), "message": "이미 검사 중이에요"})
            return
        scan_state.update(busy=True, stop=False, id=m.get("id"))
    threading.Thread(target=scan_job, args=(m,), daemon=True).start()


def main():
    try:
        import msvcrt

        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
    except Exception:
        pass
    while True:
        try:
            m = read_msg()
        except Exception as e:
            send({"type": "error", "message": "메시지를 읽지 못했어요: %s" % e})
            break
        if m is None:
            break  # 크롬이 연결을 닫았다 (패널을 닫음)
        t = m.get("type")
        if t == "hello":
            handle_hello(m)
        elif t == "start":
            handle_start(m)
        elif t == "cancel":
            handle_cancel(m)
        elif t == "open":
            handle_open(m)
        elif t == "finish":
            handle_finish(m)
        elif t == "pickdir":
            handle_pickdir(m)
        elif t == "exists":
            handle_exists(m)
        elif t == "convert":
            handle_convert(m)
        elif t == "scan":
            handle_scan(m)
        else:
            send({"type": "error", "id": m.get("id"), "message": "알 수 없는 요청이에요: %s" % t})
    # 패널이 닫혔는데 검사·변환 중이면 멈추고 잠깐 기다린다
    with state_lock:
        if scan_state["busy"]:
            scan_state["stop"] = True
        conv_busy = conv_state["busy"]
        conv_proc = conv_state["proc"]
        if conv_busy:
            conv_state["cancelled"] = True
    if conv_busy:
        if conv_proc is not None:
            kill_tree(conv_proc)
        end = time.time() + 5
        while True:
            with state_lock:
                if not conv_state["busy"]:
                    break
            if time.time() >= end:
                break
            time.sleep(0.1)
    # 패널이 닫혔으면 받던 것을 멈춘다. 받은 조각은 보관돼 있어서 다시 받으면 이어진다
    with state_lock:
        proc = state["proc"]
        if proc is not None:
            state["closing"] = True
    if proc is not None:
        kill_tree(proc)
        time.sleep(1.5)  # pump 스레드가 임시 폴더를 지울 시간을 준다 (데몬 스레드라 프로세스가 끝나면 같이 멈춘다)


if __name__ == "__main__":
    main()
