---
name: cva-dayline-reconcile
description: "기존 CVA-Dayline 작업공간에서 미연결 유튜브 편집본·지연 업로드된 다시보기·새 자막(VTT)·오잠금(agentStandaloneLocked)·디폴트 방제·활동(#map-events) 누락을 주기적으로 감사·보정하는 스킬. Use for periodic Dayline archive reconciliation, scheduled healing automations, and fixing unlinked YouTube edits or replays."
---

# CVA-Dayline 주기적 보정 (Reconcile)

기존 CVA-Dayline 작업공간 `W`에 뒤늦게 올라온 유튜브 풀 다시보기, 지연 생성된 한국어 자동자막(VTT), 빠른 컷 편집으로 누락됐던 편집본 연결, 잘못 잠긴 `agentStandaloneLocked` 플래그를 주기적으로 감사·복원한다.

## 언제 사용하는가

- 정기 예약 자동화(일일/주간 `/schedule`, Codex Automation, Antigravity sidecar)가 실행될 때
- 사용자가 `"미연결 편집본/다시보기 보정해줘"`, `"새로 올라온 영상 원방송 연결 점검해줘"`, `"주기적 보정 돌려줘"`를 요청할 때
- 신규 업로드 직후 자막·다시보기가 없어 임시로 미연결(`unmatched`) 상태였던 영상을 사후 연결할 때

## 왜 주기적 보정이 필요한가

1. **자막 생성 지연**: 유튜브 편집본 업로드 직후 수십 분~수 시간 동안 한국어 자동자막(VTT)이 준비되지 않을 수 있다.
2. **다시보기 채널 지연 업로드**: 본채널 편집본보다 다시보기 채널 풀영상이 수일~수주 늦게 올라오는 경우가 흔하다.
3. **빠른 컷 편집·오잠금 복원**: 합방 빠른 컷 편집은 컷당 일치 구간이 짧고, 초기 후보 목록에서 빠졌던 영상이 단독(`agentStandaloneLocked`)으로 오잠금될 수 있다.

## 실행 절차

### 0단계: 경로 확인
- 패키지 안에 `runtime/bin/cva-dayline.mjs`와 `manifest.json`이 함께 있어야 한다. 아래 `CLI`는 `runtime/bin/cva-dayline.mjs` 절대 경로다.
- 기존 작업공간 `W`만 대상으로 실행하며, 채널 폴더를 새로 덮어쓰지 않는다.

### 1단계: 자동 자막·잠금·신규 영상 보정 (`reconcile`)
- **치지직 다시보기 전용 채널(유튜브 풀 다시보기 없음)**은 기본적으로 **`record_ai`**(증분 8kHz 경량 오디오 + LLM 문맥)로 보정한다. 로컬 Whisper(`vodmatch-stt --stt-scope nominated --confirm-heavy-stt`)는 **방송 분량·PC 사양에 따라 어마어마한 시간(GPU 수~수십 시간, CPU 수십 시간~수일)과 높은 점유율**이 들 수 있으므로 사용자가 명시 승인한 경우에만 안내·실행한다.
호스트 AI가 직접 검토하는 기본 모드(`--llm none`):
```sh
node "CLI" reconcile --workspace "W" --months 12 --llm none
```
헤드리스 CLI 자동 실행 시:
```sh
node "CLI" reconcile --workspace "W" --months 12 --llm auto
```
정적 사이트 배포까지 함께 갱신할 때는 `--export-out "<dist>"`를 붙인다. 오프라인 진단만 할 때는 `--skip-sync`를 추가한다.

`reconcile`은 다음을 자동으로 수행한다:
1. `managerLocked`·`withdrawn`·명시적 비방/단독/미불확실 광고가 아닌 미연결 편집본의 잘못된 `agentStandaloneLocked` 플래그를 해제하고 `auto-curate-checkpoint.json`에서 제외해 영구 스킵을 막는다.
2. 최신 치지직·유튜브 목록과 자막을 동기화한다(`--skip-sync` 미지정 시).
3. `vodmatch-lite` + `vodmatch-vtt`(다중 컷 합산 `minDistinctGrams: 8, maxScenes: 32`, 최종 검증 기준 `80 / 10 / 35초` 유지)로 새로 확보된 다시보기·자막을 대조해 타임스탬프 구간을 연결한다.
4. 새 연결이 생기면 정량 큐레이션과 `#map-events` 활동을 재계산하고, 미해결 항목이 있으면 `W/state/reconcile-corpus.json`을 출력한다.

응답 JSON의 `before` / `after` 수치(`totalEdits`, `unmatchedEdits`, `dateOnlyEdits`, `unlinkedReplays`, `unlockedFalseStandalone`, `healedEdits`, `healedReplays`)를 확인한다.

### 2단계: 잔여 미연결 항목 호스트 AI 정밀 검토
`hasRemainingLlmWork === true`이면 `W/state/reconcile-corpus.json`과 `runtime/prompts/activity-curation-prompt.md`를 읽는다.
- 편집본 제목·`transcriptExcerpt`와 `candidateBroadcasts`(동일 날짜·카테고리·키워드 랭킹 25개, `changes`·`lokiHeadline` 포함)를 대조한다.
- 근거가 명확한 항목만 `matchConfidence: "high"`, `matchedBroadcastKeys`, `matchReason`으로 JSON을 작성해 적용한다:
  ```sh
  node "CLI" curate-apply --workspace "W" --input "W/state/reconcile-curated.json" --keep-auto
  ```
- **주의**: 다시보기가 아직 안 올라왔거나 후보 밖·모호해 확정할 수 없는 항목은 **절대 `matchConfidence: "none"`(단독 잠금)으로 기록하지 말고** 매칭 필드를 생략(또는 `"low"`)한다. 그래야 다음 보정 주기에서 다시보기·자막이 확보됐을 때 자동으로 연결된다.
- 추가 자막 대조가 필요하면 `node "CLI" vodmatch-export --workspace "W" --fetch-subtitles` → `runtime/prompts/vodmatch-llm-assist-prompt.md` → `vodmatch-apply`를 사용한다.

### 3단계: 보호 불변식 점검 및 요약 보고
- `managerLocked`와 `withdrawn` 기록을 변경·복원하지 않는다.
- 유튜브 업로드일을 원방송일로 추정하지 않는다.
- 정적 사이트를 운영 중이면 `export-static` 결과에 `.env.local`, `dayline.sqlite`, `.tools/`, `/studio/`가 없는지 확인한다.
- 사용자에게는 아래 형식으로 짧게 보고한다:
  - `보정 전 미연결 편집본 N편 → 보정 후 M편 (신규 연결 K편, 오잠금 해제 U편, 다시보기/자막 대기 M편)`
  - `미연결 다시보기: R편 → R'편`
  - 보정으로 새로 연결된 주요 영상 제목·원방송 날짜 목록
