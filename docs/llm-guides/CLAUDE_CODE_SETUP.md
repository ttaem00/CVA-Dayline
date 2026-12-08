# Claude Code — CVA-Dayline 1.1.1 설치 및 실행 가이드

## 1. 사전 준비

- Node.js `22.13.0` 이상 (`npm install` 불필요)
- 배포본 루트에서 `python verify_release.py` 실행 → `"status": "PASS"` 확인

## 2. Claude Code 플러그인 설치

이 저장소 루트에는 Claude Code 마켓플레이스 및 플러그인 매니페스트가 포함되어 있습니다.

- `.claude-plugin/marketplace.json`
- `.claude-plugin/plugin.json`
- `skills/cva-dayline/SKILL.md`
- `rules/AGENTS.md`

Claude Code에서 로컬 디렉터리를 플러그인 마켓플레이스로 추가하고 활성화할 수 있습니다:

```bash
claude plugin marketplace add ./
claude plugin install cva-dayline
```

(또는 이 저장소 디렉터리에서 직접 `claude`를 실행해 `skills/cva-dayline/SKILL.md` 지침을 참조하게 할 수 있습니다.)

## 3. 첫 대화 시작 프롬프트 (복사용)

```text
cva-dayline 스킬의 6단계 온보딩 절차대로 내 채널 워크스페이스를 만들어줘.
- 스트리머 이름: <이름>
- 치지직 채널 URL: https://chzzk.naver.com/<32자리채널ID>
- 유튜브 핸들: @<핸들>

2단계에서는 반드시 youtube_api(권장, .env.local 안전 저장) vs keyless 방식을 먼저 질문해주고,
3~5단계의 활동 아크 정리·점수 프로파일·0MB VTT VODMatch를 마친 뒤
로컬 127.0.0.1:18791 데몬 또는 GitHub Pages 자동 갱신 설정까지 완료해줘.
```

## 4. 매일 12:00 자동 제목·분류·그루핑 (Claude 비대화형 스케줄러)

신규 방송이나 유튜브 편집본이 올라왔을 때만 `claude -p`로 증분 큐레이션(새 항목이 없으면 0 토큰 종료)을 돌리려면 매일 12:00 스케줄러 템플릿을 생성하세요.

```bash
# ./my-channel/automation/claude/ 에 Windows(.ps1), macOS(.plist), Linux(systemd/crontab) 생성
node runtime/bin/cva-dayline.mjs automation-config --workspace ./my-channel --llm claude --time 12:00 --write

# 즉시 1회 테스트 실행
node runtime/bin/cva-dayline.mjs auto-curate --workspace ./my-channel --llm claude
```

## 5. 주의 사항

- `.env.local`의 `YOUTUBE_API_KEY` 값을 채팅 화면에 그대로 출력하거나 붙여넣지 마세요 (`set-api-key --open-browser` 숨김 입력 권장).
- 로컬 서버는 `127.0.0.1`에만 바인딩되며 `state/dayline.sqlite`와 비밀키는 `.gitignore`로 보호됩니다.
