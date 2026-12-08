audio_downloader.py - 오디오 수집기의 "스트림 받기" 도구

[2026-11-26 v2.7.6에서 바뀐 것]
- Defender 검사 시 새로 만든 작품 폴더/공통 하위 폴더는 1회 폴더 스캔으로 끝내고, 위협이 감지될 때만 개별 파일을 재검사합니다(`find_mpcmdrun` 경로도 캐시).
- `probe_detail`로 `ffmpeg -i` 중복 호출을 1회로 통합했고, Direct 받기에서는 이어받기 캐시 폴더 정리를 생략했습니다.

[2026-11-26 v2.7.5에서 바뀐 것]
- HLS 마스터 목록에 음성 전용 트랙(TYPE=AUDIO)이 따로 있으면 영상 목록보다 먼저 고릅니다. 이어받기 캐시 키에 목록 주소를 함께 넣어 경로 모양이 같은 다른 작품과 조각이 섞이지 않게 했습니다.
- 직접 파일 받기 중 네트워크가 끊겨도 안내 문구(DlError)로 끝나고, ffmpeg·Defender 실행 시 콘솔 창이 뜨지 않게 했습니다.
- 연결 프로그램(native_host.py): 스레드 락으로 상태 충돌을 막고, finish 오류에도 종료 번호(위협 code=4)를 전달하며, zip-picker 일괄 검사(expectExists) 중 실시간 보호가 먼저 격리해 사라진 파일도 위협으로 잡습니다.

[2026-11-12 v2.7.3에서 바뀐 것]
- 저장이 '다 된 뒤에 이름이 붙는' 방식으로 바뀌었습니다. 저장 폴더 안에 임시 이름(.adl_part_…)으로 만든 뒤 완성되면 최종 이름으로 바꿉니다.
  그래서 [중단]이나 패널 닫기로 중간에 멈춰도 반쪽 mp3/m4a가 저장 폴더에 남지 않습니다. (전에는 7MB짜리 깨진 mp3가 남았습니다)
  ※ 그래도 Windows 탐색기에 .adl_part_… 조각이 보이면 지워도 됩니다(실패한 찌꺼기).
