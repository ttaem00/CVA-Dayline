# Codex CLI — CVA-Dayline 1.1.2 설치 및 실행 가이드

## 1. 사전 준비

- Node.js `22.13.0` 이상 (`node -v`로 확인, `npm install` 불필요)
- Python `3.10` 이상 (`python verify_release.py` 검증용)
- 내려받은 `CVA-Dayline` 폴더에서 `python verify_release.py` 실행 후 `"status": "PASS"` 확인

## 2. Codex 플러그인 등록

이 저장소 루트에는 Codex용 마켓플레이스·플러그인 매니페스트가 기본 포함되어 있습니다.

- `.agents/plugins/marketplace.json`
- `.codex-plugin/plugin.json`
- `.agents/skills/cva-dayline/SKILL.md`
- `rules/AGENTS.md`

이 저장소 폴더에서 Codex CLI를 실행하면 `cva-dayline` 스킬이 자동으로 인식됩니다. 전역 마켓플레이스에 등록하려면 `.agents/plugins/marketplace.json`의 플러그인 경로를 연결하세요.

## 3. 첫 대화 시작 프롬프트 (복사용)

아래 문장에서 `<...>` 부분만 채워 Codex에 전달하세요.

```text
cva-dayline 스킬의 6단계 온보딩 순서대로 진행해줘.
- 스트리머 이름: <이름>
- 치지직 채널 URL: https://chzzk.naver.com/<32자리채널ID>
- 유튜브 본채널 URL/@핸들: https://www.youtube.com/@<핸들>
- (선택) CVA-Loki 보고서 폴더: <경로 또는 없음>

1) discover-channels로 다시보기 채널을 자동 탐지해 확인해줘.
2) YouTube API 키 유무를 먼저 물어보고(key는 채팅창에 노출하지 말고 set-api-key로 안전하게 저장),
3) 12개월 백필과 활동 아크 큐레이션(curate-export -> curate-apply), 추천 점수 보정(score-export -> score-apply), 0MB VTT 구간 매칭(vodmatch-vtt)까지 끝낸 뒤
4) 127.0.0.1:18791 데몬 또는 GitHub Pages 자동 업데이트 워크플로우 설정까지 안내해줘.
```

## 4. 초기 설정 이후 무과금(0-LLM) 데몬 + 매일 12:00 자동 AI 큐레이션

초기 6단계가 끝나면 AI 토큰 없이 백그라운드 데몬이나 GitHub Actions로 유지하며, **신규 방송·편집본 제목 다듬기·분류·그루핑**까지 매일 12:00에 자동화할 수 있습니다(새 항목이 없으면 LLM 토큰 0으로 종료).

```bash
# 1) Codex 앱 및 OS용 매일 12:00 자동화 설정 생성 (./my-channel/automation/codex/)
node runtime/bin/cva-dayline.mjs automation-config --workspace ./my-channel --llm codex --time 12:00 --write

# Codex 앱 자동화 등록: ./my-channel/automation/codex/automation.toml (UTF-8 무BOM)을
# ~/.codex/automations/cva-dayline-<slug>/automation.toml 로 복사
# 또는 Windows/macOS/Linux OS 스케줄러로 매일 12:00 수동/배치 실행:
node runtime/bin/cva-dayline.mjs auto-curate --workspace ./my-channel --llm codex

# 2) 무과금 로컬 상시 데몬 + OS 자동 시작 템플릿 생성
node runtime/bin/cva-dayline.mjs daemon --workspace ./my-channel --port 18791
node runtime/bin/cva-dayline.mjs service-config --workspace ./my-channel --write

# 또는 GitHub Pages 6시간 자동 업데이트 워크플로우 생성
node runtime/bin/cva-dayline.mjs publish-pages --workspace ./my-channel --target github --schedule --workflow-out ./.github/workflows/dayline-auto-pages.yml --out ./dist-pages --base-path /my-channel
```
