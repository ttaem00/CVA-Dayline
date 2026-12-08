# CVA-Dayline Broadcast Activity Curation Guide

Use this prompt after `cva-dayline setup` (or `cva-dayline sync`) to refine raw 1-year broadcast titles into clean **Servers**, **Tournaments**, **Collabs**, and **Story Campaigns** without inventing dates or mixing unrelated streams.

## Workflow

1. **Pass 1 — Channel-pack overview (`--pack-overview-only`) or compact 1-year export:**
   ```bash
   node runtime/bin/cva-dayline.mjs curate-export --workspace "<ws>" --pack-overview-only --out "<ws>/state/curation-overview.json"
   ```
   Or for a paginated incremental batch (recommended for onboarding large channels or daily incremental runs — repeat until `hasWork: false`):
   ```bash
   node runtime/bin/cva-dayline.mjs curate-export --workspace "<ws>" --incremental --max-broadcasts 25 --max-edits 30 --out "<ws>/state/curation-corpus.json"
   ```
2. Read `<ws>/state/curation-corpus.json` (`broadcasts`, `youtubeEdits` including any `needsBroadcastMatch` + `candidateBroadcasts` + `transcriptExcerpt`, `candidateSignals`, and `llmOptimizationSignals`) and write refined arcs, broadcast curations, edit curations/matches, and streamer-specific `channelPackPatch` rules into `<ws>/state/curated-activities.json`:
   ```json
   {
     "activities": [
       {
         "id": "trn-chzzk-cup-2026",
         "title": "치지직컵 2026",
         "type": "tournament",
         "summary": "2026년 치지직 공식 팀 대전 참가 기록",
         "aliases": ["치지직컵"],
         "members": [
           { "broadcastKey": "chzzk:123456", "date": "2026-08-15", "role": "actual_participation" },
           { "broadcastKey": "chzzk:123789", "date": "2026-08-16", "role": "practice" }
         ]
       }
     ],
     "broadcastCurations": [
       {
         "broadcastKey": "chzzk:123456",
         "displayTitle": "치지직컵 결승전 (팀 결성 ~ 우승)",
         "roleLabel": "대회 결승",
         "whatHappened": "예선 조별리그와 결승전을 하루에 연속 진행",
         "whyWatch": "마지막 세트 역전승 명경기",
         "gameChapters": [
           { "category": "소통", "title": "1부 팀 전략 회의", "startSeconds": 0, "endSeconds": 1800 },
           { "category": "리그 오브 레전드", "title": "2부 결승 풀세트", "startSeconds": 1800, "endSeconds": 9600 }
         ]
       }
     ],
     "editCurations": [
       {
         "videoId": "editId11chr",
         "topicHint": "결승 마지막 세트 바론 한타 역전 하이라이트",
         "explicitCategories": ["리그 오브 레전드"],
         "explicitActivityIds": ["trn-chzzk-cup-2026"],
         "matchedBroadcastKeys": ["chzzk:123456"],
         "matchConfidence": "high",
         "matchReason": "자막·제목과 방송 챕터 일치"
       }
     ],
     "channelPackPatch": {
       "streamer": {
         "channelPrefixPatterns": ["^\\[채널태그\\]\\s*"]
       },
       "taxonomy": {
         "categoryAliasAdditions": [["마인크래프트", ["마크서버", "야생서버"]]],
         "sharedEventHeaderPatterns": ["^합동서버\\s*\\d+일차"]
       },
       "curation": {
         "explicitEditCategories": { "sampleEditId1": ["마인크래프트"] }
       }
     },
     "withdrawnIds": []
   }
   ```
   - When an item in `youtubeEdits` has `needsBroadcastMatch: true`:
     - **Single-episode edits**: if `candidateBroadcasts` + `transcriptExcerpt` clearly identify the original stream, set `matchedBroadcastKeys: ["chzzk:..."]`, `matchConfidence: "high"`, and a concise `matchReason`.
     - **Weekly / monthly highlight compilations (`compilationWindow` present or `주간/월간 하이라이트/핫클립 모음`)**: `candidateBroadcasts` is already narrowed to that calendar window and `transcriptExcerpt` includes `@MM:SS` multi-scene samples across the full video. Compare those `@MM:SS` scenes, games, and titles against `candidateBroadcasts`, link ALL corroborated source broadcasts (`2~12` keys) in `matchedBroadcastKeys` with `matchConfidence: "high"`, and do NOT discard compilations as `"none"` merely because multiple broadcasts appear.
     - Only if the edit is genuinely off-stream/sponsored IRL or an isolated vlog with NO matching candidate broadcast, set `matchedBroadcastKeys: []`, `matchConfidence: "none"`, `matchReason: "단독 콘텐츠"` (`agentStandaloneLocked = true` prevents future re-prompting).
     - Omit match fields if uncertain so VTT/STT can retry later.
