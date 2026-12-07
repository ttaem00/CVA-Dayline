# Privacy & Data Retention Policy (CVA-Dayline)

- **Public Metadata Only:** CVA-Dayline ingests only publicly available broadcast metadata, public RSS feeds, or user-supplied YouTube Data API v3 results for the configured channel.
- **30-Day API Metric TTL:** Statistics fetched in `youtube_api` mode (`dayline_video_observations`) automatically expire after 30 days on local sync, matching API Terms limits.
- **Withdrawn Tombstone Purge:** Videos removed/made private (`withdrawn`) or unapproved (`draft`) summaries/scenes are excluded cleanly before public API or static `export-static` JSON output.
- **Zero Analytics / Zero Phone-Home:** Standalone CVA-Dayline viewers never transmit viewer telemetry or API traffic to third-party CVA servers. Only attribution links (`#cva-dayline-attribution`) point to `https://ttaem.com`, `CVA-Dayline`, and `CVA-Loki`.
