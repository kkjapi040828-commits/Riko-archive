#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
install_host.py - 크롬에 "연결 프로그램(native_host.py)"을 등록한다 (처음 한 번만)

  python install_host.py              설치
  python install_host.py --uninstall  제거
  python install_host.py --status     등록 상태만 보기

하는 일 (관리자 권한 필요 없음, 이 사용자 계정에만 적용)
1) native_host.bat  : 크롬이 실행할 파일 (지금 쓰는 python 경로와 이 폴더의 native_host.py 경로가 들어간다)
2) com.audiosniffer.downloader.json : 크롬에 "이 확장만 이 프로그램을 쓸 수 있다"고 알리는 파일
3) 레지스트리 HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.audiosniffer.downloader 에 2번 파일 위치를 적는다
1·2번은 PC마다 다른 값이라 저장소 밖 %USERPROFILE%\\.audio_downloader 에 만든다(git에 섞이지 않게).
이 저장소를 옮기면 설치기를 다시 돌려야 한다.
허용하는 확장은 둘: ZIP 골라 받기(manifest "key"에서 계산)와 예전 오디오 주소 수집기(ID 고정).
"""
import base64
import hashlib
import json
import os
import sys

HOST_NAME = "com.audiosniffer.downloader"
HERE = os.path.dirname(os.path.abspath(__file__))
MANIFEST = os.path.join(os.path.dirname(HERE), "zip-picker", "manifest.json")
# 예전 "오디오 주소 수집기" 확장의 ID (그 manifest key에서 계산한 값. 폴더가 없어져도 허용을 유지한다)
COLLECTOR_ID = "llgmbmaapmadggbopghmibojicbaodfm"
OUT_DIR = os.path.join(os.path.expanduser("~"), ".audio_downloader")
BAT = os.path.join(OUT_DIR, "native_host.bat")
JSON_PATH = os.path.join(OUT_DIR, HOST_NAME + ".json")
REG_PATH = r"Software\Google\Chrome\NativeMessagingHosts"


def extension_id(manifest_path=MANIFEST):
    """manifest의 key(공개키) -> 크롬 확장 ID (sha256 앞 32글자를 a~p로 바꾼 것)"""
    with open(manifest_path, encoding="utf-8") as f:
        key = json.load(f).get("key")
    if not key:
        raise SystemExit("manifest.json에 key가 없어요. 확장 폴더를 확인하세요: " + manifest_path)
    digest = hashlib.sha256(base64.b64decode(key)).hexdigest()[:32]
    return "".join(chr(ord("a") + int(c, 16)) for c in digest)


def python_exe():
    exe = sys.executable
    if exe.lower().endswith("pythonw.exe"):
        exe = exe[:-len("pythonw.exe")] + "python.exe"
    return exe


def allowed_ids():
    return [COLLECTOR_ID, extension_id()]


def write_files(out_dir=OUT_DIR):
    origins = ["chrome-extension://%s/" % i for i in allowed_ids()]
    os.makedirs(out_dir, exist_ok=True)
    bat = os.path.join(out_dir, "native_host.bat")
    # 결정 이유: cmd는 .bat을 OEM 코드페이지로 읽는다. utf-8로 쓰면 한글 경로가 깨진다
    with open(bat, "w", encoding="oem", newline="") as f:
        f.write('@echo off\r\n"%s" -u "%s" %%*\r\n' % (python_exe(), os.path.join(HERE, "native_host.py")))
    jp = os.path.join(out_dir, HOST_NAME + ".json")
    data = {
        "name": HOST_NAME,
        "description": "ZIP 골라 받기 - mp3 변환·검사·받기 연결 프로그램",
        "path": bat,
        "type": "stdio",
        "allowed_origins": origins,
    }
    with open(jp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")
    return bat, jp


def register(json_path, reg_path=REG_PATH):
    import winreg

    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, reg_path + "\\" + HOST_NAME) as k:
        winreg.SetValueEx(k, "", 0, winreg.REG_SZ, json_path)


def unregister(reg_path=REG_PATH):
    import winreg

    try:
        winreg.DeleteKey(winreg.HKEY_CURRENT_USER, reg_path + "\\" + HOST_NAME)
        return True
    except FileNotFoundError:
        return False


def registered(reg_path=REG_PATH):
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, reg_path + "\\" + HOST_NAME) as k:
            return winreg.QueryValueEx(k, "")[0]
    except FileNotFoundError:
        return ""


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    if os.name != "nt":
        print("Windows에서만 쓸 수 있어요")
        return 1
    if "--status" in argv:
        r = registered()
        print("등록됨: " + r if r else "등록되어 있지 않아요")
        print("허용 확장 ID: " + ", ".join(allowed_ids()))
        return 0
    if "--uninstall" in argv:
        print("제거했어요" if unregister() else "등록되어 있지 않았어요")
        for p in (BAT, JSON_PATH):
            try:
                os.remove(p)
            except OSError:
                pass
        return 0
    bat, jp = write_files()
    register(jp)
    print("설치했어요!")
    print("  허용 확장 ID: " + ", ".join(allowed_ids()))
    print("  python     : " + python_exe())
    print("  등록 파일  : " + jp)
    print()
    missing = []
    for mod, pkg in (("requests", "requests"), ("imageio_ffmpeg", "imageio-ffmpeg")):
        try:
            __import__(mod)
        except ImportError:
            missing.append(pkg)
    if missing:
        print("※ 받기 도구에 필요한 패키지가 이 python에 없어요. 아래를 한 줄씩 실행하세요")
        for pkg in missing:
            print('     "%s" -m pip install %s' % (python_exe(), pkg))
        print()
    print("다음 순서로 마무리하세요")
    print("  1) 크롬 주소창에 chrome://extensions 를 열고 'ZIP 골라 받기'의 새로고침(⟳)을 누르세요")
    print("  2) 권한 허용을 묻는 창이 뜨면 허용하세요 (연결 프로그램 사용 권한)")
    print("  3) 패널의 '음성 수집' 탭에서 [다시 확인]을 누르세요")
    return 0


if __name__ == "__main__":
    sys.exit(main())
