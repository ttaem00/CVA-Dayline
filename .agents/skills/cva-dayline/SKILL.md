---
name: cva-dayline
description: One-touch streamer setup for CVA-Dayline 1.1.6 broadcast calendar, archive search, adaptive period explorer, interactive timeline (`127.0.0.1:18791`), 0-LLM sleep-resilient sync daemon, daily 12:00 4-LLM incremental auto-curation, adaptive VODMatch, bidirectional CVA-Loki content_cards bridge, and scheduled GitHub/Cloudflare Pages export (`Source-Available 1.1`).
---

# CVA-Dayline 1.1.6 Streamer Onboarding & Operation

Follow this exact **6-step workflow** (works identically across Codex, Claude Code, Antigravity, and Gemini CLI; non-interactive tests/automation may pass explicit flags):

1. **Step 1 — Channel Identification & Replay Channel Auto-Detection (`discover-channels`)**:
   - Confirm streamer name, CHZZK channel URL/ID, and YouTube main channel URL/`@handle`.
   - Run `node runtime/bin/cva-dayline.mjs discover-channels --chzzk <url> --youtube <handle> [--youtube-vod <handle>]` to automatically detect any dedicated full-replay (`다시보기`/`풀버전`) YouTube channel and confirm with the user.

2. **Step 2 — Ask Provider Choice & Assisted YouTube API Key Setup (Mandatory Disclosure)**:
   - Ask the user which ongoing sync provider to configure BEFORE running 12-month backfill:
     - **Option A (`youtube_api`, Recommended):** Free official quota, highest stability, zero blocking risk, no `yt-dlp` mixing, honors 30-day API observation refresh.
       - **Semi-auto (`setup-youtube-key`):** Check `gcloud` login -> enable `youtube.googleapis.com` -> create a YouTube-restricted key (`--api-target=service=youtube.googleapis.com`) -> verify once -> save into `<ws>/.env.local` outside `web/`. Prompt user only for browser Google login / initial GCP ToS acceptance if needed.
       - **Guided browser masked fallback (`set-api-key --open-browser`):** If `gcloud` is missing or blocked, open Google Cloud Console (`apis/credentials`), wait for user to create/copy the key, and read it via masked stdin prompt directly into `.env.local` (**never ask users to paste raw `AIza...` keys in chat, never echo raw keys in stdout/logs**).
     - **Option B (`keyless`: `yt-dlp + RSS`):** Start immediately without an API key (`--provider keyless`, uses `SHA2-256SUMS`-verified `yt-dlp` initial backfill + RSS incremental polling with `--extractor-args "youtube:lang=ko;youtubetab:approximate_date"`). **Explicitly warn the user:** `yt-dlp` is an unofficial scraping path and may become unstable or stop due to YouTube HTML changes, rate limits, or temporary IP blocks.

