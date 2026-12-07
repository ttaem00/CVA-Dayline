# Security Policy (CVA-Dayline)

## Threat Model & Local Guarantees
- **Loopback Binding (`127.0.0.1`):** The local development/daemon server binds strictly to loopback (`127.0.0.1`) and rejects non-loopback `Host` headers (`403 FORBIDDEN_HOST`) to mitigate DNS rebinding attacks.
- **Web-Root Isolation:** `state/dayline.sqlite` and `.env.local` (optional YouTube Data API v3 key) live outside `web/` and are blocked from static HTTP serving (`..`, dotfiles, `.sqlite*`, `.env*`, `/state/` -> `403 FORBIDDEN_PATH`).
- **Strict CSP:** Local responses emit Content Security Policy headers, and exported GitHub Pages HTML embeds a strict `<meta http-equiv="Content-Security-Policy">` alongside Cloudflare Pages `_headers`.

## Never Commit Secrets
Do not commit `.env.local`, `state/*.sqlite*`, API keys, browser cookies, or private channel tokens into public Git repositories or static publish directories.
