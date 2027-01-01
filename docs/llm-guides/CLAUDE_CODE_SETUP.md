# Claude Code에서 CVA-Dayline 1.2.0 시작하기

## 채널 주소로 1년 결산 열기

> 이 폴더의 CVA-Dayline 1.2.0으로 최근 1년 방송 달력을 만들어 줘.
> 치지직 [채널 주소], 유튜브 편집본 [채널 주소], 유튜브 다시보기 [있으면 채널 주소].
> 지금 대화에서 자막을 받기 전에 편집본 제목과 설명을 1년치 전체 방송 제목·변경 이력과 비교해 원방송을 연결하고, 대회·서버·합방·같이보기·스토리(`#map-events`) 분류까지 첫 회에 함께 정리해 줘. 다른 모델이나 유료 API는 쓰지 마. 달력·카페 대문·기간 탐색·타임라인과 달력 구독을 열어 준 다음 Windows 달력 설치와 자동 갱신 등록을 각각 물어봐.

다시보기 전용 채널이 없다면 해당 주소를 생략하세요. 같은 채널 주소를 두 번 넣지 마세요. [수집 범위와 자막 연결 기준](../../README.md#quickstart)을 먼저 확인하세요. 첫 결과는 실제 방송 달력입니다. 기록 찾기·기간 탐색·타임라인에서도 같은 기간이 열려야 합니다.

검토 자료는 `state/annual-review.json`에 저장됩니다. `sweepStartedAt`이 있으면 `preparedAt`부터 24시간 안에 검토 결과를 적용하세요. 기한이 지나면 수집 대기 중이나 종료 후에 같은 폴더와 연도로 `--existing --review`를 실행해 자료를 갱신하세요. `context-first`는 현재 대화의 AI가 먼저 제목을 대조하는 단계입니다. [검토 방법](../../README.md#자막이-없을-때-원방송-찾기)에 따라 수집 대기 중에도 추정 결과를 적용할 수 있습니다. 대화가 끝나도 실행 중인 수집기는 남은 자막을 순서대로 확인합니다.

## 플러그인 연결하기 (선택)

처음이라면 [공식 배포본](https://github.com/ttaem00/CVA-Dayline/releases/tag/v1.2.0)을 준비하세요. 설치된 도구의 버전과 권한에 따라 명령이 달라질 수 있습니다. 플러그인 연결 없이도 아래 직접 실행 방법을 쓸 수 있습니다.

Windows에서는 `.\dayline.ps1`이 패키지를 검사하고 필요한 Node.js를 준비합니다. 다른 환경에서는 Node.js 22.13 이상과 npm, Python 3.10 이상을 준비하고 `python verify_release.py` 결과가 `PASS`인지 확인하세요. 플러그인을 등록하려면 아래 [Claude Code 연결 방법](https://code.claude.com/docs/en/discover-plugins)을 따르세요. `npm install`은 필요 없습니다.

```sh
claude plugin validate ./.claude-plugin/plugin.json
claude plugin validate ./.claude-plugin/marketplace.json
```

두 검증이 모두 통과하면 같은 폴더에서 `claude plugin marketplace add ./`와 `claude plugin install cva-dayline@cva-dayline`을 순서대로 실행하세요. 새 대화의 `/plugin`에서 활성 상태를 확인하세요. 특정 프로젝트에만 등록하려면 그 프로젝트에서 `./` 대신 패키지 절대 경로를 지정해 두 설치 명령에 `--scope local`을 추가하세요.

스킬을 찾지 못하거나 실행 파일이 누락됐다면 검증한 원본 폴더에서 `skills/cva-dayline/SKILL.md`를 직접 지정하세요. `runtime/`도 함께 있어야 합니다.

## 직접 실행할 때

대화에서 달력을 열었다면 같은 작업을 다시 시작하지 마세요. 직접 실행하려면 압축을 푼 폴더에서 아래 명령을 사용하세요. Windows PowerShell에서는 `node runtime/bin/cva-dayline.mjs` 부분을 `.\dayline.ps1`로 바꿉니다.

`../my-channel`은 패키지 밖의 채널별 작업 폴더입니다. 채널마다 다른 폴더를 사용하세요. 다시보기 전용 채널이 없으면 `--youtube-vod`와 그 주소를 함께 빼세요. 특정 연도는 `--year 2025`처럼 지정합니다. 최근 90일이 포함되면 CHHEZ 이력도 확인합니다. 제외하려면 `--history off`를 붙이세요.

```sh
node runtime/bin/cva-dayline.mjs recap --workspace "../my-channel" --chzzk "치지직채널주소" --youtube "편집본채널주소" --youtube-vod "다시보기채널주소" --auto-curate --review --serve --auto-resume
```

> 유튜브 채널이 있으면 기본값으로 **1순위 Google 로그인 원클릭 연결(전용 무료 읽기 연결 자동 준비·기존 프로젝트 보호)**을 먼저 안내해 800편+ 전수 수집을 보장합니다. 연결을 건너뛰거나 불가·할당량 초과·미수집 잔여 시 자동으로 **`2순위 yt-dlp` → `3순위 내장 스크립트 직접 수집` → `4순위 공개 RSS 피드` → `5순위 AI(LLM) 직접 수집(youtube-missing-export → youtube-import / youtube-llm-collect)`** 순으로 폴백합니다. (강제 무로그인 실행은 `--youtube-mode fast --no-youtube-prompt`.)
>
> **치지직 다시보기 전용 채널(유튜브 풀 다시보기 없음) 안내:** 기본값은 빠른 **`record_ai`**(방송기록·AI 문맥 매칭 + 최근 60일 AI 지목 후보 경량 8kHz 오디오 대조, 약 3~10분)입니다. 로컬 Whisper 정밀 전사는 방송 분량·PC 사양에 따라 어마어마한 시간(GPU 수~수십 시간, CPU 단독 수십 시간~수일)과 높은 점유율이 들 수 있으므로 사용자가 명시 승인한 경우에만 `--chzzk-match-mode whisper --stt-scope nominated --confirm-heavy-stt`로 실행하세요.

`--serve`에서 처음으로 `ready`가 나오면 `links.calendar`의 전체 주소를 여세요. `no_records`에 `links.progress`가 있으면 그 주소에서 Studio의 수집 상태를 확인하세요. `statusUrl`은 같은 상태를 JSON으로 보여 줍니다. `youtubeResume`이 남아 있으면 명령을 중복 실행하지 말고 후속 결과를 기다리세요. `workspace`에 나온 **작업 폴더의 전체 경로**를 보관하세요. `links.search`, `links.period`, `links.timeline`은 같은 기간의 기록 찾기, 기간 탐색, 타임라인 주소입니다.

### 수집을 이어가려면

유튜브 목록·자막은 여러 번에 나눠 확인합니다. 브라우저 탭을 닫아도 **수집을 시작한 터미널**이 실행 중이면 계속됩니다. 작업 폴더의 `state/youtube-resume.json`에서 다음 시각(`nextAt`, UTC)과 저장 편수(`videos`)를 확인할 수 있습니다.

- **달력을 다시 열었다면** 달력 또는 Studio의 유튜브 저장 편수를 펼쳐 **수집 이어가기**를 누르세요. 기존 연도와 대기 시각을 유지합니다. 위젯에서는 Studio를 열어 확인합니다.
- **터미널을 닫았을 때** Ctrl+C나 PC 종료로 수집이 멈췄다면 처음 명령을 같은 폴더에서 그대로 다시 실행하세요. 채널 확인 단계에서 멈췄다면 원래 주소가 필요합니다. 진행 기록이 남아 있으면 대기가 끝난 뒤 이어집니다. 새로 출력된 달력 주소를 여세요.
- **패키지를 옮겼을 때** `--workspace`에 보관한 전체 경로를 넣으세요. 기존 작업을 확인한 뒤 [수집 재개 안내](../../README.md#resume-collection)를 따라 주세요.
- **저장한 달력만 볼 때** `node runtime/bin/cva-dayline.mjs recap --workspace "../my-channel" --existing --serve`를 사용하세요. 연도를 지정했다면 같은 `--year`를 붙이세요. 실시간 상태와 외부 이미지는 갱신될 수 있습니다.
- **AI 대화가 끝났을 때** 수집기가 실행 중이어도 새 자료의 AI 검토는 멈춥니다. 이어서 검토하려면 아래 요청에 작업 폴더의 전체 경로를 넣으세요.

> 기존 DAYLINE 작업 폴더 ‘[전체 경로]’에서 다시 수집하지 말고 같은 기간의 최신 연간 검토 자료로 새 원방송 연결과 게임 분류를 검토해 줘.

다른 플랫폼은 [방송 기록 파일](../../README.md#quickstart)을 새 폴더에 가져오세요. 위 명령에서 `--auto-resume`을 빼고 채널 주소 옵션을 모두 `--records "방송기록.json" --name "방송인"`으로 바꾸면 됩니다.

Windows 바탕화면 달력 설치와 정기 갱신 등록은 달력을 본 뒤 각각 선택합니다. API 키를 채팅에 입력하지 마세요.