3. **Step 3 — 12-Month Backfill, Auto Live-Stats Sync & 2-Pass Batched Host-LLM Curation**:
   - Run `init` + `sync --full-backfill` (or `setup --no-serve`) to collect 12 months of CHZZK broadcasts (including `OPEN` live viewer snapshots accumulated on incremental runs) and YouTube `/videos` + `/streams` + `/shorts` (Shorts kept strictly separated; never overwrite Korean titles with English auto-translations or save approximate playlist relative dates as `published_on`/`upload`).
   - `sync` automatically attempts a best-effort read-only public live-stats sync (`syncExternalLiveStats`); if any external stats host returns `403`/Turnstile/CAPTCHA or is unreachable, `cva-dayline` stops immediately without bypass and cleanly falls back to optional manual `node runtime/bin/cva-dayline.mjs import-live-stats --workspace "<ws>" --input <file>` (or 0-penalty VOD+YouTube scoring when absent).
   - **Pass 1 — Channel-Pack Overview (`--pack-overview-only`):** Run `node runtime/bin/cva-dayline.mjs curate-export --workspace "<ws>" --pack-overview-only --out "<ws>/state/curation-overview.json"`, inspect `candidateSignals` + `llmOptimizationSignals`, and apply initial arc definitions (labeling external pro-match/sports/show watch-parties as `"type": "watchparty"` with `"role": "spectating"`) and streamer-specific `channelPackPatch` rules via `curate-apply --workspace "<ws>" --input "<ws>/state/curation-overview-plan.json"` (syncs `channel-pack/` and locks baseline curations).
   - **Pass 2A — Automated Full Batch Sweep (Optional When Headless CLI Installed):** Or run `node runtime/bin/cva-dayline.mjs auto-curate --workspace "<ws>" --full` to iterate checkpointed batches (`25` broadcasts + `30` edits per call) across all eligible historical items.
   - **Pass 2B — Interactive Host Batch Loop (Default Across All 4 Platforms, Prevents Token Overflow):** Repeat until `hasWork` is `false`:
     1) Export one bounded batch: `node runtime/bin/cva-dayline.mjs curate-export --workspace "<ws>" --incremental --max-broadcasts 25 --max-edits 30 --out "<ws>/state/curation-corpus.json"`.
     2) Read that batch (`broadcasts` plus `youtubeEdits` including any `needsBroadcastMatch` + `candidateBroadcasts` + `transcriptExcerpt`) and follow `prompts/activity-curation-prompt.md` to produce `broadcastCurations` (`displayTitle`, `roleLabel`, `whatHappened`, `whyWatch`, `gameChapters`), `editCurations` (`topicHint`, `explicitCategories`, and `matchedBroadcastKeys` + `matchConfidence` + `matchReason` — or `matchConfidence: "none"` for standalone content), and `activities`/`channelPackPatch`.
     3) Apply non-destructively with `--keep-auto`: `node runtime/bin/cva-dayline.mjs curate-apply --workspace "<ws>" --input "<ws>/state/curated-activities.json" --keep-auto`.

4. **Step 4 — Adaptive Per-Streamer Scoring Calibration (`scoring-profile.json`)**:
   - Run `node runtime/bin/cva-dayline.mjs score-export --workspace "<ws>" --out "<ws>/state/scoring-diagnostics.json"`.
   - Inspect median/quartiles/outlier ratio/upload cadence per `prompts/scoring-profile-prompt.md`, tune parameters within safe bounds, and run `score-apply --workspace "<ws>" --input "<ws>/state/scoring-profile-input.json"` so `daemon` and `export-static` score deterministically without LLM overhead.

5. **Step 5 — Precision VTT `VODMatch` & Automatic Agent Residual Pass (When Replay Channel Exists)**:
   - If the streamer has a YouTube replay channel, run `node runtime/bin/cva-dayline.mjs vodmatch-vtt --workspace "<ws>"` (`0MB` video download via `--write-auto-sub --skip-download`, no artificial 60-day cap or 80/120 count cap; 2-stage `0..120d -> 121..366d` matching) to pair replays with CHZZK `broadcast_records` (`broadcastDate <= publishedOn`) and align dialogue timestamps into `dayline_vodmatch_intervals`.
   - **Residual `unmatched` Agent Reconciliation Pass (Mandatory Step 5 -> Step 6 Bridge):** Even when a replay channel exists, some edits can remain `unmatched` due to missing/disabled subtitles, copyright-muted or unuploaded replays, multi-broadcast compilations, or older VODs. Right after `vodmatch-vtt`, run `vodmatch-export --workspace "<ws>" --fetch-subtitles --out "<ws>/state/vodmatch-candidates.json"`; if `unlinkedEditCount > 0`, automatically cross-reference title dates + broadcast log `changes`/`displayTitle`/`whatHappened` + transcript excerpts per `prompts/vodmatch-llm-assist-prompt.md` (using `broadcastDates` + `broadcastKeys` arrays for multi-episode compilations -> `multi_broadcast`, `decision: "standalone_offstream"` to lock off-stream videos, and `explicitCategories`/`rejectedDates` for pack overrides) and apply high-confidence decisions via `vodmatch-apply --workspace "<ws>" --input "<ws>/state/vodmatch-links.json"`.

