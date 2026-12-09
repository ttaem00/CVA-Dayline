# CVA-Dayline 변경 이력 (Changelog)

이 저장소의 공식 배포 버전은 **v1.2.1** 입니다.

## v1.2.1

- **실시간 방송 전환(`tags` + 1·2·3부 + 방송 종료 즉시 기록) & 24/7 상시 폴러**: 로컬 `daemon`이 생방송 중 `75초` 간격으로 방제·게임 카테고리·치지직 **방송 태그(`tags`)**·동접 변화를 기록하고 달력·위젯 상단에 실시간 생방송 배너를 띄우며, 자정 넘김(`overnight`) 방송을 KST 시작일에 귀속하고 방송 종료 직후 다시보기 생성 전이라도 `broadcast_records`에 즉시 반영(이후 `chzzk_vod`와 자동 병합·승격)합니다. PC를 꺼두는 스트리머를 위한 무료 Cloudflare Worker Cron 템플릿(`cva-dayline init-poller`)도 함께 제공합니다.
- **When2meet 스타일 합방 시간 맞추기(`/meet/` + Studio 탭 + 단일 HTML 공유)**: `.ics` URL 입력 대신 달력 시간표에서 드래그로 후보 시간을 고르고 `#collab=` 링크·안내 문구를 디스코드에 바로 복사하거나 로그인 없이 열리는 단일 HTML 시간표를 공유할 수 있습니다. 상대방 응답(`DAYLINE-REPLY:...`)을 붙여넣으면 인원별 히트맵과 추천 시간대가 표시되고 **`이 시간으로 내 일정에 확정 등록`** 버튼으로 달력에 바로 저장됩니다.
- **비개발자용 `Studio` 한국어 UX 전면 개편 & `[🔑 네이버 로그인 창 열기]`**: 개발자 용어(`루프백 서버`, `CDP 포트`, `미큐레이션`, `managerLocked` 등)를 쉬운 한국어로 전면 개편하고, 탭을 `일정 · 카페 공지` / `방송기록 · 내용 정리` / `합방 시간 맞추기` / `채널 · 게임 이미지` 4개로 정돈했으며, 달력·기간탐색·타임라인의 `[✏️ 편집]` 버튼 딥링크와 전용 네이버 로그인 브라우저 실행 버튼을 추가했습니다.
- **눈에 바로 띄고 아이콘으로 켜는 Windows 달력 위젯 & 모바일 셀 겹침 수정**: 전용 멀티 해상도 `.ico` 아이콘과 바탕화면/시작 메뉴 **`Dayline 달력`** 바로가기를 생성하고, 첫 실행 시 화면 앞쪽에 바로 뜨며 상단 글래스 바(`투명도`·`📌 바탕화면 고정`·`🔒 클릭 잠금`·`✏️ 일정 편집`·`─`·`✕`)와 단일 인스턴스 재호출을 지원합니다. 좁은 모바일 화면(`<=760px`)에서 휴방 이미지와 업로드 썸네일이 겹치던 레이아웃도 함께 수정했습니다.

## v1.2.0

- **일반화된 일정·기록·큐레이션 CLI & 선택형 카페 공지 연동**: `plan-*`, `schedule-meta`, `record-*`, `link-*`, `curation-edit`, `activity-upsert`, `lock`, `withdraw`, `artwork-set` 명령과 선택형 네이버 카페 공지 리더(`cafe-scan` / `cafe-apply`, 쿠키/스토리지 비접근·관리자 확인 후 반영)를 추가했습니다. 수동 일정·잠금(`managerLocked`)·삭제/제외(`withdrawn` SHA-256 톰스톤)는 `public-seed.json.gz` 시드 복원 및 증분 동기화 이후에도 안전하게 보존됩니다.
- **로컬 전용 `Dayline Studio` 직접 편집 UI (`/studio/`) 및 정적 배포 완전 분리**: 내 PC 루프백 서버(`127.0.0.1:18791`)에서만 4-레이어(소켓·Host·Origin·세션 CSRF 토큰) 보호 아래 예정 일정, 방송기록 1·2·3부 구간, AI 큐레이션·실시간 카드 미리보기·활동 그룹 묶기/합치기·유튜브 편집본 연결, 게임 대표 아트워크, 합방 빈 시간 탐색 UI를 제공하며, `export-static` 정적 배포본에는 편집 화면과 쓰기 경로가 0건으로 완전히 제외됩니다.
- **무서버 합방 빈 시간 탐색(`collab-find`) & 표준 `.ics` 달력 구독**: 로컬 서버·정적 빌드(`export-static`) 모두에서 `public-schedule.json`(`cva.public-schedule.v1`)과 RFC 5545 `schedule.ics`를 자동 발행하고, 달력/기간 탐색 뷰어에 원클릭 `달력 구독` 모달을 추가했으며, 상대 스트리머 공개 URL·`.ics`와 대조해 전원 비는 시간대와 디스코드·카카오톡 제안 문구를 생성하는 `collab-find`를 지원합니다.
- **Windows 바탕화면 달력 위젯 (`cva-dayline widget`)**: 기존 뷰어의 `?widget=1` 반투명 다크 글래스 모드를 내장 Edge WebView2 바탕화면 창(`DaylineWidget.exe`)으로 감싸 작업표시줄 숨김(`WS_EX_TOOLWINDOW`), 바탕화면 레이어 고정, 투명도·마우스 클릭 통과 잠금(`Ctrl+Alt+D`), 트레이 메뉴, Windows 시작 시 자동 실행, 날짜 클릭 후 `Studio` 빠른 편집 연동을 제공합니다.

