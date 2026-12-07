# CVA-Dayline 변경 이력 (Changelog)

이 저장소의 공식 배포 버전은 **v1.0.0** 입니다.

## v1.0.0

- **원터치 6단계 스트리머 온보딩**: `discover-channels` → `youtube_api` / `keyless` 선택 → 12개월 CHZZK·YouTube 백필 및 활동 아크 큐레이션(`curate-export` / `curate-apply`) → 채널별 수확체감 추천 점수 보정(`score-export` / `score-apply`) → 0MB VTT 자막 구간 매칭(`vodmatch-vtt`) → 잔여 미연결/로컬 STT 보조(`vodmatch-export` / `vodmatch-apply` / `vodmatch-stt`).
- **Node 22.13+ 제로 설치 아키텍처**: 별도 `npm install` 없이 Node 내장 `node:sqlite`만으로 로컬 루프백 서버(`127.0.0.1:18791`)와 SQLite 상태를 관리합니다.
- **3개 뷰 통합 제공**: 방송 달력·검색(`/`) · 기간 탐색(`/period/`, 추천순/캐러셀/핵심 방송) · 연간 타임라인(`/timeline/`, 일반 줌 + 전체 조망 미니 카드 실루엣 & FLIP 앵커 확대).
- **무과금 0-LLM 자동 업데이트**: 1회 초기 온보딩 이후에는 추가 LLM 토큰 호출 없이 백그라운드 데몬(`cva-dayline daemon` + `service-config` OS 서비스 템플릿) 또는 서버리스 GitHub Actions 정기 워크플로우(`cva-dayline publish-pages --target github --schedule`)로 최신 방송·유튜브 영상·조회수·VTT 매칭을 자동 갱신합니다.
- **CVA-Loki 선택 연동**: 기존 `CVA-Loki` AI 요약 보고서 디렉터리(`--loki-dir`)를 연결하면 방송 카드와 기간 탐색·타임라인에 요약 링크를 자동 통합합니다.
- **4대 AI CLI 플러그인·스킬 지원**: Codex CLI, Claude Code, Antigravity, Gemini CLI용 매니페스트 및 한국어 설정 가이드 동봉.
- **무결성 검증 및 공개 안전성**: `verify_release.py` SHA-256 검증, `withdrawn`·비공개 초안 자동 제외, `.gitignore` 비밀키/DB 커밋 방지, `TTaem CVA Source-Available License 1.1` 적용.