6. **Step 6 — No Replay Channel or Remaining Unlinked Edits (`--vodmatch-mode`, Mandatory 3-Choice Prompt when No Replay Channel)**:
   - Always enforce causal order (`broadcastDate <= publishedOn` / `diffDays >= 0`; use adaptive lag window instead of any fixed 60-day cutoff). When no YouTube replay channel exists (`--vodmatch-mode auto|llm_inferred|local_stt|skip`), ask the user to choose one:
     1) **LLM Episode Assist (`llm_inferred` / `llm_assist`, Recommended):** Run `vodmatch-export --fetch-subtitles` (samples early/mid/late cues & proper-noun clues across full video) -> review against candidate broadcasts per `prompts/vodmatch-llm-assist-prompt.md` (`>90d` matches without intervals require `confidence: "high"` + explicit rationale >= 12 chars; supports `broadcastDates`/`broadcastKeys` arrays -> `multi_broadcast` or single broadcast -> `inferred`) -> `vodmatch-apply` (never fabricate interval seconds).
     2) **Local STT Generation (`local_stt`):** Run `vodmatch-stt-plan` FIRST and present exact target count, total hours, estimated runtime, and bandwidth warning to the user; only run `vodmatch-stt --confirm-heavy-stt --months <N> --max-broadcasts <K>` after explicit user confirmation (`faster-whisper`/`whisper` auto-detected if `--stt-cmd` omitted; still fetches missing edit YouTube VTTs).
     3) **Skip Episode Inference (`skip`):** Keep only explicit description dates/links, start local viewer (`serve`/`daemon` on `127.0.0.1:18791`) or `publish-pages` (`--target github|cloudflare`).

## Security & Attribution Rules

- Keep `.env.local`, `.tools/`, and `state/dayline.sqlite` outside `web/`.
- Preserve `LICENSE` (`Source-Available 1.1`, explicitly permitting monetized streamer self-channel use) and `#cva-dayline-attribution` (`cva-logo.svg` + `ttaem.com`, `CVA-Dayline`, `CVA-Loki`).

## Ongoing Auto-Update & Daily 12:00 Auto-Curation Modes (After Step 6)

- **Local PC Daemon (0-LLM):** Run `node runtime/bin/cva-dayline.mjs daemon --workspace "<ws>" --port 18791` (automatically chains `sync` -> incremental `vodmatch-vtt --incremental` when replay channel is configured -> deterministic scoring updates with 0 LLM tokens). Generate OS startup helpers with `node runtime/bin/cva-dayline.mjs service-config --workspace "<ws>" --platform windows|macos|linux --write`.
- **Daily 12:00 Incremental LLM Auto-Curation (4 Supported LLMs):** Run `node runtime/bin/cva-dayline.mjs automation-config --workspace "<ws>" --llm all --time 12:00 --timezone Asia/Seoul --write` to generate daily 12:00 scheduled automation files under `<ws>/automation/` for **Codex** (`automation.toml` + OS scheduler), **Claude Code** (OS task calling `auto-curate --llm claude`), **Antigravity** (`sidecar.json` `"builtin": "schedule"` `0 12 * * *`), and **Gemini CLI** (OS task calling `auto-curate --llm gemini`). The runner `auto-curate` skips with 0 LLM tokens whenever `curate-export --incremental` finds no uncurated items.
- **Serverless GitHub Pages (PC-Off):** Run `node runtime/bin/cva-dayline.mjs publish-pages --workspace "<ws>" --target github --schedule --out "<ws>/dist-pages" --base-path /<repo>` to generate `.github/workflows/dayline-auto-pages.yml` at repo root (`seed-hydrate --if-empty` + `public-seed.json.gz`, optional `YOUTUBE_API_KEY` secret with non-stop `rss_public` fallback, `vodmatch-vtt --soft-fail`, `actions/cache` SQLite & `.tools` persistence, zero secrets or `.sqlite` in `dist-pages`).
- **Hybrid Key File & One-Touch Full Auto-Curate:** Pass `--youtube-api-key-file <path>` on `init`/`setup`/`sync`/`daemon`/`auto-curate`; use `auto-curate --full` to curate all historical broadcasts & edits across checkpointed batches (`25`+`30`).