## v1.1.6

- **타임라인 첫 진입 축소 배율 및 카메라 컨트롤 정렬 개선**: 타임라인 첫 진입 시(특정 방송·영상 딥링크 제외) `전체 조망` 바로 아래 단계의 최대 축소 카드 배율(`28~34%`)로 시작해 다중 레인 흐름을 한눈에 조망할 수 있게 하고, 하단 축소·확대(`−`/`+`) 컨트롤 버튼 정렬을 정중앙으로 보정했습니다.
- **달력 테스트 알림 채널 팩 동적화 및 공개 번들 위생 보강**: `calendar.bundle.min.js`(`app.js`)의 웹 푸시 테스트 알림 제목·아이콘·태그가 `DAYLINE_CHANNEL_PACK` 설정을 동적으로 참조하도록 교정해 하드코딩된 채널 식별자 잔존을 제거하고, 달력 루트 `index.html` 하단 구분자(`·`) 표시를 정리했습니다.

## v1.1.5

- **기간 탐색 안내·사용 정책 모달 통합 및 푸터 정리**: 상단 `ⓘ` 버튼(`DAYLINE 안내 및 사용 정책`)에서 Source-Available 공개 저장소(`CVA-Dayline`, `CVA-Loki`), `TTaem CVA Source-Available License 1.1` 요약, 방송 선정 기준 보기를 한곳에서 안내하고 하단 중복 버튼을 정리했습니다(`#cva-dayline-attribution` 출처 푸터 유지).
- **기간 탐색 리스트 헤더 양방향 연동 슬라이더**: `다시보기 VOD` 및 `YouTube 편집 영상` 섹션 헤더에 상단 비중 슬라이더와 실시간 양방향 연동되는 인라인 노출 비중 슬라이더를 추가했으며, 커스텀 비중 조정 후 `0편` 구간에서도 헤더·슬라이더를 유지하고 단기 구간(`1개월`·`3개월`·`6개월`) 전환 시 사용자 커스텀 비중이 초기화되지 않도록 보존합니다.
- **치지직 원본 방송 썸네일 우선 노출 및 다단계 폴백**: 기간 탐색·타임라인·달력 전반에서 반복 템플릿 표지가 많은 유튜브 풀 다시보기 대신 치지직 원본 방송 썸네일을 우선 표시하고, 이미지 만료 시 유튜브 풀 다시보기 썸네일로 자동 폴백합니다.
- **비마인크래프트 게임 서버·대회 아트워크 일반화 및 `CVA-Loki 3.0.9.4` 연동 강화**: 모든 게임 카테고리의 서버·대회·시리즈 활동 커스텀 아트워크가 로컬 서버(`/api/game-artwork`)와 정적 배포(`data/game-artwork.json`)에 일관되게 반영되며(`talk` 잡담 구간 오적용 차단), 타임라인 1일차 서버·대회 아크의 일반 레인 병합 방지(상단 아크 레인 유지)·전체 조망 서버 라벨 표시와 `sync` 실행 시 `<workspace>/content_cards.json` 자동 탐지 및 `summary`/`aliases` 최신화 갱신을 지원합니다.

## v1.1.4

- **CVA-Loki 양방향 0-LLM 연동 (`content_cards.json` ↔ `content_cards.export.json`)**: `importLokiReports`가 `content_cards.json` 및 보고서 `content_cards_used`를 읽어 1회차 방송(Day 1)부터 스트리머 서버·대회·합방 활동(`loki_content_card`, `general` 게임 카드 제외)을 0-LLM으로 자동 등록하고 비활성화(`disabled`) 카드를 철회하며, 기존 `agent_curated`/`manager` 항목은 덮어쓰지 않고 보존합니다.
- **콘텐츠 카드 역방향 공유 (`content_cards.export.json`)**: `extractAndSaveActivities` 및 `curate-apply` 완료 시 알려진 서버·대회·합방 목록을 `content_cards.export.json`으로 내보내 `CVA-Loki 3.0.9.3`의 `context_pack_prepare.py --dayline-dir`가 추가 LLM 호출 없이 기존 로컬 카드 필드를 보존하면서 병합·재사용할 수 있습니다.

