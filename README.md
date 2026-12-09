<p align="center">
  <img src="docs/assets/readme-hero.svg" width="1200" alt="CVA-Dayline 1.2.1 — 방송 일정과 다시보기를 한눈에 정리하는 스트리머 전용 달력·Dayline Studio·합방 조율·바탕화면 위젯 도구" />
</p>

<h1 align="center">CVA-Dayline 1.2.1</h1>
<p align="center"><strong>치지직·유튜브 12개월 방송 이력을 달력·검색·기간 탐색·타임라인으로 엮고, 로컬 Dayline Studio 편집 · 합방 시간표(/meet/) · 24/7 상시 폴러 · Windows 바탕화면 달력 위젯까지 제공하는 멀티 AI 플러그인·독립 실행 도구</strong></p>

<p align="center">
  <a href="https://ttaem.com"><img src="docs/assets/cva-logo.svg" width="220" alt="TTaem CVA 원본 로고" /></a><br />
  <a href="https://ttaem.com">ttaem.com</a> · <a href="https://ttaem.com/schedule/chamcham2/">실제 운영 레퍼런스 미리보기</a> · <a href="https://github.com/ttaem00/CVA-Loki">CVA-Loki AI 요약 도구</a>
</p>

<p align="center">
  <a href="plugin.json"><img alt="버전 1.2.1" src="https://img.shields.io/badge/버전-1.2.1-EF9638?style=flat-square" /></a>
  <a href="#requirements"><img alt="Node.js 22.13+" src="https://img.shields.io/badge/Node.js-22.13%2B-339933?style=flat-square" /></a>
  <a href="#quickstart"><img alt="npm 설치 불필요" src="https://img.shields.io/badge/npm%20설치-불필요(내장%20SQLite)-2563EB?style=flat-square" /></a>
  <a href="#cli-plugins"><img alt="4대 AI CLI 지원" src="https://img.shields.io/badge/AI%20CLI-Codex%20·%20Claude%20·%20Antigravity%20·%20Gemini-8B5CF6?style=flat-square" /></a>
  <a href="#auto-update"><img alt="무과금 0-LLM 자동 갱신" src="https://img.shields.io/badge/자동%20갱신-0--LLM%20데몬%20·%20Pages-0891B2?style=flat-square" /></a>
  <a href="LICENSE"><img alt="이용허락: 소스 공개형 1.1" src="https://img.shields.io/badge/이용허락-소스%20공개형%201.1-64748B?style=flat-square" /></a>
</p>

<p align="center">
  <a href="#quickstart"><strong>바로 시작</strong></a> ·
  <a href="#cli-plugins">4대 AI CLI 연결</a> ·
  <a href="#onboarding-6steps">6단계 온보딩</a> ·
  <a href="#auto-update">무과금 자동 업데이트</a> ·
  <a href="#verification">무결성 검증</a> ·
  <a href="#license">이용허락(수익화 채널 무료)</a>
</p>

<table align="center">
  <tr>
    <td align="center"><a href="https://chzzk.naver.com/"><img src="docs/assets/chzzk-logo-ko.png" height="84" alt="치지직 공식 한글 로고" /></a></td>
    <td align="center"><a href="https://www.youtube.com/#gh-light-mode-only"><img src="docs/assets/youtube-logo.png" height="84" alt="YouTube 공식 로고" /></a><a href="https://www.youtube.com/#gh-dark-mode-only"><img src="docs/assets/youtube-logo-dark.png" height="84" alt="YouTube 공식 로고" /></a></td>
  </tr>
  <tr>
    <td align="center"><strong>CHZZK 방송 · VOD 기록</strong></td>
    <td align="center"><strong>YouTube 편집본 · 쇼츠 · 다시보기</strong></td>
  </tr>
</table>
<p align="center"><strong>치지직·유튜브 대상 비공식 소스 공개(Source-Available) 도구</strong><br />네이버·치지직, Google·YouTube가 제작·운영하는 공식 서비스가 아니며 제휴·후원·보증 관계가 없습니다.</p>

