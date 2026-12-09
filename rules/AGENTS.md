# CVA-Dayline 1.2.1 Agent Instructions

Use `skills/cva-dayline/SKILL.md` (and `.agents/skills/cva-dayline/SKILL.md`) and follow the **6-step onboarding order**, **Dayline Studio & CLI management**, **collab-find & `.ics`**, and **Windows desktop widget** workflows:

1. Resolve streamer name, CHZZK channel, YouTube main channel, and detect any replay channel (`discover-channels`).
2. Before running backfill, ask the user to choose `youtube_api` (recommended — automate via `setup-youtube-key` with `gcloud`, or masked stdin via `set-api-key --open-browser`, never printing raw `AIza...` keys) vs `keyless` (`yt-dlp + RSS`, explicitly disclosing scraping/rate-limit instability). Never mix `youtube_api` statistics polling with `yt-dlp`.
3. Backfill 12 months (`setup` / `init` + `sync --full-backfill`) preserving Hangul titles (`youtube:lang=ko`) and rejecting approximate flat-playlist dates from `published_on`/`upload`, then run Pass 1 (`--pack-overview-only`) + incremental curation batches (`curate-export --incremental` -> `curate-apply --keep-auto` or `auto-curate --full`).
4. Calibrate channel scoring via `score-export` + `prompts/scoring-profile-prompt.md` + `score-apply`.
5. When a replay channel exists, run `vodmatch-vtt` (`--write-auto-sub --skip-download`, 0MB video download) and run the residual pass (`vodmatch-export --fetch-subtitles` -> `vodmatch-apply`) for any remaining `unmatched` edits.
6. Support manager schedule/record/curation edits via `plan-*`, `record-*`, `curation-edit`, `activity-upsert`, `link-*`, `lock`, `withdraw`, `artwork-set`, opt-in `cafe-scan`/`cafe-apply` (strictly zero cookie/storage access; manager approval required before `cafe-apply`), serverless collab coordination (`collab-find` + `public-schedule.json` / `schedule.ics`), and Windows desktop wallpaper widget (`cva-dayline widget`).
7. Keep `.env.local`, `.tools/`, `state/dayline.sqlite`, and loopback-only `/studio/` outside `export-static` outputs, preserve `LICENSE` (`TTaem CVA Source-Available License 1.1`) and `#cva-dayline-attribution`.
