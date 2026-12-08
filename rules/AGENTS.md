# CVA-Dayline 1.1.0 Agent Instructions

Use `skills/cva-dayline/SKILL.md` (and `.agents/skills/cva-dayline/SKILL.md`) and strictly follow the **6-step onboarding order** plus daily `automation-config` / `auto-curate` templates:

1. Resolve streamer name, CHZZK channel, YouTube main channel, and detect any replay channel (`discover-channels`).
2. Before running backfill, ask the user to choose `youtube_api` (recommended — automate via `setup-youtube-key` with `gcloud`, or masked stdin via `set-api-key --open-browser`, never printing raw `AIza...` keys) vs `keyless` (`yt-dlp + RSS`, explicitly disclosing scraping/rate-limit instability). Never mix `youtube_api` statistics polling with `yt-dlp`.
3. Backfill 12 months (`setup` / `init` + `sync --full-backfill`) preserving Hangul titles (`youtube:lang=ko`) and rejecting approximate flat-playlist dates from `published_on`/`upload`, then run `curate-export` (`llmOptimizationSignals`) + `prompts/activity-curation-prompt.md` + `curate-apply` (`activities`, `broadcastCurations`, `channelPackPatch`); keep Shorts separated from Long-form edits.
4. Calibrate channel scoring via `score-export` + `prompts/scoring-profile-prompt.md` + `score-apply` (`channel-pack/scoring-profile.json`).
5. When a replay channel exists, run `vodmatch-vtt` (`--write-auto-sub --skip-download`, 0MB video download, 2-stage `0..120d -> 121..366d` matching) for VTT interval alignment (`broadcastDate <= publishedOn`), and if any `unmatched` edits remain afterwards (missing subtitles, copyright-muted/unuploaded replays, or compilations), automatically run the Step 5 -> Step 6 residual pass (`vodmatch-export --fetch-subtitles` -> agent title-date/`changes`/transcript cross-check -> `vodmatch-apply`, supporting `broadcastDates`/`broadcastKeys` arrays for `multi_broadcast`, `decision: "standalone_offstream"` locks, and `explicitCategories`/`rejectedDates`).
6. When no replay channel exists (or when deeper audio alignment is requested), present the 3 choices (`--vodmatch-mode` / `llm_inferred` via `vodmatch-export --fetch-subtitles` / `vodmatch-apply` with no fake intervals; `local_stt` via `vodmatch-stt` ONLY after `vodmatch-stt-plan` numeric runtime warning + `--confirm-heavy-stt`; or `skip`) before finalizing `127.0.0.1:18791` or `publish-pages`.

- Verify Node >= 22.13.0 (`node:sqlite` built-in, zero npm install required).
- Store `.env.local`, `.tools/`, and `state/dayline.sqlite` strictly outside `web/`, protected by `.gitignore`.
- Preserve `LICENSE` (`TTaem CVA Source-Available License 1.1`) and `#cva-dayline-attribution` (`cva-logo.svg` + `ttaem.com`, `CVA-Dayline`, `CVA-Loki`).
