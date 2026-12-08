# CVA-Dayline 1.1.0 Gemini CLI Rules

Follow `skills/cva-dayline/SKILL.md` for all CVA-Dayline 1.1.0 6-step onboarding, `setup`, `sync`, `score-export`/`score-apply`, `vodmatch-vtt`, `vodmatch-export`/`vodmatch-apply`, `daemon`, `service-config`, `automation-config`, `auto-curate`, `CVA-Loki` bridging, and `publish-pages --schedule` workflows:

1. Always run `discover-channels` first (detecting main + replay YouTube channels) and ask the user to choose `youtube_api` (recommended — provision via `setup-youtube-key` or masked `set-api-key --open-browser`, never logging raw keys) vs `keyless` (`yt-dlp + RSS` with scraping/rate-limit risk disclosure) before collecting 12 months of history.
2. Keep `youtube_api` stats isolated from `yt-dlp`. Keyless initial backfill uses `SHA2-256SUMS`-verified `yt-dlp` into `<workspace>/.tools/` with `youtube:lang=ko` (never overwriting Korean titles or persisting approximate relative dates as `upload`); Step 5 `vodmatch-vtt` fetches public VTT subtitles only (`--skip-download`, 0MB video).
3. Calibrate per-channel adaptive weights via `score-export` + `prompts/scoring-profile-prompt.md` -> `score-apply`.
4. Enforce `broadcastDate <= publishedOn` (`diffDays >= 0`, adaptive lag window with `high` confidence for `>90d` matches) on all `VODMatch` inference; never pass `vodmatch-stt` without showing `vodmatch-stt-plan` warnings and getting `--confirm-heavy-stt`.
5. Keep `state/dayline.sqlite`, `.tools/`, and `.env.local` outside `web/`, bind `127.0.0.1` only, and preserve `#cva-dayline-attribution` and `cva-logo.svg`.
