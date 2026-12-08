# Antigravity — CVA-Dayline 1.1.0 설치 및 실행 가이드

## 1. 사전 준비

- Node.js `22.13.0` 이상 (`npm install` 불필요)
- 루트에서 `python verify_release.py` 실행 → `"status": "PASS"` 확인

## 2. Antigravity 플러그인 연결

이 저장소 루트에는 Antigravity용 매니페스트와 스킬·규칙이 기본 포함되어 있습니다.

- `plugin.json`
- `skills/cva-dayline/SKILL.md`
- `rules/AGENTS.md`

Antigravity Plugins Manager에서 로컬 경로로 `CVA-Dayline` 폴더를 추가하거나, Antigravity IDE에서 이 폴더를 워크스페이스로 열면 `cva-dayline` 스킬과 제안 프롬프트가 바로 활성화됩니다.

## 3. 첫 대화 시작 프롬프트 (복사용)

```text
CVA-Dayline으로 이 스트리머의 방송 달력·검색·기간 탐색·타임라인을 세팅해줘.
- 스트리머: <이름>
- 치지직: https://chzzk.naver.com/<32자리채널ID>
- 유튜브: https://www.youtube.com/@<핸들>

discover-channels 실행 후 youtube_api vs keyless 선택을 먼저 물어보고,
6단계 온보딩과 로컬 127.0.0.1:18791 데몬(또는 GitHub Pages --schedule)까지 완료해줘.
```

## 4. 매일 12:00 Antigravity 자동화 (`sidecar.json`)

Antigravity Scheduled Automation으로 **매일 12:00** 신규 방송·편집본 제목 다듬기·분류·그루핑을 자동 실행하려면 아래 명령으로 `sidecar.json`을 생성하세요.

```bash
node runtime/bin/cva-dayline.mjs automation-config \
  --workspace ./my-channel \
  --llm antigravity \
  --time 12:00 \
  --timezone Asia/Seoul \
  --write
```

1. 생성된 `./my-channel/automation/antigravity/sidecar.json`을 `~/.gemini/config/sidecars/cva-dayline-<slug>/sidecar.json`으로 복사합니다.
2. Antigravity **Automations Dashboard**에서 해당 자동화를 활성화합니다(권한 범위를 확인한 뒤 직접 켜 주세요).

## 5. 브라우저 검증 권장

로컬 서버(`node runtime/bin/cva-dayline.mjs serve --workspace ./my-channel --port 18791`)를 띄운 뒤 Antigravity 내장 브라우저로 `/`, `/period/`, `/timeline/` 화면과 콘솔 에러 0건, `#cva-dayline-attribution` 출처 표시를 한 번에 확인할 수 있습니다.
