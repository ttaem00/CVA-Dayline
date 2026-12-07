# CVA-Dayline Agent Reconciliation & Episode VODMatch Guide (Step 5 Residual Pass & Step 6 Option 1)

Use this workflow in **BOTH** cases:
1. **Post-Step-5 Residual Reconciliation Pass (Automatic):** Immediately after running `vodmatch-vtt`, whenever any `unmatched` edits (`youtube_edit`) or unmatched replays (`youtube_full_replay`) remain (due to missing/disabled subtitles, copyright-muted/unuploaded replays, multi-episode highlight compilations, or older VODs), run `vodmatch-export --fetch-subtitles` -> cross-reference title dates, broadcast log `changes`/`displayTitle`/`whatHappened`, and early/mid/late/clue `transcriptPreview` -> apply verified matches via `vodmatch-apply`.
2. **No Replay Channel (`llm_inferred` / Step 6 Option 1):** When a streamer has no dedicated YouTube full-replay channel and explicit VTT alignment cannot run.

## Workflow

1. Export remaining `unmatched` edits and replays with full-video early/mid/late + clue transcript excerpts, compilation windows, and clue-ranked adaptive-lag candidate broadcasts (`changes`, `displayTitle`, `whatHappened`):
   ```bash
   node runtime/bin/cva-dayline.mjs vodmatch-export --workspace "<ws>" --fetch-subtitles --out "<ws>/state/vodmatch-candidates.json"
   ```
2. Read `<ws>/state/vodmatch-candidates.json` and write ONLY high-confidence matches, standalone off-stream locks, or per-video curation overrides into `<ws>/state/vodmatch-links.json`:
   ```json
   {
     "matches": [
       {
         "videoId": "abc123XYZ01",
         "broadcastKey": "chzzk:12345678",
         "broadcastDate": "2026-11-10",
         "confidence": "high",
         "rationale": "VTT transcript mentions game finale matching 2026-11-10 broadcast contentChanges.",
         "explicitCategories": ["마인크래프트"]
       },
       {
         "videoId": "comp987ZYX2",
         "broadcastKeys": ["chzzk:12340001", "chzzk:12340002"],
         "broadcastDates": ["2026-11-08", "2026-11-10"],
         "confidence": "high",
         "rationale": "Weekly highlights compilation covering November 2nd-week streams matching 11-08 and 11-10 contentChanges."
       },
       {
         "videoId": "offstream01",
         "decision": "standalone_offstream",
         "confidence": "high",
         "rationale": "Off-stream recorded sponsor/music video with no corresponding live CHZZK broadcast.",
         "rejectedDates": ["2026-11-09"]
       }
     ]
   }
   ```
3. Apply verified episode-level matches and standalone locks (`agentStandaloneLocked = true` prevents heuristic re-pairing in future `vodmatch-lite`/`vodmatch-vtt` runs, while `explicitCategories`/`rejectedDates` sync directly to `channel-pack/curation-overrides.json`):
   ```bash
   node runtime/bin/cva-dayline.mjs vodmatch-apply --workspace "<ws>" --input "<ws>/state/vodmatch-links.json"
   ```

## Hard Safety & Semantic Disambiguation Rules

1. **Causal Order & Adaptive Long-Lag Rationale Guard**: Every matched `broadcastDate` MUST satisfy `broadcastDate <= edit.publishedOn` (max 366d). Matches exceeding `90` days without VTT intervals MUST include an explicit, non-empty `rationale` (>= 12 chars) citing concrete title/transcript clues; never link recurring tournament/game titles without evidence.
2. **Standalone Off-Stream Lock (`decision: "standalone_offstream"`)**: When transcript/description confirms an upload is purely off-stream, music/cover, teaser, or outside collected history, set `decision: "standalone_offstream"` with `confidence: "high"` and concrete `rationale` (>= 8 chars). This strips heuristic relations and locks the video against repeated auto-matching.
3. **Loose Clue Disambiguation (`extractedDateClues`)**: `vodmatch-export` surfaces high-recall `extractedDateClues` (e.g., `26/05/01`, `5.1`, `260501`) intentionally without auto-locking. Distinguish real broadcast dates (e.g. `[26/05/01]` in title) from LoL KDA scores (`26/5/1`), game versions (`2.4`, `1.1`), or scorelines before accepting a match.
4. **Undated Special Full Replays & Multi-Day Compilations**: For unmatched `youtube_full_replay` items lacking an explicit date (e.g. undated 3D showcase/concert replays) or compilation replays covering multiple dates, verify against broadcast `title`, `changes`, `durationSeconds`, and `transcriptPreview`, then use `broadcastKey`/`broadcastDate` (single) or `broadcastKeys`/`broadcastDates` (multi).
5. **No Fake Timestamps**: `vodmatch-apply` strictly rejects any `intervals` array (`LLM_ASSIST_CANNOT_FABRICATE_INTERVALS`). LLM matching operates ONLY at the whole-episode (`broadcast_edit`, or `broadcast_replay` for unmatched `youtube_full_replay`) level; applied links are locked against incremental `sync` overwrites. Leave ambiguous candidates unmatched (`confidence: "medium"` or omitted) rather than guessing.
