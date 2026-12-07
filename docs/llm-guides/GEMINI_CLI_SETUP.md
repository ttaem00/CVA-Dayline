# Gemini CLI — CVA-Dayline 1.0.0 설치 및 실행 가이드

## 1. 사전 준비

- Node.js `22.13.0` 이상 (`npm install` 불필요)
- 루트에서 `python verify_release.py` 실행 → `"status": "PASS"` 확인

## 2. Gemini CLI 확장(Extension) 연결

이 저장소 루트에는 Gemini CLI 확장 매니페스트와 전용 컨텍스트 파일이 포함되어 있습니다.

- `gemini-extension.json`
- `rules/GEMINI.md`
- `skills/cva-dayline/SKILL.md`

로컬 확장으로 연결하려면 저장소 디렉터리에서 다음을 실행하세요:

```bash
gemini extensions link .
```

## 3. 첫 대화 시작 프롬프트 (복사용)

```text
cva-dayline 스킬(skills/cva-dayline/SKILL.md)과 rules/GEMINI.md 규칙을 따라
스트리머 <이름>(치지직: <URL>, 유튜브: <@핸들>)의 CVA-Dayline 1.0.0 워크스페이스를 구성해줘.
API 키 방식 선택을 먼저 묻고, 12개월 백필 -> curate/score -> 0MB vodmatch-vtt ->
127.0.0.1:18791 데몬 및 정적 GitHub Pages 자동 갱신 워크플로우까지 진행해줘.
```

## 4. 무과금 자동 갱신 확인

- PC 상시 운영: `node runtime/bin/cva-dayline.mjs daemon --workspace ./my-channel` + `service-config --write`
- 서버리스 운영: `node runtime/bin/cva-dayline.mjs publish-pages --workspace ./my-channel --target github --schedule --workflow-out ./.github/workflows/dayline-auto-pages.yml --out ./dist-pages --base-path /my-channel`