## v1.1.3

- **주간·월간 하이라이트 모음집 다중 장면 VTT 샘플링 & 재매칭 동기화**: `curate-export`가 달력 구간(`compilationWindow`)이 확인된 모음집 편집본(`주간/월간 하이라이트`)에 대해 VTT 자막을 16개 구간 `@MM:SS` 다중 장면(최대 2,400자)으로 추출하고, 이미 `topicHint`/`curationSource: "llm"`이 먼저 저장되었더라도 아직 `unmatched` 상태인 모음집을 `needsBroadcastMatch` 대상에 다시 포함시켜 해당 주차/월간의 여러 원방송을 일괄 연결하며 기존 오잠금(`agentStandaloneLocked`)을 자동 해제합니다.
- **오프스트림·단독 다시보기 제목 날짜 정규식 & 큐레이션 메타 조인 수정**: `period-api.mjs`와 `chzzk-sync.mjs`의 날짜 정규식 문자 클래스(`[./-월]`)에서 이스케이프되지 않은 `-`가 숫자 범위를 삼키던 버그를 `[.\-/월]`로 수정하고(`2026.09.12` 오인식 방지), `record:youtube_replay:<id>` 단독 다시보기 노드에도 `dayline_curations`의 `displayTitle`·`role`·`whatHappened`·`whyWatch`·`gameChapters`·`scoreSnapshot`을 온전하게 결합합니다.

## v1.1.2

- **VTT 8-gram 메모리 최적화 핫픽스 & 모음집 다중 클립 정렬**: `vodmatch-vtt.mjs`에 `collectTargetCueGrams` + `allowedGrams` 필터링 역인덱스, 경량 큐 객체(`{ startSec, endSec, norm }`), 단일 `readdir` VTT 인덱스(`buildVttDirIndex`), 3단계 다운로드 예산 상한, 달력 창 모음집(주간/월간 핫클립) 클립당 완화 임계값(`40 / 4 / 12`)을 적용해 1년 치 대용량 채널 온보딩 시 메모리 폭발과 멈춤을 방지합니다.
- **4대 플랫폼 원터치 배치 온보딩 & 잔여 매칭 계약 완성**: `curate-export --pack-overview-only`를 CLI에 정식 연결하고 `SKILL.md` 3단계를 **Pass 1(`--pack-overview-only`) + Pass 2A(`auto-curate --full`) / Pass 2B(`--incremental --max-broadcasts 25 --max-edits 30` -> `curate-apply --keep-auto` 반복 루프)** 구조로 개편했습니다. `activity-curation-prompt.md`에 `editCurations`의 `matchedBroadcastKeys`/`matchConfidence`/`matchReason` 계약을 반영하고 Antigravity `sidecar.json`에도 `vodmatch-vtt --incremental --months 12 --soft-fail`, 잔여 `needsBroadcastMatch` 처리, `export-static` 단계를 통일했습니다.
- **Pages 커스텀 도메인 시드 URL & 로컬 시드 동기화**: `publish-pages --schedule` 워크플로우에서 `actions/configure-pages@v5`(`id: pages`)를 시드 내려받기 단계 앞으로 이동해 `${{ steps.pages.outputs.base_url }}` 기반으로 커스텀 도메인과 기본 GitHub Pages 경로를 모두 지원하고, `auto-curate --export-out` 실행 시 `<workspace>/seed/public-seed.json.gz`를 자동 최신화합니다.

## v1.1.1