> **실제 운영 중인 레퍼런스 미리보기:** [`https://ttaem.com/schedule/chamcham2/`](https://ttaem.com/schedule/chamcham2/) 에서 달력·검색, 기간 탐색(`/period/`), 연간 타임라인(`/timeline/`)의 실제 동작을 바로 확인하실 수 있습니다.

---

## CVA-Dayline이 하는 일

`CVA-Dayline`은 스트리머 이름과 채널 주소(치지직·유튜브 `@핸들`)만 넣으면 **12개월 치 방송·영상 기록**을 모아 3가지 웹 화면을 자동으로 만들어 줍니다.

| 화면 / 기능 | 제공 내용 |
| --- | --- |
| **방송 달력 · 검색 (`/`)** | 날짜별 방송 제목·카테고리·다시보기 링크·유튜브 편집본·쇼츠 통합 조회 및 즉시 검색 |
| **기간 탐색 (`/period/`)** | 수확체감 기반 채널 맞춤 추천 점수(`scoring-profile`), 핵심 방송 캐러셀, 게임·합방·쇼츠 필터 |
| **연간 타임라인 (`/timeline/`)** | 1년 방송 흐름 가로 스크롤 탐색, 전체 조망(Overview) 미니 카드 실루엣 & FLIP 확대 전환 |
| **0MB VTT 구간 매칭** | 영상 다운로드 없이 공개 자막(`.vtt`) 8-gram 정렬로 유튜브 편집본의 원본 방송과 실제 구간(초 단위) 자동 연결 |
| **CVA-Loki AI 요약 연동** | 기존 [CVA-Loki](https://github.com/ttaem00/CVA-Loki) 보고서 디렉터리를 지정하면 방송 카드에 AI 요약 링크를 자동 결합 |
| **0-LLM 무과금 자동 갱신** | 초기 1회 온보딩이 끝나면 AI 토큰을 전혀 쓰지 않고 로컬 데몬 또는 GitHub/Cloudflare Pages가 자동 최신화 |
| **Dayline Studio 직접 편집 (`/studio/`)** | 내 컴퓨터 전용(`127.0.0.1:18791`) 4개 목적별 탭(`일정 · 카페 공지` · `방송기록 · 내용 정리` · `합방 시간 맞추기` · `채널 · 게임 이미지`)과 `[🔑 네이버 로그인 창 열기]` 제공 (정적 배포 제외 0건) |
| **When2meet 스타일 합방 조율 (`/meet/`)** | 달력 시간표에서 드래그로 후보 시간을 고르고 `#collab=` 링크 또는 단일 HTML 파일을 디스코드로 공유해 상대방 응답(`DAYLINE-REPLY:...`)을 겹쳐 보고 1클릭 확정 등록 (`collab-find` · `schedule.ics` 포함) |
| **실시간 생방·태그 추적 & 24/7 상시 폴러** | 생방 중 `75초` 간격 방제·카테고리·**방송 태그(`tags`)**·동접 전환 기록, 종료 즉시 다시보기 전 기록 자동 생성, PC 꺼짐 대비 무료 Cloudflare Cron(`init-poller`) 지원 |
| **Windows 바탕화면 달력 위젯** | `cva-dayline widget`으로 바탕화면·시작 메뉴 `Dayline 달력` 바로가기를 만들고 첫 실행 시 화면 앞쪽에 반투명 달력을 띄우며 상단 바(`투명도`·`📌 바탕화면 고정`·`🔒 클릭 잠금`·`✏️ 일정 편집`) 제공 |

---

## 요구 사항 (`requirements`)

<a id="requirements"></a>

- **Node.js `22.13.0` 이상** (내장 `node:sqlite` 모듈을 직접 사용하므로 **`npm install`이 전혀 필요하지 않습니다**)
- **Python `3.10` 이상** (`python verify_release.py` 무결성 검증 실행 시 사용, 표준 라이브러리만 사용)
- 선택: **YouTube Data API v3 무료 키** (`setup-youtube-key` 또는 `set-api-key`로 안전하게 발급·저장, 하루 무료 할당량 내 안정적 수집 권장)
- 선택: **AI 코딩 도우미 CLI 4종 중 1개** (Codex CLI · Claude Code · Antigravity · Gemini CLI — 없으면 터미널 CLI 명령만으로도 동일하게 실행 가능)

---

## README만 보고 처음부터 혼자 설치하기 (`quickstart`)

<a id="quickstart"></a>

처음 내려받은 폴더에서 아래 순서대로 실행하면 외부 인터넷 자료나 추가 검색 없이 바로 로컬 웹 앱(`http://127.0.0.1:18791`)이 열립니다.

### 1) Node 버전 및 배포본 무결성 확인

```bash
node -v        # v22.13.0 이상인지 확인
python verify_release.py
```

`"status": "PASS"`가 출력되면 배포 파일의 SHA-256 해시, 버전 일치(`1.2.1`), 보안/누출 검사까지 이상이 없는 정품 번들입니다.

### 2) 채널 연결 & 초기화 (예: `./my-channel`)

```bash
# 1. 치지직·유튜브 본채널 + 다시보기 전용 채널 자동 탐지
node runtime/bin/cva-dayline.mjs discover-channels \
  --chzzk "https://chzzk.naver.com/<32자리채널ID>" \
  --youtube "https://www.youtube.com/@유튜브핸들"

# 2. 유튜브 무료 API 키 안전 등록 (브라우저 안내 + 숨김 입력 → .env.local 저장)
node runtime/bin/cva-dayline.mjs set-api-key --workspace ./my-channel --open-browser
# (API 키 없이 RSS + 공개 자막으로만 시험하려면 다음 단계에서 --provider keyless 선택)

# 3. 12개월 백필 & 로컬 서버 시작 (127.0.0.1:18791)
node runtime/bin/cva-dayline.mjs setup \
  --workspace ./my-channel \
  --chzzk "https://chzzk.naver.com/<32자리채널ID>" \
  --youtube "https://www.youtube.com/@유튜브핸들" \
  --provider youtube_api
```

잠시 후 터미널에 `http://127.0.0.1:18791` 주소가 표시되면 브라우저로 열어 달력·기간 탐색·타임라인을 바로 확인할 수 있습니다.

---

## 4대 AI CLI 플러그인·스킬 연결 (`cli-plugins`)

<a id="cli-plugins"></a>

직접 명령을 외우기 번거롭다면 아래 4개 AI 코딩 도우미 중 하나에 플러그인을 연결한 뒤 **"이 채널 주소로 CVA-Dayline 세팅해줘"** 라고 말하면 6단계 온보딩을 대화형으로 자동 진행합니다.

| AI 도구 | 포함된 설정 파일 | 설치 · 연결 가이드 |
| --- | --- | --- |
| **Codex CLI** | `.agents/plugins/marketplace.json`, `.codex-plugin/plugin.json`, `.agents/skills/cva-dayline/SKILL.md` | [CODEX_SETUP.md](docs/llm-guides/CODEX_SETUP.md) |
| **Claude Code** | `.claude-plugin/marketplace.json`, `.claude-plugin/plugin.json`, `skills/cva-dayline/SKILL.md` | [CLAUDE_CODE_SETUP.md](docs/llm-guides/CLAUDE_CODE_SETUP.md) |
| **Antigravity** | `plugin.json`, `skills/cva-dayline/SKILL.md`, `rules/AGENTS.md` | [ANTIGRAVITY_SETUP.md](docs/llm-guides/ANTIGRAVITY_SETUP.md) |
| **Gemini CLI** | `gemini-extension.json`, `rules/GEMINI.md`, `skills/cva-dayline/SKILL.md` | [GEMINI_CLI_SETUP.md](docs/llm-guides/GEMINI_CLI_SETUP.md) |

첫 대화 시작 문장 예시:

> *"이 저장소의 `cva-dayline` 스킬 절차대로 스트리머 이름, 치지직 URL `...`, 유튜브 핸들 `@...` 로 6단계 온보딩을 진행하고 로컬 서버(`127.0.0.1:18791`)와 자동 업데이트 설정까지 마무리해줘."*

---

## 6단계 원터치 온보딩 구조 (`onboarding-6steps`)

<a id="onboarding-6steps"></a>

| 단계 | 실행 명령 / 내용 | 핵심 원칙 |
| --- | --- | --- |
| **1. 채널 탐지** | `discover-channels` | 본채널 URL만으로 dedicated 다시보기/풀버전 채널까지 자동 탐색 후 확인 |
| **2. 수집 방식 선택** | `setup-youtube-key` / `set-api-key` 또는 `keyless` | 무료 공식 `youtube_api` 우선 권장(차단 위험 없음, 30일 통계 만료 준수). `keyless` 선택 시 스크래핑 제한 가능성 사전 고지 |
| **3. 12개월 백필 · 활동 아크 정리** | `init` + `sync --full-backfill` → `curate-export` / `curate-apply` | 쇼츠·편집본·다시보기 엄격 분리, 한글 제목 보호, AI가 서버·대회·합방·스토리·같이보기 활동 분류 확정 |
| **4. 채널별 점수 프로파일 보정** | `score-export` → `score-apply` | 채널 규모·업로드 주기·동접/조회수 분포에 맞춘 수확체감 가중치(`scoring-profile.json`) 고정 |
| **5. 0MB VTT 구간 매칭** | `vodmatch-vtt` (+ 필요 시 `vodmatch-export`) | 영상 파일 다운로드 없이 자막(`.vtt`) 8-gram으로 0~120일 → 121~366일 정밀 구간 매칭 |
| **6. 잔여 미연결 · 호스팅 확정** | `vodmatch-apply` / `vodmatch-stt-plan` → `daemon` / `publish-pages` | 미매칭 잔여 영상 보완, 로컬 STT는 사전 분량·용량 경고 후 `--confirm-heavy-stt` 명시 승인 시에만 실행 |

---

## 무과금(0-LLM) 자동 업데이트 운영 방법 (`auto-update`)

<a id="auto-update"></a>

**1~6단계 초기 온보딩을 1번 끝낸 뒤에는 AI(LLM) 토큰을 전혀 쓰지 않고** 결정적(deterministic) 코드만으로 매일 최신 방송과 유튜브 영상·조회수·VTT 구간 매칭을 자동 갱신할 수 있습니다. 사용 환경에 맞춰 두 가지 방법 중 하나를 고르세요.

### 방식 A. 내 PC 상시 백그라운드 데몬 (`daemon` + OS 자동 시작)

PC가 켜져 있는 동안 `127.0.0.1:18791` 웹 서버를 띄운 채 주기적으로 `sync` → 증분 `vodmatch-vtt --incremental` → 정량 점수 재계산을 자동 연결해 실행합니다. 절전 모드나 재부팅 뒤 놓친 주기도 깨어나자마자 즉시 복구합니다.

```bash
# 포그라운드 실행 (기본 1시간 주기)
node runtime/bin/cva-dayline.mjs daemon --workspace ./my-channel --port 18791
```

운영체제 부팅/로그인 시 자동 실행 등록 스크립트 생성:

```bash
# Windows (작업 스케줄러용 install-dayline-task.ps1 생성)
node runtime/bin/cva-dayline.mjs service-config --workspace ./my-channel --platform windows --write

# macOS (launchd ~/Library/LaunchAgents plist 생성)
node runtime/bin/cva-dayline.mjs service-config --workspace ./my-channel --platform macos --write

# Linux (systemd --user .service 유닛 생성)
node runtime/bin/cva-dayline.mjs service-config --workspace ./my-channel --platform linux --write
```

### 방식 B. PC를 꺼도 돌아가는 서버리스 정적 호스팅 (GitHub Pages / Cloudflare Pages)

내 PC를 켜 둘 수 없거나 팬들과 공개 주소(`https://<계정>.github.io/<저장소>/`)를 공유하려면 정적 사이트 + GitHub Actions 정기 실행을 사용하세요.

```bash
# 저장소 루트 .github/workflows/dayline-auto-pages.yml 포함 정적 내보내기
node runtime/bin/cva-dayline.mjs publish-pages \
  --workspace ./my-channel \
  --target github \
  --schedule \
  --cron "0 */6 * * *" \
  --workflow-out ./.github/workflows/dayline-auto-pages.yml \
  --out ./dist-pages \
  --base-path /my-channel
```

생성된 워크플로우(`dayline-auto-pages.yml`)는 6시간마다 GitHub 클라우드에서 자동으로:
1. `actions/cache`로 `./my-channel/state` (`dayline.sqlite` + `vtt-cache`) 및 `.tools/` 복원 (캐시 만료 시 `seed-hydrate --if-empty`로 `public-seed.json.gz` 이력 자동 복원)
2. GitHub Repository Secret **`YOUTUBE_API_KEY`** (미설정·쿼터 소진 시 `rss_public` 자동 폴백)로 무과금 `sync` → `vodmatch-vtt --incremental --soft-fail` 실행
3. `.env*` 및 `*.sqlite` 파일을 완전히 제외한 순수 정적 사이트를 `./dist-pages`로 생성해 축소 회귀 가드 검사 후 GitHub Pages에 즉시 배포

Cloudflare Pages 배포:

```bash
node runtime/bin/cva-dayline.mjs publish-pages \
  --workspace ./my-channel \
  --target cloudflare \
  --project-name my-dayline-site \
  --out ./dist-pages \
  --deploy
```

### 방식 C. 매일 12:00 자동 제목 다듬기 · 분류 · 그루핑 (4대 AI CLI 지원)

신규 방송이나 유튜브 편집본이 올라올 때마다 수동으로 제목·카테고리·서버/합방/대회/스토리 그루핑을 입력하지 않도록, **매일 12:00**에 증분 항목만 골라 LLM이 정리하고(`auto-curate`), 새로 바뀐 날이 없으면 **LLM 토큰 0**으로 즉시 종료되는 자동화 템플릿을 제공합니다.

```bash
# 4대 AI CLI(Codex, Claude Code, Antigravity, Gemini CLI)용 매일 12:00 설정 생성
node runtime/bin/cva-dayline.mjs automation-config \
  --workspace ./my-channel \
  --llm all \
  --time 12:00 \
  --timezone Asia/Seoul \
  --write

# 지금 바로 증분 동기화 + 신규 항목 자동 정리 실행 (전체 일괄 정리 시 --full 추가)
node runtime/bin/cva-dayline.mjs auto-curate --workspace ./my-channel --llm auto
```

- **생성 위치**: `./my-channel/automation/{codex,claude,antigravity,gemini}/`
  - **Codex**: `automation.toml` (Codex 앱 12:00 RRULE, UTF-8 무BOM) + OS 12:00 스케줄러 스크립트
  - **Claude Code / Gemini CLI**: Windows 작업 스케줄러(`.ps1`) · macOS `launchd`(`.plist`) · Linux `systemd`/`crontab` (매일 12:00 비대화형 JSON 모드)
  - **Antigravity**: `sidecar.json` (`builtin: schedule`, `CRON_TZ=Asia/Seoul 0 12 * * *` — `~/.gemini/config/sidecars/`로 복사 후 Automations Dashboard에서 활성화)

---

## Dayline Studio · CLI 직접 편집 · 합방 탐색 · 바탕화면 위젯 (`studio-and-widget`)

<a id="studio-and-widget"></a>

### 1) 내 PC 전용 편집 화면 `Dayline Studio` (`/studio/`) 및 CLI 관리

로컬 서버(`127.0.0.1:18791`) 상단 **`Studio 편집`** 링크(또는 `http://127.0.0.1:18791/studio/`)를 열면 **예정 일정 · 방송기록 구간 · AI 큐레이션/활동 그룹/편집본 연결 · 게임 아트워크**를 브라우저에서 클릭만으로 수정·잠금(`managerLocked`)·숨김(`withdrawn`)할 수 있습니다. 공개 정적 빌드(`dist-static`/`dist-pages`)에는 Studio 파일과 쓰기 경로가 **0건**으로 완전히 제외됩니다.

AI 대화나 터미널에서 직접 수정할 수도 있습니다:

```bash
# 예정 일정 / 휴방 등록·삭제, 시청 안내 수정
node runtime/bin/cva-dayline.mjs plan-upsert --workspace ./my-channel --date 2026-12-20 --time 20:00 --title "연말 합방" --status confirmed
node runtime/bin/cva-dayline.mjs plan-upsert --workspace ./my-channel --date 2026-12-21 --kind off --title "휴방"
node runtime/bin/cva-dayline.mjs schedule-meta --workspace ./my-channel --notice "이번 주 방송 시간 안내"

# 과거 방송기록 · AI 큐레이션 · 활동 그룹 · 아트워크 직접 보정 (시드 복원에서도 보존)
node runtime/bin/cva-dayline.mjs curation-edit --workspace ./my-channel --broadcast "chzzk:12345" --display-title "마크 합방 1일차" --what-happened "생존 서버 첫날" --locked true
node runtime/bin/cva-dayline.mjs activity-upsert --workspace ./my-channel --title "겨울 합방 서버" --type server --broadcasts "chzzk:12345"
node runtime/bin/cva-dayline.mjs artwork-set --workspace ./my-channel --game "마인크래프트" --file ./cover.webp

# 선택형 네이버 카페 공지 일정 후보 추출(쿠키/스토리지 비접근, 로그인 창 열기 후 확인 반영)
node runtime/bin/cva-dayline.mjs cafe-scan --workspace ./my-channel --enabled --url "https://cafe.naver.com/..."
node runtime/bin/cva-dayline.mjs cafe-apply --workspace ./my-channel --ids <candidateId> --confirm

# PC 꺼져 있어도 24/7 생방 방제·태그·카테고리 자동 수집용 무료 Cloudflare Cron 생성 (선택)
node runtime/bin/cva-dayline.mjs init-poller --workspace ./my-channel --out ./dayline-poller
```

### 2) When2meet 스타일 합방 시간 맞추기 (`/meet/`), `.ics` 구독 & 빈 시간 탐색

Studio의 **`합방 시간 맞추기`** 탭 또는 뷰어 **`/meet/`**에서 달력 시간표를 마우스로 드래그해 후보 시간을 고르고 디스코드 공유 링크(`#collab=...`) 또는 단일 HTML 파일을 바로 보낼 수 있습니다. 상대방은 로그인 없이 가능한 시간을 골라 답장 코드를 붙여넣으면 되고, 호스트는 겹치는 시간대에서 **1클릭으로 내 일정에 확정 등록**할 수 있습니다. 기존 URL 대조 CLI(`collab-find`) 및 `.ics` 구독도 그대로 지원합니다:

```bash
node runtime/bin/cva-dayline.mjs collab-find \
  --workspace ./my-channel \
  --peer "https://peer-a.github.io/dayline/" \
  --peer "https://peer-b.pages.dev/schedule.ics" \
  --days 14 \
  --min-minutes 120 \
  --window 18:00-24:00
```

### 3) Windows 바탕화면 달력 위젯 (`cva-dayline widget`)

GitHub Releases의 `CVA-Dayline-Widget-win-x64-1.2.1.zip`을 사용하거나 내장 위젯 소스를 바로 빌드·실행하면 **바탕화면과 시작 메뉴에 전용 아이콘(`Dayline 달력.lnk`)**이 생성되고, 첫 실행 시 화면 앞쪽에 반투명 달력이 바로 뜹니다. 상단 유리 바에서 **`투명도 조절`**, **`📌 바탕화면 고정`**, **`🔒 클릭 잠금`(`Ctrl+Alt+D`)**, **`✏️ 일정 편집`**을 바로 누를 수 있습니다:

```bash
# Windows: 위젯 빌드 · 바탕화면 아이콘 생성 · 실행 (로컬 데몬 자동 연결)
node runtime/bin/cva-dayline.mjs widget --workspace ./my-channel --build --port 18791

# 바탕화면·시작 메뉴 아이콘만 다시 만들기
node runtime/bin/cva-dayline.mjs widget --workspace ./my-channel --install-shortcuts --no-launch

# Windows 시작 시 자동 실행 등록 / 해제
node runtime/bin/cva-dayline.mjs widget --workspace ./my-channel --startup enable --no-launch
```

---

## CVA-Loki AI 요약 연동 (선택)

이미 [`CVA-Loki`](https://github.com/ttaem00/CVA-Loki)로 만든 방송 요약 보고서가 있다면, 초기 설정이나 `sync` 시 `--loki-dir` 옵션으로 보고서 폴더를 지정할 수 있습니다. 승인된 요약과 타임라인·하이라이트 링크가 Dayline 방송 카드와 기간 탐색에 자동으로 연결되며, 비공개 초안(`draft`)은 공개 정적 빌드에 포함되지 않습니다.

---

## 무결성 검증 · 보안 및 프라이버시 (`verification`)

<a id="verification"></a>

- **번들 무결성 확인**: 언제든 `python verify_release.py` 를 실행해 모든 파일의 SHA-256 일치, 버전(`1.2.1`), 출처 푸터, 비밀키 부재를 검증할 수 있습니다.
- **웹 루트 격리**: `.env.local`(YouTube API 키), `.tools/`(`yt-dlp`), `state/dayline.sqlite`는 모두 웹 루트(`web/`) 밖에 저장되며 `.gitignore`로 Git 커밋이 차단됩니다.
- **루프백 전용 바인딩 및 Studio 4-레이어 보호**: 로컬 HTTP 서버는 `127.0.0.1`에만 바인딩되고, `/studio/` 및 `/api/studio/*` 쓰기 요청은 루프백 소켓·`Host`·`Origin`/`Sec-Fetch-Site`·세션별 CSPRNG CSRF 토큰(`X-Dayline-Studio-Token`)을 모두 검증합니다. `export-static` 정적 배포본에는 Studio 파일이 0건입니다.
- **세부 정책 문서**: [SECURITY.md](SECURITY.md) · [PRIVACY.md](PRIVACY.md) · [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) · [CHANGELOG.md](CHANGELOG.md)

---

## 이용허락 (`license`)

<a id="license"></a>

`CVA-Dayline`은 **`TTaem CVA Source-Available License 1.1`** ([`LICENSE`](LICENSE) 전문 확인)을 따릅니다.

- **스트리머·편집자·매니저 본인 채널 무료**: 수익화된 스트리머 채널을 포함해 개인 방송인 및 담당 팀이 **자기 채널의** 방송 달력·검색·기간 탐색·타임라인 페이지를 구축하고 직접 호스팅·공개하는 용도는 별도 서면 허가 없이 자유롭게 무료로 사용할 수 있습니다.
- **제3자 상업 호스팅 제한**: 타인 채널을 대행해 유료 SaaS·구독형 멀티테넌트 서비스를 운영하는 등 상업적 재배포·호스팅에는 권리자의 별도 서면 허가가 필요합니다.
- **출처 표시 보존**: 생성되는 웹 페이지와 배포본에 포함된 `#cva-dayline-attribution` (`cva-logo.svg` 및 `ttaem.com`, `CVA-Dayline`, `CVA-Loki` 링크)을 임의로 제거하거나 가릴 수 없습니다.
