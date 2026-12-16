# CVA-Dayline Adaptive Scoring Profile Guide

Use this prompt during onboarding (Step 4) or periodic re-calibration to tune per-streamer scoring parameters in `channel-pack/scoring-profile.json` from real 12-month corpus statistics.

## Workflow

1. Export the channel's 12-month distribution summary + deterministic baseline proposal:
   ```bash
   node runtime/bin/cva-dayline.mjs score-export --workspace "<ws>" --out "<ws>/state/scoring-diagnostics.json"
   ```
2. Read `<ws>/state/scoring-diagnostics.json` (`distribution.edits`, `shorts`, `replays`, `broadcasts`: `median`, `p25`, `p75`, `p90`, `max`, `outlierRatio`, `uploadsPerMonth`, `recentSamples`, `topSamples`) and inspect `bounds` and `suggestedProfile`.
3. Write a calibrated profile (keeping every parameter strictly inside `bounds`, preferring modest data-grounded adjustments over extreme values) into `<ws>/state/scoring-profile-input.json`:
   ```json
   {
     "source": "llm_profile",
     "tauHours": 18,
     "shortTauHours": 16,
     "vodTauHours": 36,
     "priorK": 0.15,
     "tailWeight": 0.35,
     "keyQuotaRatio": 0.28,
     "targetAnnualKeyCount": 56,
     "durationVsViewWeight": 0.30,
     "rationale": "Concise explanation of channel view scale, upload cadence, and tail variance."
   }
   ```
4. Apply the profile (auto-clamps bounds, updates `channel-pack/scoring-profile.json`, refreshes `pack-data.js` / `browser-pack.js`, and recomputes CHZZK VOD scores):
   ```bash
   node runtime/bin/cva-dayline.mjs score-apply --workspace "<ws>" --input "<ws>/state/scoring-profile-input.json"
   ```

## Parameter Tuning Principles

- **`tauHours` / `shortTauHours` / `vodTauHours` (View Maturation Curve Half-Scale)**:
  - High upload cadence (`>= 15/mo`) or fast viral spikes: shorten `tauHours` (`12-16h`) / `shortTauHours` (`10-14h`) so 1-day-old uploads are evaluated promptly.
  - Low cadence (`<= 5/mo`) or long-tail evergreen guides: lengthen `tauHours` (`22-30h`) / `vodTauHours` (`42-60h`) so slow-burn uploads are not over-penalized or prematurely inflated.
- **`priorK` (Bayesian Median Shrinkage)**:
  - Noisy low-median channels (`median <= 5k`) or spiky channels where <12h uploads swing wildly: keep `priorK` near `0.18-0.25` to suppress early noise.
  - Stable high-median channels (`median >= 100k`): `0.12-0.15` preserves early surge sensitivity.
- **`tailWeight` (Rank Percentile vs Log-Magnitude Blend)**:
  - Channels with huge breakout hits (`outlierRatio >= 8`, e.g., `median 10k` with `500k` hits): raise `tailWeight` toward `0.42-0.55` so breakout magnitude dominates rank ties.
  - Flat consistent channels (`outlierRatio <= 3`): lower `tailWeight` toward `0.25-0.32` so steady percentile differences stay expressive.
- **`keyQuotaRatio` / `targetAnnualKeyCount` / `durationVsViewWeight`**:
  - Marathon long-streamers: keep `durationVsViewWeight` near `0.30-0.35`. Short daily streamers where VOD views matter most: `0.20-0.25`.
  - Keep `keyQuotaRatio` in `0.22-0.32` (`22-32%` fallback key highlight rate). Optional `targetAnnualKeyCount` (`[36, 80]`, default `56`) controls the concave annual key-item visual budget across combined edits + replays.
- **Low-Stats / Low-Frequency / Creator Style Adaptation**:
  - First inspect `channelDataProfile` (`recommendationReadiness`, `observedYoutubeVideos`, `editCount`, `replayCount`, `avgBroadcastsPerActiveMonth`) and `distribution`.
  - Variety / short-burst streamers: focus `keyQuotaRatio` around `0.24-0.30`; highlight distinct game debuts and multi-edit collaborations.
  - Story-game / long-term server streamers: tune `vodTauHours` (`36-54h`) and prioritize opening episodes, turning points, and finale sessions via `broadcastCurations` (`isKey: true`, `roleLabel`, `whyWatch`).
  - Edit-centric vs replay-centric or low-cadence streamers: adjust `tauHours` / `targetAnnualKeyCount` (`[36, 80]`) proportionally to total uploads so small pools never artificially saturate.
  - **Missing Stats (`observedYoutubeVideos < 2` or zero view/like observations)**: NEVER invent synthetic popularity scores (`10`, `50`, etc.). Leave popularity scores unset (`null`) and guide users to content-based `isKey` selection (`broadcastCurations` / `editCurations`) or honest full-period exploration.
- **Platform Separation**: Never combine YouTube reaction metrics into the CHZZK broadcast core recommendation score (`recommendationScore` vs `youtubeReaction` remain strictly separate).
