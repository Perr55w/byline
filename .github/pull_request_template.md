## What and why
<!-- One or two sentences. For a weekly tune-up: "Tune-up YYYY-Www" and the headline finding. -->

## ⚠ Sensitive paths
<!-- Delete this section if none apply. Otherwise say which and why (security fixes only for the last three). -->
- [ ] Sign-in, Origin check, rate limit, settings allow-list or SSRF guard (`src/app.js`, `src/origin.js`, `src/net.js`)
- [ ] Updater or start-up guard (`src/updater.js`, `src/update-boot.js`)
- [ ] Approve / publish / send paths (drafts approve, publish, mark-published; outreach sends; delivery)
- [ ] `.env`, `data/` or `backups/` (should never be touched)

## Findings
<!-- What was checked and what was found, including what was left alone and why. -->

## Changes
<!-- One line per change: file, what, why. -->

## Numbers (before → after)
| Check | Before | After |
|---|---|---|
| `npm test` (pass / total) | | |
| e2e gates (`node test/e2e/run.mjs --port 4471`) | | |
| `npm audit --omit=dev` | | |
| Health report highlights | | |

## Checklist
- [ ] `npm test` passes
- [ ] e2e gates run once, serialized; table above
- [ ] No new runtime dependencies, paid services or network destinations
- [ ] Product rules kept: approval gates, no invented experiences, private notes private, fetched content untrusted
- [ ] Not merged by the author
