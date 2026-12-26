# CVA-Dayline Evidence & Resume Reference Guide

This reference accompanies `skills/cva-dayline/SKILL.md` so the primary skill stays compact while retaining every citation, review, and resumable-collection contract.

## 1. Detailed Citation Evidence Types (Post-`context-first` / Detailed Review)

Skip this section while `state/annual-review.json` has `mode: "context-first"`. Use each evidence type **only** when the corresponding field exists in the exported packet.

- **`publisherSource` (date + video ID only)**: Treat as publisher-dated citation only. Quote verbatim phrases (>= 4 chars) from both the edit title and the recorded/changed broadcast title, and pass only that ID in `contextEvidence.replayIds`. Hold if multiple broadcasts occurred that day, a recurring event crossed midnight, or a timestamped URL exists. Never infer ownership or scene offsets.
- **`publisherSource` (verified official replay title & duration)**: Verify broadcast date, participants, events, and sequence. List `contextEvidence.replayIds` in chronological broadcast order starting with the cited source. If an edit is longer than one part, check follow-up entries in `replayHints` (one dated recording per day). Hold if shorter combinations explain the edit.
- **`publisherRange`**: Check both boundary broadcasts and every intervening session. Only when exactly the two endpoint broadcasts contain the same specific event, copy `publisherRange.quote` to `contextEvidence.rangeQuote` and quote the identical event phrase from both broadcast titles in `broadcastQuotes`.
- **`datedPair`**: When an official two-date label matches both original titles and category transitions (neither overnight nor sharing a same-day rival), pass both keys chronologically and set `contextEvidence.datedPair: { subject, category }`. Include both ISO dates and reasoning in `rationale`.
- **`fixtures`**: Verify every matchup listed in the description against live category/title/date records. Only when all match, copy the exact matchup text to `contextEvidence.fixtures.line` and pass all broadcast keys chronologically.
- **`openingQuote` (first 90 seconds)**: Only when the opening quote matches a broadcast segment title AND the game appears verbatim in both description and category, submit `contextEvidence: { game, event, openingQuote }`.
- **`datedChapter` (per-game split official replays)**: First description line date + title must match one recorded broadcast date and contiguous category interval (>= 30 min, duration delta within 5% and 900s). Submit `contextEvidence.datedChapter: { replayId, category, categorySeconds }`.
- **`categoryRun`**: Sum contiguous actual category intervals across chronological broadcasts. Submit only when the unique series/context excludes competing days: `contextEvidence.categoryRun: { subject, categorySeconds }` (include `recordedLabel` verbatim when present). Cite `categorySeconds` and `editSeconds` in `rationale`.
- **`seriesEvidence`**: For chronological multi-session edits where a later unique event appears in both the changed broadcast title and transcript `quotes`, pass all keys chronologically with `contextEvidence.series: { subject, event, at }` (exact numeric `at` from `quotes`). Never treat `at` as a seek URL timestamp.
- **`discussion`**: For talk-show edits where `headline` and `chapter` appear separately in the representative title and a timed title change, verify publication precedes the next broadcast and edit duration fits the interval. Submit `contextEvidence.discussion: { headline, chapter, seconds }`.
- **`numberedReplays`**: For long edits citing part 1 of an official numbered replay series, verify exact title, sequential game transitions, completion markers, and summed length. Pass chronological `broadcastKeys` and `contextEvidence.numberedReplays.replayIds`.
- **`simulcast` / collaborator overlap**: Verify every cited peer recording names the host and matches start/end clocks uniquely. Submit `contextEvidence.simulcast` as ordered video ID strings matching `broadcastKeys`. For `peerOverlap`, require `peerId` and `participant` together on one unique session.
- **Interval-only partial clip (`interval_only_clip`)**: Preserve verified timestamp seek links and `alignedIntervalEvidence`, and abstain from assigning a single representative broadcast.

## 2. Game Evidence & Calendar Cover Rules

- In `broadcastCurations[].games`, quote game titles verbatim from `gameEvidence` with the exact `videoId` identifier (including `chzzk:121@1800` or `record:youtube_replay:...` prefixes). Never convert these evidence IDs into URLs or edit matches.
- `coverCategory` may be set to an exact `changes[].category` string when announcements/title transitions consistently point to one main program. Never invent scenes or overwrite verified play durations.
- Mark non-game broadcasts explicitly via `contentType`: `chat`, `test`, `notice`, `watch`, or `wait`. Never classify these as `story` games.

## 3. Resumable Collection (`youtubeResume`) & Cooldown Policy

- **Default `--youtube-mode auto`**: Reuses saved key/consent for YouTube Data API v3 first; on TTY prompts `[1/2/3, Enter=1]` for 1-click Google login (with portable `.tools/google-cloud-sdk` auto-install and dedicated `cva-dayline-*` free project protection); otherwise falls back smoothly through **`2) yt-dlp fast → 3) built-in Node script (ytInitialData + watch player) → 4) public RSS + --auto-resume → 5) host/local LLM collection`**.
- **Modes**:
  - `fast`: advances up to 800 items per slice (~250ms spacing); waits >= 30m between slices.
  - `instant`: loads public listing rapidly first, then enriches details asynchronously.
  - `public` / `trickle`: 1 detail item per batch (captions: up to 8 items or 3m per batch), >= 30m cooldown.
- **Rate-limit / Bot-limit handoff (`botLimitHandoff.detected === true`)**:
  - Wait >= 6h (or server-indicated longer `blockedUntilMs`). Respect the shared per-user-account cooldown across channels.
  - Never scrape YouTube web pages or bypass CAPTCHA/`/sorry/` during cooldown.
  - Notify the user they can link Google official free API in Studio (`http://127.0.0.1:<port>/studio/`) to bypass the 6h keyless cooldown immediately.
- **Checking & Resuming**:
  - Inspect `state/youtube-resume.json` (`status`: `waiting`/`collecting`/`complete`/`needs_review`, `stage`: `identity`/`catalog`/`captions`, `nextAt` UTC).
  - Never launch duplicate collectors on the same workspace.
  - Resume interrupted collection:
    `node "CLI" recap --workspace "W" --existing --fetch-youtube --review --serve --auto-resume`
  - Resume captions only (offline cache when limited):
    `node "CLI" recap --workspace "W" --existing --match-captions --review`
    `node "CLI" recap --workspace "W" --existing --fetch-captions --review` (only when allowed and `!limited`).
- **Feed-only / Exhaustion honesty**: `feedOnly: true` or `ready` alone does NOT prove full 1-year YouTube completion. Require `catalog.exhausted === true` (end of playlist or 8 consecutive items strictly before window start per tab).
- **24-hour review window**: When `sweepStartedAt` is present and `preparedAt` is older than 24h (or new videos arrived or `mode !== "context-first"`), refresh `state/annual-review.json` with `--existing --review` before applying decisions.