3. Apply back to SQLite + `channel-pack/` (automatically validates regexes and updates `web/channel-pack/`). For incremental batches use `--keep-auto` so prior `auto` / `llm_blind` entries are preserved:
   ```bash
   node runtime/bin/cva-dayline.mjs curate-apply --workspace "<ws>" --input "<ws>/state/curated-activities.json" --keep-auto
   ```
   Then export `curate-export --incremental` again and repeat until `hasWork` is `false`.

## Host-LLM Optimization Signals (`llmOptimizationSignals`)

- `uncategorizedEdits`: YouTube edits (`youtube_edit`) whose titles yield no category match yet. Map clear recurring series/slang to `channelPackPatch.taxonomy.categoryAliasAdditions` or `customTextCategoryRules`, or set per-video `channelPackPatch.curation.explicitEditCategories`.
- `crypticOrMultiPartBroadcasts`: Multi-part (`+`, `·`, `1부/2부`) or cryptic/short-titled broadcasts. Write clean human titles and summaries in `broadcastCurations` (non-destructive; `manager_locked = 1` entries are never overwritten).
- `observedRawCategories` & `detectedTitlePrefixes`: Add streamer-specific title brackets/prefixes (`[멤버A]`, `【채널명】`) to `channelPackPatch.streamer.channelPrefixPatterns` (valid JS regex strings only) so titles clean up across Search, Period, and Timeline without editing source code.

## Strict Classification & Lock Rules

1. **`tournament` (`서버·대회` > 대회)**:
   - Include ONLY genuine competitive tournaments/cups where the **streamer actually competes** (e.g., team cups, scrim/draft tournaments, poker/custom cups).
   - **Never classify external broadcast watch-parties (`같이보기`, `입중계`, `응원방`, `관전`, Olympics/World Cup/esports pro match relays) or entertainment "월드컵" segments (`노래 월드컵`, `이상형 월드컵`, `게임 월드컵`, etc.) as `tournament`.**
   - Classify recurring external pro-match / sports / show spectating series as **`"type": "watchparty"`** (and set member `"role": "spectating"`), OR mark single-off spectating streams with `role: "spectating"`, so competitive self-played tournaments and external watch-parties stay cleanly separated.
   - Split distinct seasonal tournaments/cups (e.g. `2025` vs `2026`, or `시즌 1` vs `시즌 2`) into separate activities rather than merging across >60-day gaps.
   - Use `role: "actual_participation"` only when the streamer played/scrimmed as a contestant; use `"spectating"` for watch-parties (`입중계`, `같이보기`, `관전`).
2. **`server` (`서버·대회` > 서버)**:
   - Group multi-day streamer servers/RP/survival arcs (Minecraft, GTA RP, Rust, Palworld, Once Human, etc.) with **at least 2 distinct broadcast dates** under one clean server title. Split distinct server seasons cleanly.
3. **`collab` (`합방`)**:
   - Group explicit recurring/named guest/co-op collaborations (`(w. A, B)`, `합방`, party-game/survival co-op arcs, scrims/custom matches). Omit isolated trivial 1-off mentions unless multiple notable streams share a clear theme.
4. **`story` (`스토리`)**:
   - Only genuine single-player story/campaign playthroughs or multi-part marathon arcs spanning **at least 2 distinct dates**. Never tag daily LoL/ranked/Just Chatting streams as `story`.
5. **Ground-Truth Purity & Incremental Lock**:
   - Check `candidateSignals` (high-recall bracket tags, worldcup/cup/server/collab candidates) against actual `broadcasts` entries. Every `broadcastKey` and `date` MUST come verbatim from `curate-export` JSON.
   - Omit empty categories cleanly (the viewer automatically hides empty `서버·대회`, `합방`, and `스토리` sections).
   - Once applied via `curate-apply`, curated activities and `withdrawnIds` are locked across incremental `sync` runs so baseline curations do not drift.