- **하이브리드 API 키/키리스 무중단 수집 & `--youtube-api-key-file`**: `init`/`setup`/`sync`/`daemon`/`auto-curate`에서 `--youtube-api-key-file`을 공식 지원하며, CI/로컬에서 `YOUTUBE_API_KEY`가 없거나 쿼터 초과·HTTP 403 오류가 발생해도 전체 동기화를 중단하지 않고 `rss_public` 폴백으로 CHZZK·Atom RSS·시청자·VODMatch 파이프라인을 무중단 유지합니다.
- **GitHub Pages 이력 유실 방지(`seed-hydrate` · 축소 가드 · 루트 워크플로우)**: `publish-pages --schedule`이 `dist-pages/`가 아닌 Git 저장소 루트 `.github/workflows/dayline-auto-pages.yml`에 워크플로우를 생성하고, 무비밀키 `seed/public-seed.json.gz`를 함께 저장해 CI 캐시 만료·누락 시에도 1년치 이력을 자동 복원하며 50% 이상 급감 덮어쓰기를 차단합니다(`PUBLISH_REGRESSION_GUARD_BLOCKED`).
- **CI Runner 6시간 VTT 서킷 브레이커(`--soft-fail`)**: `vodmatch-vtt --soft-fail`이 봇 차단/429 응답 연속 2회 시 `.vtt-attempts.json`에 6시간 쿨다운을 기록하고 전체 배포 실패 없이 안전하게 건너뜁니다.
- **원터치 일괄 큐레이션(`auto-curate --full`) · 잔여 편집본 자동 연결 · 동접 통계 추적**: `--full` 모드에서 Pass 1(채널 팩 규칙) + Pass 2..N 체크포인트 배치(`25`+`30`)를 끝까지 순회하며, 일일 12:00 `auto-curate`가 증분 `vodmatch-vtt` 뒤 남은 `unmatched` 편집본을 한 번의 LLM 호출로 연결·단독 확정(`agentStandaloneLocked`)하고, `daemon`의 3~5분 `OPEN` 생방 동접 샘플링 및 `llm_blind`/`manager` 행의 `score_snapshot_json` 최신화를 지원합니다.

## v1.1.0

- **매일 12:00 4대 AI 자동화 스케줄러 템플릿(`automation-config`)**: Codex (`automation.toml` RRULE + OS 스케줄러), Claude Code (`register-task.ps1` / `launchd` / `systemd` / `crontab`), Antigravity (`sidecar.json` Scheduled Automation), Gemini CLI용 매일 12:00 자동화 설정을 원터치 생성합니다.
- **무응답 대기 없는 증분 AI 큐레이션(`auto-curate`)**: 동기화 직후 미정리 신규 방송·유튜브 편집본만 추출해(신규 항목이 없으면 0 LLM 토큰으로 즉시 종료), 깔끔한 시청자용 제목(`displayTitle`)·역할(`roleLabel`)·요약·1부/2부/3부 챕터(`gameChapters`), 편집본 1줄 훅(`topicHint`)·카테고리(`explicitCategories`), 서버·합방·대회·스토리·같이보기 활동 그룹을 자동 반영하고 관리자 잠금(`managerLocked`) 항목은 보존합니다.
- **동적 스토리·편집본 메타데이터 통합**: SQLite와 `channel-pack`에 저장된 편집본 1줄 훅(`topicHint`), 카테고리·활동 오버라이드, 동적 `story` 활동(`isStory`)이 별도 정적 코드 수정 없이 기간 탐색과 타임라인에 즉시 렌더링됩니다.

## v1.0.0

- **원터치 6단계 스트리머 온보딩**: `discover-channels` → `youtube_api` / `keyless` 선택 → 12개월 CHZZK·YouTube 백필 및 활동 아크 큐레이션(`curate-export` / `curate-apply`) → 채널별 수확체감 추천 점수 보정(`score-export` / `score-apply`) → 0MB VTT 자막 구간 매칭(`vodmatch-vtt`) → 잔여 미연결/로컬 STT 보조(`vodmatch-export` / `vodmatch-apply` / `vodmatch-stt`).
- **Node 22.13+ 제로 설치 아키텍처**: 별도 `npm install` 없이 Node 내장 `node:sqlite`만으로 로컬 루프백 서버(`127.0.0.1:18791`)와 SQLite 상태를 관리합니다.
- **3개 뷰 통합 제공**: 방송 달력·검색(`/`) · 기간 탐색(`/period/`, 추천순/캐러셀/핵심 방송) · 연간 타임라인(`/timeline/`, 일반 줌 + 전체 조망 미니 카드 실루엣 & FLIP 앵커 확대).
- **무과금 0-LLM 자동 업데이트**: 1회 초기 온보딩 이후에는 추가 LLM 토큰 호출 없이 백그라운드 데몬(`cva-dayline daemon` + `service-config` OS 서비스 템플릿) 또는 서버리스 GitHub Actions 정기 워크플로우(`cva-dayline publish-pages --target github --schedule`)로 최신 방송·유튜브 영상·조회수·VTT 매칭을 자동 갱신합니다.
- **CVA-Loki 선택 연동**: 기존 `CVA-Loki` AI 요약 보고서 디렉터리(`--loki-dir`)를 연결하면 방송 카드와 기간 탐색·타임라인에 요약 링크를 자동 통합합니다.
- **4대 AI CLI 플러그인·스킬 지원**: Codex CLI, Claude Code, Antigravity, Gemini CLI용 매니페스트 및 한국어 설정 가이드 동봉.
- **무결성 검증 및 공개 안전성**: `verify_release.py` SHA-256 검증, `withdrawn`·비공개 초안 자동 제외, `.gitignore` 비밀키/DB 커밋 방지, `TTaem CVA Source-Available License 1.1` 적용.
