<p align="center">
  <img src="docs/assets/readme-hero.svg" width="1200" alt="CVA-Dayline 1.2.2 — 방송 일정과 다시보기를 한눈에 정리하는 스트리머 전용 달력·Dayline Studio·합방 조율·바탕화면 위젯 도구" />
</p>

<h1 align="center">CVA-Dayline 1.2.2</h1>
<p align="center"><a href="https://github.com/ttaem00/CVA-Dayline/releases/download/v1.2.2/CVA-Dayline-1.2.2.zip"><strong>1.2.2 다운로드</strong></a> · <a href="#quickstart">채널 주소로 시작하기</a> · <a href="https://github.com/ttaem00/CVA-Dayline/releases/download/v1.2.2/SHA256SUMS.txt">SHA-256</a> · <a href="CHANGELOG.md">변경 내용</a></p>
<p align="center"><strong>채널 주소를 알려주면 프로필·링크 자동 브랜딩, 게임 대표 이미지, 대회·서버·합방·같이보기·스토리 자동 분류(<code>#map-events</code>)까지 한 번에 적용되어 DAYLINE 달력·카페 대문(<code>cafe.html</code>)이 완성됩니다.</strong></p>

<p align="center">
  <a href="https://ttaem.com"><img src="docs/assets/cva-logo.svg" width="220" alt="TTaem CVA 원본 로고" /></a><br />
  <a href="https://ttaem.com">ttaem.com</a> · <a href="https://ttaem.com/schedule/chamcham2/">레퍼런스 1 (기본 스킨)</a> · <a href="https://ttaem.com/schedule/arisa/">레퍼런스 2 (커스텀 스킨 · 정적 배포)</a> · <a href="https://github.com/ttaem00/CVA-Loki">CVA-Loki AI 요약 도구</a>
</p>

<p align="center">
  <a href="plugin.json"><img alt="버전-1.2.2" src="https://img.shields.io/badge/버전-1.2.2-EF9638?style=flat-square" /></a>
  <a href="#requirements"><img alt="Node.js 22.13+" src="https://img.shields.io/badge/Node.js-22.13%2B-339933?style=flat-square" /></a>
  <a href="#quickstart"><img alt="내장 SQLite 사용" src="https://img.shields.io/badge/저장소-내장%20SQLite-2563EB?style=flat-square" /></a>
  <a href="#cli-plugins"><img alt="AI 도구별 연결 안내" src="https://img.shields.io/badge/AI%20CLI-Codex%20·%20Claude%20·%20Antigravity%20·%20Gemini-8B5CF6?style=flat-square" /></a>
  <a href="#auto-update"><img alt="방송 수집과 AI 정리는 각각 선택" src="https://img.shields.io/badge/자동화-수집%20·%20AI%20정리%20선택-0891B2?style=flat-square" /></a>
  <a href="LICENSE"><img alt="이용허락: 소스 공개형 1.1" src="https://img.shields.io/badge/이용허락-소스%20공개형%201.1-64748B?style=flat-square" /></a>
</p>

<p align="center">
  <a href="#showcase"><strong>실화면 미리보기</strong></a> ·
  <a href="#quickstart"><strong>바로 시작</strong></a> ·
  <a href="#cli-plugins">AI 도구별 안내</a> ·
  <a href="#auto-update">선택적 자동화</a> ·
  <a href="#studio-and-widget">Studio · 합방 · 위젯</a> ·
  <a href="#verification">무결성 검증</a> ·
  <a href="#license">이용허락(수익화 채널 무료)</a>
</p>

<table align="center">
  <tr>
    <td align="center"><a href="https://chzzk.naver.com/"><img src="docs/assets/chzzk-logo-ko.png" height="84" alt="치지직 공식 한글 로고" /></a></td>
    <td align="center"><a href="https://www.youtube.com/#gh-light-mode-only"><img src="docs/assets/youtube-logo.png" height="84" alt="YouTube 공식 로고" /></a><a href="https://www.youtube.com/#gh-dark-mode-only"><img src="docs/assets/youtube-logo-dark.png" height="84" alt="YouTube 공식 로고" /></a></td>
  </tr>
  <tr>
    <td align="center"><strong>CHZZK 방송 · 생방 태그 · VOD 기록</strong></td>
    <td align="center"><strong>YouTube 편집본 · 쇼츠 · 다시보기</strong></td>
  </tr>
</table>
<p align="center"><strong>치지직·유튜브 대상 비공식 소스 공개(Source-Available) 도구</strong><br />네이버·치지직, Google·YouTube가 제작·운영하는 공식 서비스가 아니며 제휴·후원·보증 관계가 없습니다.</p>

여러 게임을 한 날은 달력의 ‘N종’을 눌러 방송 순서와 게임을 확인하세요. 월간과 목록을 오갈 때도 선택한 날짜가 표시됩니다. 기록 찾기에서 걷는 새를 누르면 움직임을 멈추거나 다시 시작할 수 있습니다.

기간 탐색에서는 추천 영상을 보거나 ‘기간 전체 영상’으로 전환해 모든 기록을 찾을 수 있습니다. 추천에 필요한 통계가 부족하면 전체 기록과 방송 시간을 먼저 보여 줍니다. 날짜에는 게임 그림이 먼저 보이며 다시보기 링크에는 해당 영상의 썸네일이 표시됩니다.

> **실제 운영 중인 레퍼런스 (`ttaem.com`):** 실제 방송 데이터로 동작하는 두 가지 구성(기본 다이어리 스킨 + 프로필 기반 `subtle` 커스텀 스킨 정적 배포)을 바로 열어 보실 수 있습니다.
>
> | 화면 | 기본 다이어리 스킨 (Worker) | 커스텀 스킨 · 정적 배포 (`berry-rose` · `subtle`) | 주요 특징 |
> | --- | --- | --- | --- |
> | **월간 방송 달력** | [`예시 1 열기`](https://ttaem.com/schedule/chamcham2/) | [`예시 2 열기`](https://ttaem.com/schedule/arisa/) | 주간 일정 · 오늘 티켓 · `달력 구독` · 채널 스킨 토큰 |
> | **기록 찾기 (검색)** | [`예시 1 검색`](https://ttaem.com/schedule/chamcham2/?view=search) | [`예시 2 검색`](https://ttaem.com/schedule/arisa/?view=search) | 방송·편집본·쇼츠·다시보기 통합 필터 검색 |
> | **기간 탐색 · 연말결산** | [`예시 1 기간`](https://ttaem.com/schedule/chamcham2/period/) | [`예시 2 기간`](https://ttaem.com/schedule/arisa/period/) | 6 KPI · 13개월 키워드 · Top 6 게임 · `#map-events` · `#atlas-spotlight` |
> | **연간 타임라인** | [`예시 1 타임라인`](https://ttaem.com/schedule/chamcham2/timeline/) | [`예시 2 타임라인`](https://ttaem.com/schedule/arisa/timeline/) | 다중 활동 레인 · 원방송 연결 카드 · `STORY MAP` |
> | **네이버 카페 대문** | [`예시 1 카페`](https://ttaem.com/schedule/chamcham2/cafe.html) | [`예시 2 카페`](https://ttaem.com/schedule/arisa/cafe.html) | 네이버 카페 임베드(`frame-ancestors` 허용) 전용 대문 화면 |
> | **합방 시간 조율** | [`예시 1 합방`](https://ttaem.com/schedule/chamcham2/meet/) | [`예시 2 합방`](https://ttaem.com/schedule/arisa/meet/) | 드래그 가능 시간 비교 · `.ics` / 달력 연동 |

---

## 실제 구동 화면 한눈에 보기 (`showcase`)

게임 표지는 공개 카테고리와 일치하는 이미지를 우선 사용합니다. Studio에서 직접 고른 이미지는 유지합니다. 공개 전에 이미지 이용 권한을 확인하세요. 원방송 시각이 확인된 다시보기는 누락된 방송 기록을 복원하는 데 쓰입니다. 근거가 부족한 편집본은 연결을 보류하고, 정황으로 연결된 영상은 추정으로 구분합니다.

<a id="showcase"></a>

### 1) 월간 방송 달력 · 실시간 생방송 배너 (`/`)

월간 달력에서 방송·휴방 일정과 지난 방송 카드를 확인하고, 연결된 유튜브 편집본이나 쇼츠를 열 수 있습니다. 치지직 생방송 중에는 달력 위에 현재 시청자 수와 방송 태그가 표시됩니다.

<p align="center">
  <img src="docs/assets/showcase/01-calendar-live.png" width="1100" alt="월간 방송 달력에서 지난 방송 기록과 예정 일정을 함께 보는 화면" />
</p>

### 2) 기간 탐색 (`/period/`) & 연간 타임라인 (`/timeline/`)

| 기간 탐색 (`/period/`) — 날짜·활동·영상 흐름 | 연간 타임라인 (`/timeline/`) — 서버·합방·스토리 흐름 |
| --- | --- |
| <img src="docs/assets/showcase/02-period-explorer.png" width="540" alt="기간 탐색 지도에 날짜별 방송 수와 핵심 영상이 표시된 화면" /> | <img src="docs/assets/showcase/03-annual-timeline.png" width="540" alt="연간 타임라인 1년 전체 조망 모드에서 다중 활동 레인과 월별 방송 흐름을 한눈에 보는 화면" /> |

### 3) 일정 등록과 편집 `Dayline Studio` (`/studio/`) — 한 줄 일괄 입력 · 드래그 이동 · 카페 승인 배너

`"수 7시 저챗, 목 휴방, 토 8시 마크 합방(미정)"`처럼 메모하듯 붙여넣으면 날짜·시간·확정/미확정·휴방 카드로 즉시 분리되어 등록됩니다. 내 컴퓨터에서는 달력·Studio·Windows 위젯의 빈 날짜 칸을 눌러 같은 화면에서 방송·휴방 일정을 등록할 수 있습니다. Studio에서 일정이나 방송 기록이 있는 날짜를 누르면 그날의 항목이 먼저 보입니다. 항목을 눌러 수정하거나 같은 창에서 일정을 추가할 수 있습니다. 상단의 **새 일정**은 상세 입력창을 엽니다.

카페 공지는 Studio의 **자동화 → 카페 공지 확인**에서 게시판 주소와 작성자 범위를 지정합니다. **지금 공지 확인**과 `cafe-scan`은 검토할 후보만 가져옵니다. 자동 확인은 최근 게시물을 다시 읽고 수정 전 후보를 교체합니다. 실패한 글 수와 마지막 정상 확인 시각도 표시합니다.

- **검토 후 반영**에서 이전 일정과 변경 내용을 비교한 뒤 승인합니다. 확인 중 일정이 바뀌면 다시 조회하세요.
- **빈 날짜에 자동 반영**은 공개본과 초안 양쪽에서 비어 있는 날짜만 채웁니다. 다른 날짜의 미공개 편집은 그대로 남습니다.
- **빈 날짜 채우기 및 휴방 정정**(`auto_correct`)은 같은 글을 같은 작성자가 수정했음이 확인되고, 자동 등록 이후 손대지 않은 미정 방송이 한 건일 때만 확정 휴방으로 바꿉니다. 작성자 식별 정보나 게시일이 없거나 해석이 모호하면 검토가 필요합니다.
- 예를 들어 12월 29일에 작성한 `29 30 휴방`은 양일의 휴방입니다. `12/29 휴방 취소, 19시 방송`은 29일 저녁 방송입니다.

**기존 1.1.0 사용자는** 새 ZIP의 프로그램을 별도 폴더에 풀고 기존 작업 공간을 연결하세요. 카페에서 이전에 가져온 미처리 후보는 다시 확인하세요. GitHub Pages 자동 게시를 쓰는 경우 기존 설정으로 `publish-pages --target github --schedule`을 다시 실행하고 생성된 워크플로를 게시용 저장소에 반영하세요. 새 사이트의 첫 게시에만 **Run workflow → first_deploy**를 선택합니다. 기존 사이트의 비교 자료나 이미지가 누락되면 이전 게시본을 유지합니다.

<p align="center">
  <img src="docs/assets/showcase/04-studio-quick-schedule-automation.png" width="1100" alt="확정과 미확정이 구분되는 Studio 월간 달력과 일정 두 개가 있는 날짜의 빠른 등록 창" />
</p>

### 4) DAYLINE 합방

방송 달력, 일정 내보내기, Studio, 바탕화면 달력의 **합방** 버튼에서 연결된 합방 사이트를 엽니다. 주최자는 24시간이 펼쳐진 주간 달력에서 가능한 시간을 드래그합니다. 각 날짜에 합방을 시작할 수 있는 시각을 확인하고 **초대 링크 복사**로 공유합니다. **참가자 화면 열기**를 누르면 초대받은 사람이 보게 될 응답 화면이 열립니다. 참가자는 Dayline 설치 없이 답할 수 있습니다. 초대에 포함된 날짜가 모두 표시됩니다. 휴대폰에서는 날짜를 눌러 그날의 시간에 답합니다. **하루 불가**를 고르면 그날만 불가로 저장하고 다른 날은 나중에 답할 수 있습니다.

**내 일정 불러오기**에서 ICS 또는 Studio의 **더보기 → 내 방송 일정 내려받기**로 받은 파일을 선택하세요. 파일은 이 기기에서 읽습니다. 캘린더 구독 주소로 연결할 때는 합방 서버가 해당 주소로 일정을 조회합니다. 겹치지 않는 후보를 한꺼번에 채우거나 시간을 직접 고르고 **내 응답 저장**을 누릅니다. 기존 후보가 맞지 않으면 **다른 시간 제안**에서 날짜와 시간을 고른 뒤 **제안과 응답 저장**을 누릅니다. 주최자와 기존 참가자는 같은 링크에서 새 후보에만 답할 수 있습니다. 시작 시각이 하나뿐인 12~24시간 합방은 자정을 지나도 한 일정으로 표시됩니다. **시간별로 선택**을 누르면 일부 시간만 답할 수 있습니다. 비교표에서 주최자가 시작할 행을 누르거나 시간 열을 드래그하면 합방 길이만큼 선택됩니다. 해당 시간 내내 가능한 사람을 확인한 뒤 **이 시간 확정**을 누르고 최종 확인합니다. 확정 시간은 처음 받은 초대 주소에서 확인할 수 있습니다.

새 달력은 [DAYLINE 합방](https://meet.ttaem.com/)을 엽니다. 버튼을 눌러도 내 일정 파일은 전송되지 않습니다. 직접 저장한 닉네임과 응답은 초대 링크를 받은 사람에게 보입니다. 관리 링크와 개인 수정 링크는 본인만 보관하세요. 다른 서비스를 쓰려면 작업공간의 `channel-pack/streamer.config.json`에서 `meetServiceUrl`을 변경하세요. 값을 비우거나 로컬 주소 뒤에 `/meet/#offline`을 붙이면 파일 방식 조율기를 쓸 수 있습니다.

<p align="center">
  <img src="docs/assets/showcase/05-streamer-collab-scheduler.png" width="1100" alt="네 명의 응답을 날짜별로 비교하고 12월 16일 20시부터 22시까지 두 행을 직접 선택한 주최자 화면" />
</p>

### 5) 네이버 카페 대문 (`/cafe.html`) · Windows 바탕화면 달력 · Studio 자동화

네이버 카페 대문(`/cafe.html`)은 iframe 임베드(`frame-ancestors` 허용)에 바로 넣을 수 있는 주간 일정·오늘 티켓·다시보기/편집본 전용 페이지입니다.

<p align="center">
  <img src="docs/assets/showcase/08-cafe-gate.png" width="1100" alt="네이버 카페 대문 전용 cafe.html 화면에 오늘 티켓과 주간 일정, 다시보기 탭이 표시된 모습" />
</p>

왼쪽 위의 점 여섯 개를 잡아 바탕화면 달력 창을 옮깁니다. 클릭 잠금을 켜 뒀다면 **Ctrl+Alt+D**로 해제하세요. **합방**을 누르면 Studio와 같은 합방 주소가 열립니다.

| Windows 바탕화면 위젯 (`Dayline 달력` 다음 방송과 월간 일정) | Studio 자동화 (방송 수집 · 카페 공지 · AI 정리) |
| --- | --- |
| <img src="docs/assets/showcase/06-windows-desktop-widget.png" width="540" alt="위쪽 왼편에 이동 손잡이, 오른편에 Studio와 합방 바로가기가 있는 Dayline 바탕화면 달력" /> | <img src="docs/assets/showcase/07-llm-plugin-onboarding.png" width="540" alt="Studio 자동화 탭에서 방송 수집, 카페 공지 확인, AI 활동 분류를 설정하는 화면" /> |

---

## CVA-Dayline이 하는 일

| 화면 / 기능 | 제공 내용 |
| --- | --- |
| **방송 달력 · 검색 (`/`)** | 날짜별 예정 일정, 주간 일정·오늘 티켓, 실시간 생방송 배너(`tags`·동접 추적), 종료 방송 카드, 유튜브 편집본·쇼츠 통합 조회, 상단 채널 아이콘 버튼 |
| **달력 구독 (`.ics` · JSON 피드)** | Google·Apple·Windows 기본 캘린더 자동 구독(`webcal://`·`.ics` 내려받기·URL 복사)과 합방 빈 시간 탐색용 `public-schedule.json` URL 복사·파일 내려받기 |
| **네이버 카페 대문 (`/cafe.html`)** | 네이버 카페 임베드(`frame-ancestors` 허용)에 바로 넣을 수 있는 주간 일정·오늘 티켓·다시보기/편집본 전용 대문 화면 |
| **채널 자동 브랜딩 & AI 활동 분류** | 치지직·유튜브 프로필/링크/소개 자동 구성, 게임 대표 이미지 자동 수집, `--auto-curate` 및 Studio 원클릭으로 대회·서버·합방·같이보기·스토리(`#map-events`)와 편집본 원방송 연결 자동 분류 |
| **기간 탐색 (`/period/`)** | 연말결산 스테이지 배너(6 KPI · 13개월 활동 리듬 & 대표 키워드 · 기록이 많은 주요 게임 Top 6 · 올해의 주요 활동·시리즈 탭 필터 · YouTube Top 3 + 다시보기 레전드 VOD Top 3 듀얼 포디움), 지도 직결 `#atlas-spotlight` 구간 시크 미리보기, 다중 콘텐츠 1부→2부 순서 표시, 전 화면 채널 로고/외부 링크 일관 유지, `youtube-nocookie.com` 인라인 미리보기, 발표 모드(`[`, `]`, `P`, `R`), 로컬 저장 픽 트레이(`recapPicks`), 채널 맞춤 수확체감 추천 점수(`scoring-profile`), 핵심 방송 캐러셀 |
| **연간 타임라인 (`/timeline/`)** | 1년 방송·서버·합방·대회·스토리 다중 레인 탐색, 전체 조망 미니 카드 실루엣 & FLIP 확대 전환 |
| **자막으로 원방송 찾기** | 공개 자막이나 직접 보관한 VTT·SRT를 대조해 편집본의 원방송과 일치하는 장면을 찾습니다. |
| **Dayline Studio (`/studio/`)** | 내 컴퓨터에서 일정, 방송기록, 이미지, 자동화를 편집합니다. 공개 정적 달력은 읽기 전용입니다. |
| **DAYLINE 합방** | 연결된 독립 사이트에서 내 시간 제안, 링크 초대, 사람별 비교와 시간 확정을 진행합니다. |
| **방송 자동 수집 · 카페 공지 확인** | 로컬 수집기가 실행되는 동안 방송과 공지를 확인합니다. Cloudflare 수집기와 GitHub Pages 게시 설정은 별도로 준비합니다. |
| **Windows 바탕화면 달력 위젯** | 처음 빌드할 때 .NET SDK 필요, 공식 심볼 `.ico` 바탕화면/시작 메뉴 `Dayline 달력.lnk` 생성, 상단에서 다음 방송을 열고, 창 설정에서 투명도·바탕화면 고정·클릭 잠금을 조절 |
| **CVA-Loki AI 요약 연동** | 이미 생성한 [CVA-Loki](https://github.com/ttaem00/CVA-Loki) 보고서와 `content_cards.json`을 읽어 달력에 연결합니다. |

---

## 요구 사항 (`requirements`)

<a id="requirements"></a>

- **Windows**에서는 `.\dayline.ps1`이 패키지 파일을 검사하고 필요할 때 채널 폴더 옆에 Node.js를 준비합니다. 관리자 권한이나 전역 설정 변경은 필요 없습니다.
- **그 외 환경**에서는 Node.js 22.13 이상과 npm을 사용합니다. `verify_release.py`로 검사하려면 Python 3.10 이상이 필요합니다.
- 첫 실행에는 공개 채널과 도구 제공 사이트에 연결할 수 있어야 합니다. 도구를 내려받지 않으려면 `--no-tool-downloads`를 붙이세요. 이때 Windows에서는 Node.js 22.13 이상이 설치돼 있거나 채널 폴더 옆 `.dayline-tools`에 검증 가능한 휴대용 Node.js ZIP이 있어야 합니다. yt-dlp를 준비할 수 없으면 치지직 기록과 유튜브의 최근 공개 피드로 달력을 엽니다. 이 경우 유튜브의 연간 수집은 미완료로 남습니다.
- 유튜브 채널이 포함되면 **1순위(기본 권장) Google 로그인 원클릭 연결**(필요 시 `--install-gcloud`로 작업공간 전용 `.tools/google-cloud-sdk` 휴대용 CLI 자동 설치 — 전역 PATH/레지스트리 무변경; 승인 시 기존 다른 프로젝트를 건드리지 않고 `cva-dayline-*` 전용 무료 Google Cloud 프로젝트 1개와 제한된 YouTube Data API v3 읽기 키를 자동 생성·재사용)로 봇 차단 없이 800편+ 1년 전수를 수 초 내에 수집합니다. `gcloud` 미설치·ToS 미동의·프로젝트 한도 초과·할당량 소진·미수집 잔여 시에는 자동으로 **`2순위 yt-dlp 2단계 무키 고속 목록 우선 수집 → 상세 보강` → `3순위 내장 스크립트 직접 수집(공개 채널 탭 ytInitialData + Watch Player 파서)` → `4순위 공개 RSS 피드 + 자동 재개` → `5순위 AI(LLM) 직접 수집(youtube-missing-export → youtube-import / Studio 버튼)`** 순서로 폴백합니다. (CAPTCHA·`/sorry/` 우회·쿠키 읽기 금지, `oEmbed`·목록 실존 검증 통과 건만 반영.)
- AI 검토에는 로컬 파일과 터미널을 사용할 수 있는 도구가 필요합니다. 공개 기록 수집과 달력 열기는 직접 실행할 수 있습니다.

---

<a id="quickstart"></a>
## 첫 1년 결산 만들기

이미 DAYLINE을 연결한 AI에서는 **치지직 주소와 유튜브 채널 주소**만 보내세요. 다시보기 전용 채널이 있으면 주소를 하나 더 붙이세요. AI가 달력을 먼저 열고 바탕화면 설치와 자동 갱신을 따로 묻습니다. 두 항목 모두 건너뛸 수 있습니다.

처음이라면 파일과 터미널을 쓸 수 있는 AI 도구에 아래 요청을 보내세요. 검증한 패키지를 이미 풀었다면 저장소 주소 대신 그 폴더를 지정하세요. 에이전트는 [실행 지침](skills/cva-dayline/SKILL.md)을 따라 별도 폴더에 달력을 만듭니다. 채팅만 가능한 환경에서는 로컬 실행이 지원되지 않습니다.

> https://github.com/ttaem00/CVA-Dayline 의 1.2.2 패키지로 최근 1년 방송 달력을 만들어 줘.
> 치지직 [채널 주소], 유튜브 편집본 [채널 주소], 유튜브 다시보기 [있으면 채널 주소].
> 별도 유료 API 없이 원방송-유튜브 다시보기·편집본 연결과 대회·서버·합방·같이보기·스토리(`#map-events`) 분류까지 첫 회에 같이 정리해 주고, 달력·카페 대문·기간 탐색·타임라인과 달력 구독을 열어 준 다음 Windows 달력 설치와 자동 갱신 등록을 각각 물어봐.

다시보기 채널이 없으면 그 항목을 빼세요. 한 유튜브 채널에 두 종류의 영상이 섞여 있으면 편집본 주소 한 번만 적으세요. 채널이 제공하는 방송 이력 파일도 함께 줄 수 있습니다. 공개 채널을 찾을 수 없는 플랫폼은 직접 보관한 방송 기록 파일이 필요합니다.

<a id="cli-plugins"></a>
### AI 도구에 연결하기 (선택)

아래 네 도구에 맞춘 설정 파일과 사용 예를 제공합니다. 각 도구의 새 계정에서 설치부터 실행까지 전 과정을 확인한 것은 아닙니다. 설치된 버전에서 명령을 지원하는지 먼저 확인하세요.

| 도구 | 패키지 폴더에서 실행하는 예 |
| --- | --- |
| [Codex](docs/llm-guides/CODEX_SETUP.md) | `codex plugin marketplace add ./` 다음 `codex plugin add cva-dayline@cva-dayline` |
| [Claude Code](docs/llm-guides/CLAUDE_CODE_SETUP.md) | `claude plugin marketplace add ./` 다음 `claude plugin install cva-dayline@cva-dayline` |
| [Antigravity](docs/llm-guides/ANTIGRAVITY_SETUP.md) | `agy plugin validate . --strict --json` 다음 `agy plugin install .` |
| [Gemini CLI](docs/llm-guides/GEMINI_CLI_SETUP.md) | 설치 안내의 확장 연결 단계를 따르세요. |

설치 명령을 지원하지 않는 환경에서는 이 폴더를 열고 [DAYLINE 스킬](skills/cva-dayline/SKILL.md)을 지정해도 됩니다. 작업공간은 플러그인 밖에 채널별로 분리합니다.

### 직접 실행하기

이미 달력이 열렸다면 같은 작업을 다시 시작하지 마세요. 압축을 푼 폴더에서 아래 명령을 실행합니다. Windows PowerShell에서 스크립트 실행이 허용되면 `node runtime/bin/cva-dayline.mjs` 부분을 `.\dayline.ps1`로 바꾸세요. 서명된 스크립트만 허용하는 등 실행 정책으로 제한된다면 정책을 유지하세요. 이 경우 [검증한 로컬 패키지](#verification)와 [공식 Node.js](https://nodejs.org/en/download) 22.13 이상을 사용해 아래 명령을 그대로 실행할 수 있습니다. `../my-channel`은 패키지 밖의 채널별 작업 폴더입니다. 다른 채널을 만들 때는 새 폴더를 지정하세요. 다시보기 전용 채널이 없다면 `--youtube-vod`와 그 주소를 함께 빼세요.

```sh
node runtime/bin/cva-dayline.mjs recap --workspace "../my-channel" --chzzk "치지직채널주소" --youtube "편집본채널주소" --auto-curate --review --serve --auto-resume
```

- 채널 톤앤매너 스킨 적용 (CSS 직접 수정 금지 · 기본 `intensity: subtle` 은은한 종이 다이어리 톤 유지 + 5개 화면 공통 포인트 색상/라운드/여백/아이콘 + `skinHints.avatarPalette` 대표색 힌트 + 라이트/다크 WCAG `>= 4.5:1` 자동 클램핑 + 공식 플랫폼 로고 색상 보존 + `public-seed.json.gz` 백업/복원 포함): `node runtime/bin/cva-dayline.mjs skin --workspace "../my-channel" --auto` 로 즉시 자동 초안을 만들거나(`init`/`recap`의 `--skin auto|default|<preset>` 지원, 로컬 전용 `/studio/` 이미지 탭의 1클릭 스킨 패널 지원), `--preset ocean-breeze --accent "#0284c7" --intensity subtle --radius soft --density comfortable --icon-style line --hero-pattern sparkles` (`--intensity vivid`로 선명한 배경 틴트 선택, `--list-presets`로 7종 프리셋 확인, `--reset`으로 기본 복원). 헤드리스 원터치(`auto-curate` / `curate-apply`)에서도 `channelPackPatch.skin` JSON 객체로 자동 반영되며 `managerLocked` 스킨은 보존됩니다.

- 별도 다시보기 채널이 메인 유튜브에 추천 등록되어 있으면 `--youtube-vod`를 생략해도 자동으로 감지·연결됩니다(미등록 시에만 `--youtube-vod "다시보기채널주소"`를 추가하세요).
- 기본값(`--youtube-mode auto`)은 저장된 API 키/동의가 있으면 **YouTube Data API v3**를 우선 사용하고, 미연결 시 터미널 프롬프트(`[1/2/3, Enter=1]`)를 안내한 뒤 불가·거부 시 자동으로 **`yt-dlp → 내장 스크립트 직접 수집 → 공개 RSS → LLM 직접 수집`**으로 폴백합니다.

#### Track A (유튜브 다시보기 보유) vs Track B (치지직 다시보기 전용) 매칭 안내

| 환경 | 선택지 / 플래그 | 예상 소요 | 동작 방식 및 주의 |
| --- | --- | --- | --- |
| **Track A** (유튜브 다시보기 있음) | 기본 자동 (`recap`) | 약 3~15분 | 1차 VTT·8kHz 오디오 정밀 대조(`verified_broadcast`) → 2차 3-Layer LLM 하이브리드(쇼츠 + 설명란 600자 + 90일 후보 + 핀포인트 재검증) |
| **Track B — `[1]` 권장 기본** (치지직 다시보기만 있음) | `--chzzk-match-mode record_ai` *(기본값)* | **약 3~10분** | 방송기록·제목·설명란 AI 문맥 매칭(`inferred`) + 최근 60일 AI 지목 후보 `1~3개` 경량 8kHz 오디오 대조 |
| **Track B — `[2-A]` 선택** | `--chzzk-match-mode whisper --stt-scope nominated --confirm-heavy-stt` | **수 시간~수십 시간** | 유력 치지직 VOD 후보만 144p MP4 병렬 추출 → 16kHz WAV → 로컬 Whisper 전사 → VTT 정밀 대조 *(임시 오디오 즉시 삭제, 체크포인트 재개)* |
| **Track B — `[2-B]` 선택** | `--chzzk-match-mode whisper --stt-scope all --confirm-heavy-stt` | **수십 시간~수일** | 재생 가능한 전체 치지직 VOD(60일 만료·19+ 제외) 전수 전사 *(높은 CPU/GPU 점유율 주의)* |

> **로컬 Whisper(STT) 사전 경고:** 유튜브 풀 다시보기가 없는 치지직 전용 채널에서 Whisper를 실행하면 **방송 분량·PC 사양에 따라 어마어마한 시간(GPU 수~수십 시간, CPU 단독 수십 시간~수일)과 높은 CPU/GPU 점유율**이 들 수 있습니다. 비대화형 실행에서는 절대 Whisper를 무단 자동 실행하지 않으며(기본값 `record_ai`), 반드시 `--confirm-heavy-stt` 명시 승인이 필요합니다. 60일 만료·19+ 연령제한 VOD는 Whisper로도 전사할 수 없어 방송기록·AI 문맥 매칭으로 자동 보완됩니다.

`--auto-curate`를 붙이면 PC에 설치된 `codex`/`claude`/`gemini` CLI로 활동·스토리(`#map-events`)와 편집본 원방송 연결까지 한 번에 정리합니다(도구가 없으면 기본 규칙 기반 분류로 시작하며, 나중에 AI 대화나 Studio `자동화` 탭의 **✨ AI 활동·스토리 자동 분류** 버튼으로 실행할 수 있습니다).

### AI 에이전트 실행 시 주의사항 (자주 헷갈리는 핵심 규칙)

| 항목 | 올바른 동작 | 흔한 실수 |
| --- | --- | --- |
| **작업 폴더 (`--workspace`)** | 패키지·캐시 밖의 **채널별 새 폴더** 사용(`../my-channel`) | 플러그인 폴더 안 생성, 다른 스트리머 폴더 재사용 |
| **공식 다시보기 채널** | `--chzzk` + `--youtube`만 주면 추천 등록된 본인 다시보기 채널 자동 연결(단일 채널은 `--youtube`만 1회) | 메인 채널 주소를 `--youtube-vod`에 중복 전달 |
| **비대화형(Non-TTY) API 연결** | 먼저 `setup-youtube-key --workspace W --inspect`(미설치 시 `--install-gcloud`)로 저장 동의 확인 후 `recap` 실행 | 대화형 프롬프트를 기다리며 멈춤 |
| **`ready` 출력 이후** | 첫 `ready` 턴에서 **반드시** Wave 1·2(`--apply-review`) + `curate-export`/`curate-apply --keep-auto` 실행 후 링크 안내 | `ready` JSON만 보고 정리·연결 완료로 오보고 |
| **비게임·업로드일 구분** | `talk`·`저챗`·`미분류`·`드라마`·`애니메이션`·`노래`·`스포츠/월드컵`은 `story`/게임 시리즈 제외(다회차 관전만 `watchparty`) | 업로드일을 방송일로 가정, MV/커버곡을 방송에 억지 연결 |
| **비대화형 Whisper 무단 실행 금지** | 치지직 전용 채널은 기본 `record_ai`로 진행하고, Whisper는 장시간 경고 안내 + 사용자 명시 승인 시 `--confirm-heavy-stt`로만 실행 | 사전 경고 없이 장시간 로컬 STT를 자동 실행 |
| **LLM 단독 매칭 신뢰도 구분** | 파형·자막 검증 없는 LLM 단독 매칭은 `inferred`(추정 원방송, 가짜 시점 금지)로 유지하고, 핀포인트 VTT/오디오 통과 시에만 `verified_broadcast`로 승격 | LLM 단독 추론 결과를 `verified_broadcast`로 위장 |
| **`COVER`/`M/V` vs `LIVE CLIP`** | `【COVER】`·`Official M/V`·`Band Ver.`·`BGM`·`歌ってみた`·`Teaser`는 `standalone`으로 격리하되, 방송 활동 `LIVE CLIP`은 보호해 원방송과 연결 | `【활동명 LIVE CLIP】` 같은 실제 방송 무대 클립을 단독 음원으로 오분류 |
| **정적 내보내기 보안** | `export-static` 결과물만 배포 (`.env.local`, `dayline.sqlite`, `.tools/`, `/studio/` 자동 제외) | 작업 폴더 전체를 공개 호스팅에 업로드 |

`--serve`에서 처음으로 `ready`가 나오면 **`links.calendar`의 전체 주소를 여세요.** 방송이 있는 마지막 달이 보입니다. `no_records`에 `links.progress`가 있으면 그 주소에서 Studio의 수집 상태를 확인하세요. `statusUrl`은 같은 상태를 JSON으로 보여 줍니다. `youtubeResume`이 남아 있으면 명령을 중복 실행하지 말고 후속 결과를 기다리세요.

유튜브 수집이 일시 제한된 경우, 새 달력에 유튜브 채널 ID(`UC…`)를 입력했다면 먼저 확인된 치지직 기록을 볼 수 있습니다. `@핸들`은 제한이 풀린 뒤 채널을 확인합니다. 날짜를 눌러 제목과 시간을 확인하고, 기록 찾기에서 게임이나 제목을 검색하세요. 상단의 기간 탐색과 타임라인에서 같은 시기를 이어 볼 수 있습니다. `links.search`, `links.period`, `links.timeline`으로도 바로 이동합니다.

결과의 `workspace`에 나온 **작업 폴더의 전체 경로**를 보관하세요. 브라우저 탭을 닫아도 수집을 시작한 터미널이 실행 중이면 목록과 자막은 계속 갱신됩니다. 터미널을 닫았거나 PC를 다시 켰다면 [수집을 이어가는 방법](#resume-collection)을 확인하세요. 수집이 끝나도 방송이 없으면 채널 주소와 연도를 확인하세요.

### 달력에서 방송과 업로드를 구분하는 방법

날짜 오른쪽의 재생 표시는 유튜브 본채널, 되감기 표시는 다시보기 채널을 가리킵니다. 같은 날 두 채널에 영상이 올라오면 둘 다 표시합니다. 휴방일에도 업로드를 볼 수 있습니다. 채널은 등록된 주소로, 편집본·쇼츠·다시보기는 영상 내용으로 구분합니다.

날짜를 열면 이날 방송과 연결된 다시보기부터 볼 수 있습니다. 이날 업로드한 영상은 별도로 모입니다. 다시보기 제목에 방송일만 있고 연결이 불확실한 영상은 원방송으로 집계하지 않습니다.

### 어떤 자료가 연결되나요?

| 자료 | 달력에 반영하는 기준 |
| --- | --- |
| 치지직 방송 | 한국 시각 오늘까지 12개월의 실제 방송을 읽습니다. 특정 연도는 `--year 2025`로 지정합니다. 전날 방송이 자정을 넘겼으면 이어진 시각과 원방송을 표시합니다. 근거가 있는 추정 휴방은 기본으로 ‘휴방’으로 표시합니다. Studio에서 ‘휴방 추정’으로 바꿀 수 있습니다. 내부에는 추정으로 유지하며 기록이 빠진 기간 전체를 휴방으로 채우지 않습니다. |
| 유튜브 편집본 | `--youtube`로 채널 주소 또는 핸들을 받습니다. 영상 게시일과 방송일을 구분합니다. 연결 근거가 부족한 영상은 기록 찾기에서 독립 영상으로 볼 수 있습니다. |
| 유튜브 다시보기 | `--youtube-vod`는 별도 다시보기 채널이 있을 때만 지정합니다. 제목의 날짜, 실제 시작 시각, 길이와 자막을 대조합니다. 시각을 확인할 수 없는 영상에 임의의 방송 시각을 붙이지 않습니다. |
| 외부 방송 이력 | 최근 90일이 포함된 치지직 달력을 만들 때 같은 채널의 Chhez 공개 이력도 조회합니다. 외부 이력 조회는 `--history off`로 끌 수 있습니다. 접근이 제한되면 해당 조회만 중단하고 결과에 이유를 표시합니다. `--history "방송.csv"` 또는 채널별 Chhez 내보내기 JSON도 사용할 수 있습니다. 같은 방송은 중복 등록하지 않으며 치지직 원본과 일치할 때 누락된 게임 전환을 보완합니다. 이미 만든 달력은 `recap --workspace "../my-channel" --existing --history "방송.csv"`로 보완합니다. |

**기존 달력에 방송 제목·게임 전환 불러오기**

```sh
node runtime/bin/cva-dayline.mjs recap --workspace "../my-channel" --existing --history chhez
```

CHHEZ의 CSV 요약과 같은 채널의 공개 시각별 이력을 대조합니다. 기존 도구가 없다면 채널의 `.tools` 폴더에 Playwright를 준비하고 Chrome 또는 Edge를 사용합니다. 두 브라우저가 모두 없으면 [Chromium](https://playwright.dev/docs/browsers)을 같은 위치에 받습니다. 임시 브라우저는 종료 후 닫습니다. 기존 프로필이나 로그인 정보는 쓰지 않습니다. 브라우저를 준비할 수 없으면 공개 페이지를 직접 조회하며, 제공자 제한이 발생하면 중단합니다.

결과의 `sources.history`에서 이력을 읽은 방식(`reader`), CSV 전체 행 수(`csvRows`), 종료를 대조한 건수(`csvMatched`), 새 방송(`added`)과 보완된 기존 방송(`enriched`)을 확인할 수 있습니다. 달력에서 방송일을 누르고 **방송 흐름**을 열면 변경 시각별로 표시됩니다. CSV 파일만 따로 가져오면 관측별 내용은 복원되지 않습니다.

유튜브 본채널과 다시보기 채널을 구분해 공개 목록을 확인합니다. [yt-dlp](https://github.com/yt-dlp/yt-dlp)가 없으면 공식 배포 파일의 SHA-256을 검증해 채널 폴더에 준비합니다. 명시된 원본 링크와 공개 자막을 대조하고 확정과 추정을 구분합니다. 여러 날의 방송을 묶은 긴 편집본은 방송 중 제목이 바뀐 시각과 자막 속 발언까지 대조합니다. 일부 구간이 일치해도 편집본 전체의 출처가 확인된 것은 아닙니다. 원본 주소를 확인해도 재생 위치가 확인되지 않은 경우 시각을 만들지 않습니다. 비공개·누락·요청 제한으로 연결되지 않은 영상은 결과에 따로 남습니다. 유튜브가 전체 요청을 제한하면 같은 PC 계정에서 실행하는 다른 채널의 연간 수집도 기한까지 기다립니다. 공용 캐시에는 재시도 시각만 저장합니다. 대기 중 채널 ID 주소로 시작하면 치지직 기록을 먼저 정리할 수 있습니다. 새 유튜브 핸들 주소의 소유자는 제한이 풀린 뒤 확인합니다.

### 자막이 없을 때 원방송 찾기

현재 대화의 AI가 자막을 받기 전에 **편집본 제목과 설명을 그 기간의 전체 방송 기록과 대조**합니다. 예를 들어 방송이 끝날 때 제목이 바뀌었어도 중간에 기록된 대진과 출연진으로 같은 경기를 찾을 수 있습니다. 제목에 같은 단어가 없어도 됩니다. 다른 회차와 구별하기 어렵다면 보류합니다.

`--review --auto-resume`으로 목록을 수집할 때 만드는 `state/annual-review.json`의 `mode`가 `context-first`이면 이 검토를 위해 자막을 받거나 동료 방송을 조회하지 않습니다. AI는 수집 대기 중 같은 작업 폴더에서 [검토 결과 적용](skills/cva-dayline/SKILL.md#검토-결과-적용) 절차로 근거를 반영할 수 있습니다. `sweepStartedAt`이 있으면 `preparedAt`부터 24시간 안에 검토 결과를 적용하세요. 기한이 지나면 수집 대기 중이나 종료 후에 같은 폴더와 연도로 `--existing --review`를 실행해 자료를 갱신하세요. 다른 모델을 호출하거나 결제하지 않으며, AI가 응답하지 않아도 수집기는 남은 자막을 일정에 맞춰 확인합니다.

`confirmed`는 직접 근거가 있는 연결이고, `inferred`는 문맥 등으로 추정한 연결입니다. `unlinked`는 아직 원방송을 찾지 못한 영상입니다. 문맥만으로 장면 시각을 표시하지 않습니다.

다시보기는 이번 기간에 게시돼도 원방송이 더 오래됐을 수 있습니다. `sources.replayDates.outsideRangeUnlinked`는 원방송 날짜가 모두 집계 시작일보다 이른 미연결 영상 수입니다. `pending`은 날짜가 없거나 이번 기간에 추가 확인할 영상 수입니다. 제목이나 게시 날짜만으로 휴방이나 원방송을 확정하지 않습니다.

`--serve`로 온라인 수집(`--chzzk`, `--fetch-youtube`, `--fetch-captions`)을 실행하면 `--auto-resume`가 기본 활성화되며(단일 실행은 `--no-auto-resume`, 수집 경로는 `--youtube-mode <fast|instant|public|login|api|auto>` 및 호환 별칭 `trickle` 지정 가능), 방송 기록이 처음 확인되는 시점에 달력을 볼 수 있습니다. 첫 수집이 비었어도 자동 대기가 남아 있으면 수집 창을 유지하세요. 이후 기록이 복원되면 `--serve`가 달력 주소를 출력합니다. 수집 창을 열어 두면 첫날로 고정한 1년 범위에서 공개 영상과 라이브 목록을 계속 확인합니다. 원터치 실행 시 1년 전수 수집(`fast`), 쇼츠 포함(`--include-shorts` 기본 활성, 제외는 `--no-shorts`), CHHEZ 이력 보강, 게임 대표 이미지, AI 활동·스토리 분류 및 원방송 연결(`--auto-curate --full` 기본 활성)이 모두 기본값으로 켜집니다. 기간 탐색(`/period/`)과 타임라인(`/timeline/`)도 기본 `기간 전체 영상`으로 열리며 `추천 선별`로 전환할 수 있습니다. 최근 RSS 영상 수로 1년 수집을 마치지 않습니다. 비공개·회원 전용 영상은 대상에서 제외합니다. 영상 수에 따라 수일이 걸릴 수 있습니다.

- 사용자 선택은 **공개 자료로 시작하기**(권장 기본 `--youtube-mode fast` 또는 빠른 목록 미리보기 `--youtube-mode instant`), **Google 계정 연결하기**(`--youtube-mode login`), **기존 API 키 사용하기**(`set-api-key` + `--youtube-mode api`)로 나뉩니다.
- `--youtube-mode fast`: 슬라이스당 최대 800편씩 커서를 전진시키며 무키 상세정보를 약 250ms 간격으로 연속 보강합니다. 다음 슬라이스·재개 대기는 최소 30분, 요청 제한 시 최소 6시간과 서버가 지정한 시간 중 더 긴 시간을 기다립니다.
- `--youtube-mode instant`: 1차에서 공개 목록을 빠르게 열어 달력을 먼저 표시한 뒤 후속 배치·백그라운드에서 무키 공개 상세정보를 보강합니다.
- `--youtube-mode public`(및 자막 대조 단계): 묶음당 상세정보 1편(자막 대조는 묶음당 최대 8건 또는 3분)을 확인하며, 묶음 사이에 최소 30분, 요청 제한 시 최소 6시간과 서버가 지정한 시간 중 더 긴 시간을 기다립니다. 다른 달력과도 이 대기를 공유합니다.
- `state/youtube-resume.json`의 `waiting`은 대기 중, `collecting`은 수집 중입니다. `nextAt`은 UTC 기준 다음 확인 시각입니다. `catalog.listed`는 기간을 판별하기 전 목록 수이고, 실제 저장 수와 원방송 연결 수는 `videos`에서 확인합니다. `catalog.exhausted`가 참일 때 조회 가능한 목록의 끝 또는 각 탭에서 연간 시작일 전의 연속 8편을 확인한 상태입니다. 이 경계는 업로드 순서를 전제로 합니다.
- `complete`는 조회할 대상이 소진됐다는 뜻입니다. 공개 자막이 없거나 원방송을 특정하지 못한 편집본은 남을 수 있습니다. `needs_review`는 목록 도구를 확인해야 하는 상태입니다. 자동화 중 다른 수집을 겹쳐 실행하지 마세요.
- `--serve --auto-resume`으로 연 달력과 Studio에서 **유튜브 저장 편수**를 누르면 기간과 영상 종류별 건수를 볼 수 있습니다. 목록·자막 확인 중에는 저장 편수가 늘어날 수 있습니다. 다음 확인 시각은 한국 시간이며, 외부 제한이 이어지면 더 늦어집니다.
- 일부 탭만 일시적으로 실패하면 그 탭은 2시간부터 최대 하루 간격으로 다시 확인합니다. 같은 실행에서 정상 목록은 최대 하루 재사용하며 필요한 탭의 조회 범위만 늘립니다. 접근 제한은 모든 탭과 자막 수집에 우선합니다.

<a id="resume-collection"></a>
### 수집을 이어가는 방법

**터미널을 닫거나 Ctrl+C를 누르면 이 명령의 수집과 로컬 서버가 멈춥니다.** PC를 다시 켜도 자동으로 시작되지 않습니다. 먼저 기존 수집 명령이 종료됐는지 확인하세요.

- **달력이나 Studio를 다시 열었다면** 유튜브 저장 편수를 펼치고 **수집 이어가기**를 누르세요. 위젯에서는 Studio로 이동하세요. 이 달력에 저장된 연도와 채널로 이어가며 이전 대기 시각을 지킵니다. 이미 수집 중이면 재개 버튼은 나타나지 않습니다. 수집을 재개한 앱이나 터미널은 열어 두세요.
- **처음 명령이 있다면** 같은 폴더에서 그대로 다시 실행하세요. 주소와 채널 역할, 이름, 연도, 이력 설정을 유지하세요. 채널 확인 중에 멈춰 작업 기록이 아직 없다면 원래 주소가 필요합니다.
- **패키지를 옮겼거나 처음 명령을 모른다면** 기존 작업 폴더에 등록된 채널과 역할을 확인하세요. 유튜브 수집이 진행 중이었고 `state/youtube-resume.json`에 기록이 남아 있으면 아래 명령으로 이어갑니다. `../my-channel`을 보관한 전체 경로로 바꾸고 처음에 쓴 `--year`와 `--no-tool-downloads`가 있다면 다시 붙이세요.

```sh
node runtime/bin/cva-dayline.mjs recap --workspace "../my-channel" --existing --fetch-youtube --review --serve --auto-resume
```

기존 기록이 있으면 먼저 달력이 열리고, 대기 시간이 지나면 저장된 목록 또는 자막 단계에서 계속합니다. **새로 출력된 `links.calendar` 주소**를 여세요. 저장한 자료만 보려면 `node runtime/bin/cva-dayline.mjs recap --workspace "../my-channel" --existing --serve`를 사용하세요. 연도를 지정했다면 같은 `--year`를 붙이세요.

**AI 대화가 끝나면** 수집기가 계속 실행되더라도 새 자료의 AI 검토는 멈춥니다. 영상 목록과 자막 수집, 규칙에 따른 원방송 대조는 수집기가 맡습니다. 새 편집본까지 AI로 검토하려면 파일과 터미널을 사용할 수 있는 도구에 아래 요청을 보내세요.

> 기존 DAYLINE 작업 폴더 ‘[전체 경로]’에서 다시 수집하지 말고 같은 기간의 최신 연간 검토 자료로 새 원방송 연결과 게임 분류를 검토해 줘.

### 필요한 자료만 직접 보완하기

자동 수집을 켜 두었다면 아래 수동 명령을 병행하지 마세요. 오래 걸린 수집의 시작일과 종료일은 검토 자료에 적힌 날짜를 사용하세요.

수동 모드에서 유튜브 영상이 0편이면 먼저 결과의 `youtubeResume`을 확인하세요. `stage`가 `catalog`이면 `recap --workspace "../my-channel" --existing --fetch-youtube --review`로 등록된 유튜브 채널의 목록과 상세정보를 다시 받고 자막 대조를 이어갑니다. 치지직과 CHHEZ를 다시 조회하지 않습니다. `retryAtKst`가 있으면 그 시각 이후에 시도하세요. 같은 연도와 도구 설치 설정은 `args`에 보존됩니다. 처음에 @핸들을 확인하는 중 제한되면 `--auto-resume`은 폴더를 만들기 전에 대기하고 제한이 풀리면 다시 확인합니다. 기다리는 동안 다음 시각은 콘솔에만 표시됩니다. 중간에 종료했다면 원래 주소로 다시 실행하세요.

기존 달력에서 `recap --workspace "../my-channel" --existing --review`로 제목과 방송 변경 이력을 먼저 검토할 수 있습니다. 저장한 자막까지 대조하려면 `recap --workspace "../my-channel" --existing --match-captions --review`를 사용하세요. 이 명령은 오프라인에서 기존 후보와 자막을 포함한 상세 자료를 만듭니다.

온라인으로 공개 자막을 추가 조회하도록 허용한 경우에만 `recap --workspace "../my-channel" --existing --fetch-captions --review`를 실행합니다. 한 번에 최대 8건 또는 3분까지 시도합니다. 한 영상의 상세정보를 못 읽어도 다른 공개 영상의 자막을 계속 확인합니다. 서비스에서 요청을 제한하면 중단하고 저장된 자막만 대조합니다. `sources.captions`에 시도·보유·원본 대조·연결 수가 따로 표시됩니다. `limited`가 참이면 추가 요청을 멈추세요. `blockedUntilMs`는 다시 시도할 수 있는 가장 이른 시각입니다.

`--no-tool-downloads`는 새 도구 설치를 생략합니다. `state/vtt-cache`의 제작자 자막과 자동 자막, 기존 VTT·SRT·JSON3를 재사용합니다. 원본 자막이 없는 편집본의 대사는 회차 검토용입니다. 편집본 안의 시각을 방송 시각으로 쓰지 않습니다. 공식 채널의 방송일과 길이로 추정한 게임은 `inferredGames`에 따로 집계합니다.

게임 이미지만 보충하려면 `recap --workspace "../my-channel" --existing --fetch-artwork`를 실행합니다. 기존 그림을 유지하고 방송 카테고리와 일치하는 공식 이미지를 먼저 찾습니다.

VODmatch는 공개 한국어 자막 또는 채널 폴더 `state/vtt-cache`에 둔 `유튜브영상ID.ko.vtt`, `치지직영상번호.vtt`를 대조합니다. 기존 yt-dlp JSON3와 영상 ID가 일치하는 VODMatch ASR 자막도 같은 폴더에서 읽습니다. 원방송일, 명시된 풀영상 링크, 합방 참가자와 동료 방송 시각은 별도 단서로 대조합니다. 문맥으로 추정한 연결에는 검증된 자막 구간을 붙이지 않습니다.

- 다른 채널의 폴더는 재사용하지 않습니다. 기존 채널에 연결할 유튜브 주소를 바꾸는 경우에는 별도 폴더에서 결과를 비교하세요.
- 다른 플랫폼이라면 방송인이 제공한 기록을 UTF-8 JSON 배열로 준비합니다. 예시는 `[{"startAt":"2025-11-05T18:00:00+09:00","endAt":"2025-11-05T20:00:00+09:00","title":"가을 합방","category":"소통"}]`입니다. `node runtime/bin/cva-dayline.mjs recap --workspace "../other-channel" --name "방송인" --records "방송기록.json" --year 2025 --serve`로 새 폴더에 가져옵니다. 게시 날짜만 있는 영상으로 방송 시간을 추정하지 않습니다.

<a id="auto-update"></a>
## 결산을 보고 나서 고르는 두 가지

| 선택 | 바뀌는 점 |
| --- | --- |
| 바탕화면 달력 | Windows에서 같은 달력을 WebView2 창으로 엽니다. 소스에서 처음 빌드할 때 .NET SDK가 필요합니다. 로그인 시 자동 시작은 별도 선택입니다. |
| 자동화 | 연결된 채널의 새 방송 수집과 AI를 이용한 내용 정리를 구분합니다. 수집할 채널이 없는 기록 파일은 새 자료가 필요합니다. |

둘 다 건너뛰어도 기존 결산은 유지됩니다. 정기 수집은 `daemon`이 실행되는 동안 작동합니다. `service-config`로 운영체제별 등록·해제 명령을 확인합니다. AI 정리는 현지 실행 시각과 도구 한 가지, 자료 전송 범위와 사용 비용을 확인한 뒤 결정하세요. 아래 명령은 Windows 예약 설정을 미리 봅니다.

```sh
node runtime/bin/cva-dayline.mjs automation-config --workspace "../my-channel" --llm codex --time 12:00 --timezone Asia/Seoul
```

### 주기적 보정 스킬 (`cva-dayline-reconcile` · `reconcile`)

편집본 업로드 직후 자막이 아직 생성되지 않았거나 다시보기 채널에 풀영상이 수일~수주 뒤에 올라오는 경우를 위해, 기존 작업공간의 미연결 영상·지연 자막·오잠금(`agentStandaloneLocked`)을 안전하게 재점검하는 전용 스킬([`skills/cva-dayline-reconcile/SKILL.md`](skills/cva-dayline-reconcile/SKILL.md))과 `reconcile` 명령을 기본 제공합니다.

```sh
# 호스트 AI와 함께 점검·보정 (미해결 항목만 state/reconcile-corpus.json으로 내보냄)
node runtime/bin/cva-dayline.mjs reconcile --workspace "../my-channel" --months 12 --llm none

# 헤드리스 CLI 자동 보정 (신규 다시보기·다중 컷 VTT 매칭 + AI 정리)
node runtime/bin/cva-dayline.mjs reconcile --workspace "../my-channel" --months 12 --llm auto
```

Codex Automation 및 Antigravity sidecar 예약 템플릿은 자동으로 `reconcile` 절차를 호출합니다. 미확인/후보 부족 영상은 단독 영상으로 잠그지 않아 다음 보정 주기에서 다시보기가 올라오면 자동 연결됩니다.

예약과 해제에는 `--llm codex`, `--llm claude`, `--llm gemini` 중 한 가지를 지정하세요. `--llm all`은 설정 파일을 준비하거나 미리 볼 때만 사용합니다. Antigravity는 `--write`로 설정을 만든 뒤 호스트에서 활성화하고 해제합니다. 결산 명령은 예약, 시스템 설치, 외부 공개를 실행하지 않습니다.

- **등록** 위의 명령 끝에 `--install`을 붙인 뒤 Windows 작업 스케줄러에서 실행 경로와 다음 실행 시각을 확인하세요. 실행 시각은 PC 현지 시간 기준입니다.
- **ZIP 업데이트** 새 폴더에 압축을 풀었다면 기존 작업공간의 절대 경로, 같은 도구와 시각으로 새 폴더에서 `--install`을 다시 실행하세요. 등록된 작업이 이전 ZIP 폴더 안의 파일을 가리킬 수 있습니다. 전용 Node를 사용한다면 작업공간 옆의 `.dayline-tools`를 유지하세요. 설정 파일로 연결한 호스트는 새 설정을 다시 불러오세요.
- **해제** 같은 작업공간과 도구로 `--install` 대신 `--uninstall`을 사용하세요. 다른 작업공간의 같은 이름 예약은 유지됩니다.

시스템에 Node가 없는 Windows에서 전용 Node를 이미 준비했다면 PowerShell에서 아래처럼 설치 경로를 갱신할 수 있습니다. 작업공간은 실제 기존 폴더로 바꾸세요.

```powershell
.\dayline.ps1 automation-config --workspace "$HOME\Dayline\my-channel" --llm codex --time 12:00 --install
```

## Dayline Studio · CLI 직접 편집 · 합방 조율 · 바탕화면 위젯 (`studio-and-widget`)

<a id="studio-and-widget"></a>

```bash
# 한 줄 메모로 여러 일정 등록
node runtime/bin/cva-dayline.mjs plan-smart-add --workspace ../my-channel --text "수 7시 저챗, 목 휴방, 토 8시 마크 합방(미정)"

# 네이버 카페 공지 게시판 자동 감시 등록 (쿠키/스토리지 비접근)
node runtime/bin/cva-dayline.mjs cafe-watch --workspace ../my-channel --url "https://cafe.naver.com/f-e/cafes/<ID>/menus/<MENU>" --author "매니저"

# 과거 방송기록 · AI 큐레이션 · 활동 그룹 · 아트워크 보정 (시드 복원에서도 보존)
node runtime/bin/cva-dayline.mjs curation-edit --workspace ../my-channel --broadcast "chzzk:12345" --display-title "마크 합방 1일차" --what-happened "생존 서버 첫날" --locked true
node runtime/bin/cva-dayline.mjs artwork-set --workspace ../my-channel --game "마인크래프트" --file ./cover.webp

# Windows 바탕화면 달력 위젯 (self-contained 빌드 · 정품 .ico · 바탕화면/시작 메뉴 Dayline 달력.lnk 설치)
node runtime/bin/cva-dayline.mjs widget --workspace ../my-channel --build --port 18791
```

---

## 무결성 검증 · 보안 및 프라이버시 (`verification`)

<a id="verification"></a>

- 2026년 12월 16일에 버전 번호를 1.0.0으로 다시 시작했습니다. 이전 버전을 사용했다면 기존 채널 폴더를 백업하고 새 ZIP을 다른 폴더에 풀어 주세요. 기존 채널은 `node runtime/bin/cva-dayline.mjs recap --workspace "채널 폴더" --existing --serve`로 엽니다.
- [릴리스 페이지](https://github.com/ttaem00/CVA-Dayline/releases/tag/v1.2.2)에서 ZIP과 SHA256SUMS.txt를 받으세요. Windows에서는 `Get-FileHash .\CVA-Dayline-1.2.2.zip`의 결과를 대조한 뒤 새 폴더에 압축을 푸세요.
- `python verify_release.py`를 실행하면 파일 목록과 SHA-256, 버전(`1.2.2`), 출처 푸터와 일부 비밀키 패턴을 확인합니다. 공개하기 전에는 개인 정보나 비공개 자료가 없는지 별도로 확인하세요.
- **웹 루트 격리**: `.env.local`(YouTube API 키), `.tools/`(`yt-dlp`), `state/dayline.sqlite`는 모두 웹 루트(`web/`) 밖에 저장되며 `.gitignore`로 Git 커밋이 차단됩니다.
- **루프백 전용 바인딩 및 Studio 4-레이어 보호**: 로컬 HTTP 서버는 `127.0.0.1`에만 바인딩되고 `/studio/` · `/api/studio/*` 쓰기 요청은 루프백 소켓·`Host`·`Origin`/`Sec-Fetch-Site`·세션별 CSPRNG CSRF 토큰(`X-Dayline-Studio-Token`)을 모두 검증합니다. 정적 빌드(`export-static`)에는 Studio 파일이 0건입니다.
- **위젯 유령 락 차단 & 네이버 카페 비접근 원칙**: Windows 위젯은 실제 인터랙티브 데스크톱(`WinSta0\Default`)에서만 단일 인스턴스 락을 점유하며, 네이버 카페 감시는 브라우저 쿠키와 스토리지에 절대 접근하지 않습니다.
- **세부 정책 문서**: [SECURITY.md](SECURITY.md) · [PRIVACY.md](PRIVACY.md) · [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) · [CHANGELOG.md](CHANGELOG.md)

---

## 이용허락 (`license`)

<a id="license"></a>

`CVA-Dayline`은 **`TTaem CVA Source-Available License 1.1`** ([`LICENSE`](LICENSE) 전문 확인)을 따릅니다.

- **스트리머·편집자·매니저 본인 채널 무료**: 수익화된 스트리머 채널을 포함해 개인 방송인 및 담당 팀이 **자기 채널의** 방송 달력·검색·기간 탐색·타임라인 페이지를 구축하고 직접 호스팅·공개하는 용도는 별도 서면 허가 없이 자유롭게 무료로 사용할 수 있습니다.
- **제3자 상업 호스팅 제한**: 타인 채널을 대행해 유료 SaaS·구독형 멀티테넌트 서비스를 운영하는 등 상업적 재배포·호스팅에는 권리자의 별도 서면 허가가 필요합니다.
- **출처 표시 보존**: 생성되는 웹 페이지와 배포본에 포함된 `#cva-dayline-attribution` (`cva-logo.svg` 및 `ttaem.com`, `CVA-Dayline`, `CVA-Loki` 링크)을 임의로 제거하거나 가릴 수 없습니다.