- DASH(.mpd) 주소를 받을 수 있습니다. 조각을 ffmpeg가 직접 받아 합칩니다(음성은 다시 인코딩하지 않음). 이어받기는 없습니다.
- 주소에 확장자가 없어도 Content-Type이 audio/* 면 받습니다(예: /getaudio?id=1 + audio/mpeg). 정체를 모르는 주소는 예전처럼 거부합니다.
- 폴더 생성 시점: 아무것도 저장하지 못하면 이번에 만든 빈 폴더를 지웁니다.
- 연결 프로그램: 늦게 도착한 옛 작업의 cancel은 무시합니다("이미 끝난 작업이에요"). 이미 끝난 작업의 cancel도 거절합니다.
- 연결 프로그램: taskkill이 막히는 환경에서는 proc.kill()로 확실히 끝냅니다(전에는 조용히 실패해 안 멈췄습니다).

[무슨 일을 하나]
m3u8(조각난 스트림) 주소나 음성 파일 주소를 받아서 파일 하나로 합쳐 저장합니다.
- DASH(.mpd)도 받습니다(ffmpeg가 조각을 받아 합침).
- 재인코딩 없이 합치므로 음질 손실이 없습니다. (m4a면 m4a 그대로)
- 시간표를 주면 그 시간대로 잘라 "01 제목.m4a" 식으로 저장합니다.
- 저장이 끝나면 Windows Defender가 저장한 파일을 검사합니다.
- 암호화(DRM) 스트림은 지원하지 않습니다. 만나면 "지원하지 않아요"라고 하고 아무것도 저장하지 않습니다.

[처음 한 번 설치]
PowerShell에서 한 줄씩:
  python -m pip install requests
  python -m pip install imageio-ffmpeg
(imageio-ffmpeg에 ffmpeg 프로그램이 들어 있어서 따로 설치하지 않아도 됩니다.)

[수집기와 연결하기]
(수집기 v2.0.2부터 "명령어 복사"에 폴더 이름과 파일 이름이 같이 들어갑니다. 폴더 이름은 패널의 "저장 폴더 이름" 칸,
 파일 이름은 수집기가 평소 쓰던 이름(번호 + 곡 제목) 그대로입니다. 저장 위치는 ⚙의 "파이썬으로 받을 폴더" 안입니다.)
1. 오디오 수집기 패널의 설정(⚙)에서 "audio_downloader.py 경로"에 이 프로젝트의 `downloader\audio_downloader.py` 전체 경로를 넣습니다.
   (기본값은 비어 있어서, 받기가 막힐 때 패널이 경로 입력 칸을 띄웁니다. PowerShell에서 `(Resolve-Path .\audio_downloader.py).Path`로 확인할 수 있습니다.)
2. 곡 줄의 "다른 방법으로 받기 ›" 를 누르면 명령어가 복사됩니다. cmd(또는 PowerShell)에 붙여넣고 Enter.
   (수집기가 python 스크립트 주소 [--referer ...] [-o 폴더] 형태의 명령을 만들어 줍니다.)
※ 수집기 코드의 기본 경로는 비어 있습니다(PC를 옮기며 고정 경로를 지움, 2026-11-21). 처음 한 번은 위 경로를 직접 넣으세요.

[직접 쓰기]
  python audio_downloader.py "주소" -o "저장폴더"
  python audio_downloader.py "주소" --referer "사이트주소"          (사이트가 출처를 확인할 때)
  python audio_downloader.py "주소" --name "RJ01353608"             (파일 이름 정하기)
  python audio_downloader.py "주소" --folder "작품폴더" --name "곡이름"  (저장 폴더 안에 하위 폴더를 만들어 그 안에 저장)
  python audio_downloader.py "주소" --tracks 시간표.txt              (시간표로 자르기. --folder와 같이 쓰면 그 폴더에 바로 넣음)
  python audio_downloader.py "주소" --tracks 시간표.txt --keep-full  (자른 뒤 전체 파일도 남기기)
  python audio_downloader.py "주소" --mp3 192                       (mp3로 변환. 기본은 원본 그대로. 192는 상한: 원본 음질을 읽어 거기에 맞춰 만든다. 예: 원본 193kbps면 192, 128이면 128, 상한을 넘지 않음. 이미 mp3인 소리는 다시 인코딩하지 않음)
  python audio_downloader.py "주소" --no-scan                       (Defender 검사 끄기)
  python audio_downloader.py "주소" --threads 16                    (동시에 받는 조각 수. 기본 12, 최대 16. 너무 높이면 사이트가 막을 수 있음)
  python audio_downloader.py "주소" --no-popup                      (끝났을 때 알림 창을 띄우지 않음)
저장 폴더(-o)를 안 주면 %USERPROFILE%\Desktop\자작\자막필요 에 저장합니다(2026-11-01부터. 그 폴더의 watch .ps1이 자막 정리를 맡음). 그 폴더가 없으면 다운로드 폴더에 저장합니다.
(바꾸려면 audio_downloader.py 맨 위쪽의 PREFERRED_OUTDIR 값을 고치거나, 수집기 ⚙의 "파이썬으로 받을 폴더"에 경로를 적으세요. ⚙에 적은 값이 우선합니다.)
끝나면 "받기 완료" 창이 뜨고, "예"를 누르면 폴더가 열립니다. 실패하면 "받기 실패" 창이 뜹니다.
  python audio_downloader.py "주소" --fresh                         (이어받지 않고 처음부터 다시 받기)

[이어받기]
- 스트림(m3u8)은 조각을 하나 받을 때마다 보관 폴더에 저장합니다: %LOCALAPPDATA%\audio_downloader\cache\
- 도중에 끊기거나(창 닫기, Ctrl+C, 인터넷 끊김) 오류가 나도 받은 조각은 남습니다. (패널의 [중단]만 예외: 받던 조각과 임시 폴더를 바로 지웁니다.) 같은 명령을 다시 실행하면 받은 조각은 건너뛰고 나머지만 받습니다.
- 다 저장하면 보관 조각은 자동으로 지웁니다. 7일이 지난 보관 조각도 자동으로 지웁니다.
- 조각 주소의 ? 뒤(서명 토큰)가 달라져도 같은 조각으로 봅니다. 사이트가 조각 목록 자체를 바꾸면(주소가 달라지면) 처음부터 다시 받습니다.
- 최종 파일은 모든 조각을 받은 뒤에만 만들어서, 반쪽 파일은 저장되지 않습니다.
- 직접 파일 주소(m4a 등)는 이어받기가 없습니다. DASH(.mpd)도 이어받기가 없습니다(ffmpeg가 통째로 받음).

[수집기 패널에서 바로 받기 (연결 프로그램)]
cmd에 붙여넣지 않고, 패널의 [받기] 버튼으로 이 도구를 실행합니다. (크롬 네이티브 메시징)
- 설치(PC마다 처음 한 번, 폴더를 옮기면 다시): zip-picker 폴더(이 downloader의 바로 위)의 설치.bat 더블클릭 → chrome://extensions에서 'ZIP 골라 받기' 새로고침(⟳)·권한 허용 → 패널에서 [다시 확인]
- 제거: 같은 폴더의 제거.bat 더블클릭
- native_host.py : 크롬이 실행하는 연결 프로그램. 4바이트 길이+JSON으로 주고받고, 이 폴더의 audio_downloader.py 하나만 인자 목록으로 실행합니다(shell 없음, http/https 주소만, "폴더 열기"는 받기가 끝났다고 알린 폴더만).
- install_host.py : 설치기. %USERPROFILE%\.audio_downloader 에 native_host.bat(지금 쓰는 python 경로 포함)와 com.audiosniffer.downloader.json을 만들고 레지스트리 HKCU\Software\Google\Chrome\NativeMessagingHosts\com.audiosniffer.downloader에 등록합니다(관리자 권한 불필요). 허용 확장은 ZIP 골라 받기(manifest key에서 계산)와 예전 오디오 주소 수집기(ID 고정)입니다. --status / --uninstall 도 있습니다.
- 크롬 전용입니다 (엣지는 등록 위치가 달라서 아직 지원하지 않음).
- 패널의 [중단]을 누르면 받던 것이 멈추고 임시 폴더(.adl_…)와 받은 조각을 지웁니다(이어받기 안 함). 패널만 닫으면 멈추고 임시 폴더는 지우지만 받은 조각은 보관돼서 다시 받으면 이어집니다.
- 끝나면 연결 프로그램이 윈도우 알림 창("받기 완료" + 폴더 열기 예/아니오, 실패하면 "받기 실패")을 띄웁니다. 중단했을 때는 안 뜹니다. 바이러스 검사(Windows Defender)는 항상 켜져 있고 결과는 패널 완료 상자에 나옵니다.
- 이 도구의 --events 옵션이 진행 상황을 한 줄 JSON(@@EVT {...})으로 내보냅니다: stage / progress / resume / saved / done / error.

[시간표 파일 모양] (사이트의 트랙 리스트를 그대로 붙여넣으면 됩니다. 글자 파일(.txt)로 저장)
  00:00:00 Track01.来訪
  00:16:56 Track02.起居
  01:40:50 Track06.終点
- "시:분:초" 또는 "분:초"로 쓰고, 뒤에 제목을 씁니다. 제목이 없으면 Track01 식으로 저장합니다.
- 각 곡은 다음 곡 시작 시각까지, 마지막 곡은 파일 끝까지입니다.
- JSON 시간표도 받습니다(패널이 이걸 보냅니다): [{"start":초, "label":"파일 이름", "title":"제목", "skip":true/false}]
  label이 있으면 그 이름 그대로 저장하고, skip이 true인 곡은 저장하지 않습니다(다른 곡의 경계로는 쓰입니다).
- 시간표의 시각이 파일 길이보다 길면 아무것도 저장하지 않고 멈춥니다.

[저장 이름 규칙]
- ~ ～ 〜 는 -, \ / : * ? " < > | 는 _ 로 바뀝니다. 100자를 넘으면 잘립니다.
- 같은 이름이 있으면 덮어쓰지 않고 "이름 (2)"로 저장합니다.

[크롬이 대신 받은 파일 옮기기] (연결 프로그램의 finish 요청 = audio_downloader.adopt_file)
- 통신사가 파이썬의 접속만 막을 때, 크롬이 받은 음성 파일 하나를 검사하고 저장 폴더로 옮깁니다. 위협이면 옮기지 않고 그 자리에 둡니다(종료 번호 4와 같은 문구).
- 안전 규칙: 음성 확장자만, 링크 아닌 일반 파일만, 1시간 안에 만들어진 파일만, 알려 준 크기와 다르면 거부. 크롬이 만든 같은 이름의 빈 폴더만 치웁니다.

[ZIP 골라 받기용 요청] (연결 프로그램의 pickdir / exists / convert 요청 = audio_downloader.convert_in_place)
- 2026-12-08: 이 도구와 연결 프로그램은 audio-sniffer\downloader에서 zip-picker\downloader로 옮겼습니다. 아래 요청들은 ZIP 골라 받기 확장이 씁니다.
- pickdir: 윈도우 폴더 선택창으로 "변환 폴더"를 고릅니다(%LOCALAPPDATA%\audio_downloader\zp_root.txt에 저장. 드라이브 전체는 거부).
- exists: 변환 폴더 안에 그 파일이 있는지 알려 줍니다(크롬에서 고른 저장 폴더와 같은 폴더인지 확인용).
- convert: 변환 폴더 안의 소리·영상 파일 하나(m4a, aac, ogg, flac, wma, mp4, avi, mkv, webm, mov 등)를 Defender로 검사하고 같은 폴더의 mp3로 바꾼 뒤 원본을 지웁니다. 음질은 원본에 맞추고(최대 320), 영상은 소리만 뽑습니다. 소리 없는 영상은 오류입니다.
- 안전 규칙: 변환 폴더 안의 파일만, 1시간 안에 만든 파일만, 저장 이름은 폴더 없이 .mp3로 끝나야 합니다. 같은 이름이 있으면 (2)를 붙입니다. 취소하거나 연결이 닫히면 ffmpeg를 멈추고 만들던 mp3 조각을 지웁니다(원본은 그대로).

[결과 번호] 0 성공 / 1 오류 / 2 입력 오류 / 3 암호화 스트림 / 4 Defender가 위협 발견

[시험]
zip-picker 폴더에서:    python -B -I downloader/test_downloader.py   (DASH·확장자 없는 주소·중단 시 반쪽 파일 없음 포함)
연결 프로그램 규약:      python -B -I downloader/test_host.py         (ZIP 골라 받기용 변환, 늦은 취소 무시 포함)
(시험 파일 3개는 GitHub에 올리지 않아 이 PC에만 있습니다.)
Defender 검사 확인:      python -I downloader/check_defender.py   (가짜 바이러스 EICAR를 만들어서 Defender 알림이 뜹니다. 정상이며 "격리"를 누르면 됩니다)

[확인된 것 / 안 된 것]
- 가짜 스트림 서버로 확인: ts 조각, fMP4 조각, 마스터 목록(가장 높은 음질 선택), 직접 파일, 출처(Referer) 요구, 암호화 거부, 조각이 빠지면 아무것도 저장 안 함, 시간표 자르기, mp3 변환, 같은 이름 덮어쓰기 방지.
- Defender: 가짜 바이러스(EICAR)를 "위협"으로, 정상 파일을 "이상 없음"으로 판정하는 것을 확인했습니다. (MpCmdRun은 위협을 발견해도 종료 코드가 0이라서 출력 문장으로 판단합니다.)
- 아직 확인 못 함: japaneseasmr.com 같은 진짜 사이트(봇 확인, 출처 확인, 실제 m3u8 모양)에서 동작하는지. 수집기의 "명령어 복사"에서 이 도구가 바로 실행되는지.
