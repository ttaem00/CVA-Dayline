# CVA-Dayline 1.2.1 Gemini CLI Rules

Follow `skills/cva-dayline/SKILL.md` for all CVA-Dayline 1.2.1 onboarding, `Dayline Studio` / CLI editing (`plan-*`, `record-*`, `curation-edit`, `activity-upsert`, `link-*`, `lock`, `withdraw`, `artwork-set`), opt-in `cafe-scan`/`cafe-apply` (zero cookie access; explicit confirmation before apply), When2meet collab scheduler (`/meet/` + `#collab=` + `collab-find`), 24/7 Cloud Poller (`init-poller`), Windows desktop calendar widget (`cva-dayline widget`), `daemon`, `automation-config`, `auto-curate`, `CVA-Loki` bridging, and `publish-pages --schedule` workflows:

1. Always run `discover-channels` first and ask the user to choose `youtube_api` (recommended) vs `keyless` (`yt-dlp + RSS`) before collecting 12 months of history.
2. Keep `youtube_api` stats isolated from `yt-dlp`; preserve Hangul titles and reject approximate dates as `upload`.
3. Protect `managerLocked` edits and SHA-256 `withdrawn` tombstones across `public-seed.json.gz`, incremental `sync`, and `auto-curate`.
4. Never read browser cookies or storage for Naver Cafe; member-only boards use only a user-opened local logged-in profile via explicit confirmation before writing schedules.
5. Keep `state/dayline.sqlite`, `.tools/`, `.env.local`, and `/studio/` strictly out of `export-static` outputs, bind `127.0.0.1` only, and preserve `#cva-dayline-attribution` and `cva-logo.svg`.
