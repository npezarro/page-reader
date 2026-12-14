# page-reader

Browser-rendered page content extraction CLI and HTTP proxy.

## Architecture

- `src/index.js` — CLI entry point (`page-reader <url> [options]`)
- `src/server.js` — HTTP proxy server (port 3092, `/fetch?url=<url>`)
- `src/reader.js` — Playwright headless browser: loads URL, waits for network idle
- `src/extractor.js` — Content extraction from rendered DOM (title, text, links, metadata)
- `src/host-guard.js` — SSRF guard: `isInternalHost(host)` (names + literals) and `isPrivateAddress(ip)` (parsed IPv4/IPv6, incl. mapped/compatible/NAT64 forms)
- `src/egress-proxy.js` — the server's address boundary: local HTTP/CONNECT proxy every browser connection goes through; resolves names itself and refuses private addresses at connect time
- `src/signals.js` — Post-extraction signal analysis: detects closed jobs, login walls, captchas

## Security note: the server is guarded, the CLI is not

The server (`src/server.js`, which takes URLs from untrusted callers) launches Chromium with `src/egress-proxy.js` as its proxy (`readPage(..., { egressProxy })`). Every connection the page makes, including redirect hops, subresources, fetch/XHR and loopback (Playwright puts `<-loopback>` in Chromium's bypass list), is resolved and checked by the proxy, so DNS names that resolve privately and IPv6-mapped spellings are refused too. Blocks log `[page-reader EGRESS_BLOCKED] host=.. addr=..`. Before 2026-12-02 the server checked only the first hostname's spelling, so `[::ffff:7f00:1]`, a redirect or a page script could reach services on the host.

The CLI (`src/index.js`) passes no proxy by default: it opens whatever URL it is given, follows redirects and runs page scripts. **A caller with an untrusted URL passes `--egress-guard`** (2026-12-14): the CLI refuses an internal name/literal up front, then runs Chromium behind its own `startEgressProxy()` exactly as the server does, and exits once stdout is flushed (the proxy listener would otherwise keep the process alive). A blocked page comes back as normal JSON with `httpStatus: 403` and text `blocked: internal address`. An older checkout without the flag exits 1 on the unknown option before loading anything, so callers fail safe. employ's link checker (Tier 3) passes it. Tests: `test/cli-egress.test.js`.

## Dev Commands

```bash
npm test          # node --test test/*.test.js (180 tests: extractor, host-guard, egress, reader, signals; egress launches Chromium and binds 127.0.0.2)
npm run lint      # ESLint v9 flat config
npm start <url>   # Run CLI
```

No build step. ES modules throughout.

## CLI Options

```
node src/index.js <url>
  --text-only    Print visible text only (no JSON)
  --screenshot   Include base64 screenshot in JSON output
  --stealth                Bypass bot detection (randomized fingerprint, domcontentloaded)
  --storage-state <path>  Path to a Playwright storageState JSON (cookies + localStorage) for reading login-walled pages without a live browser. Missing/unreadable file is silently ignored (falls back to anonymous).
  --wait <ms>             Extra settle time after networkidle (default: 2000)
  --timeout <ms>          Navigation timeout (default: 30000)
  --compact               Compact JSON output
  --real-chrome            Use real headed Google Chrome with a persistent profile (auto-wraps in xvfb-run when there's no X display). Bypasses enterprise bot walls (DataDome/PerimeterX) that hard-block headless Chromium; `--stealth` is not sufficient for these. CLI only — not wired into the HTTP proxy.
  --profile-dir <path>     Profile directory for --real-chrome (default: ~/.cache/page-reader/chrome-profile)
  --egress-guard           Route every browser connection through the address-checking egress proxy (refuses private, loopback, link-local and metadata addresses on redirects, subresources and scripts). Use whenever the URL is untrusted. See "Security note" above.
```

## HTTP Proxy Server (`src/server.js`)

Runs on port 3092. Accepts `GET /fetch?url=<url>` and proxies the request through the headless browser. `GET /health` returns `{"status":"ok","active":<n>}`. Concurrency cap: 2 simultaneous fetches.

**Block detection:** Every response body is scanned for bot-block signatures (Amazon CAPTCHA, Cloudflare, Distil, Imperva, generic robot-check). On detection, logs `[page-reader BLOCK_DETECTED]` to stderr. If `DISCORD_BLOCK_WEBHOOK` is set (via gitignored `.env`), posts a Discord alert rate-limited to one per domain per hour.

## SSRF Guard (`src/host-guard.js`)

`server.js` refuses internal-looking URLs with `isInternalHost()` up front (fast 403); the real boundary is the egress proxy above, which applies `isPrivateAddress()` to every resolved address.

**Correct RFC1918 ranges** (prior implementation bug: `host.startsWith('172.')` blocked 172.0.0.0/8):
- Only `172.16.0.0/12` (172.16.x.x – 172.31.x.x) is private
- `172.217.x.x` (Google) and other 172.x ranges are public — do NOT block them

**Cloud metadata range** — always block `169.254.0.0/16` (link-local):
- `169.254.169.254` is the AWS/GCP instance-metadata endpoint
- Without this, a cloud-hosted proxy is vulnerable to metadata SSRF

**DNS:** `isInternalHost()` only inspects the string. Resolution is checked in `egress-proxy.js`, at connect time, by the same process that connects, so a rebinding name gets no second lookup to slip through.

**Any 403 page takes ~31s to return** (the Cloudflare-challenge wait in `reader.js` plus settle time), including a redirect the proxy blocked; that predates the proxy.

## Consumers

- Discord bot — pre-fetches URLs in messages, 3 URLs max, 6000 char each
- Job scraper — URL liveness detection (escalation path after curl + HTML marker checks)
- NLL hunter — fetches JS-rendered Amex pages
- employ link-check — `src/lib/link-check.ts` Tier 3 spawns the CLI to verify job-listing liveness on Cloudflare/SPA pages; uses `--storage-state` (via `PAGE_READER_STORAGE_STATE` env var) for login-walled pages. VM clone (`~/page-reader/`) must be kept current.
- Interactive sessions — `node ~/repos/page-reader/src/index.js --text-only <url>` (on VM: `~/page-reader/`)

## Testing

`npm test` runs all 5 test files via Node.js built-in test runner. Tests are in `test/`:
- `extractor.test.js` — content extraction
- `host-guard.test.js` — SSRF guard (73 tests covering RFC1918, 172.x, 169.254, IPv6 incl. `new URL()`-normalized mapped forms, suffixes)
- `egress.test.js` — proxy refusals (literal, mapped, DNS-resolved, plain http) plus a real-browser fixture: a page on 127.0.0.1 hits 127.0.0.2 by redirect, img, iframe and fetch; a control test proves it leaks without the proxy
- `reader.test.js` — Playwright integration
- `signals.test.js` — job status signals

## Cross-Cutting Rules

### Testing & CI
- **Pin Node.js to 22 in CI** (current LTS). Don't use `node-version: 'lts/*'` — Node 20 EOL 2026-04-30.
- **Test glob quoting on GitHub Actions:** Single-quoted globs don't expand. Use `test/*.test.js` flat glob.
- **`package-lock.json` must be committed for CI.** Required for `npm ci` + `cache: npm`.

### Deployment (page-reader-proxy)

The HTTP proxy server runs on the VM under PM2 as `page-reader-proxy` (port 3092, `ecosystem.config.cjs`). The VM clone lives at `~/page-reader/`; deploying means updating that clone and restarting the process. Building/passing CI is not deploying — "it built clean" is not "it works."

**Pre-deploy checklist:**
1. All changes committed and pushed.
2. Tests pass (`npm test`) and lint is clean (`npm run lint`).
3. Dependencies are locked (`package-lock.json` committed). **If `package.json` or `package-lock.json` changed, run `npm install` on the VM target before restarting** — missing this causes crash loops from missing modules.
4. No secrets exposed. The local `.env` holding `DISCORD_BLOCK_WEBHOOK` is gitignored; never commit it.

**Deploy:** Route PM2-service deploys through the `deploy` skill rather than ad-hoc `ssh + pm2 restart`. The deploy is: `git pull` on the VM clone, `npm install` if dependencies changed, then `pm2 restart page-reader-proxy`.

**Post-deploy verification (run within 30 seconds):**
1. `pm2 show page-reader-proxy` — confirm status is `online`, uptime climbing, restart count not spiking.
2. `curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:3092/health` — confirm HTTP 200 (`{"status":"ok",...}`).
3. `pm2 logs page-reader-proxy --lines 20` — scan for errors, uncaught exceptions, or crash loops in the first 30 seconds.
4. **Deploy after every change** to the deployed proxy; don't accumulate commits without deploying. If you intentionally batch, note the pending deploy in `context.md`.
5. If any check fails, **do not move on** — diagnose and fix before declaring the deploy complete.

### Discord Block Alerts

`alertBlock()` in `src/server.js` posts to a Discord webhook (`DISCORD_BLOCK_WEBHOOK`) when a fetched page matches a bot-block signature. From `agentGuidance/guidance/discord-integration.md`:

- **Keep alerting opt-in and fail-open.** Posting is skipped entirely when the env var is unset, and the POST is wrapped in `try/catch` so a webhook failure only logs. Never couple a `/fetch` response to Discord being reachable, and don't add unconditional posting to other code paths — external posting stays behind an explicit opt-in.
- **Discord messages are capped at 2000 characters** (embed descriptions at 4096). The alert body interpolates the target URL, so a pathological URL pushes the payload over the cap; Discord rejects the whole message with a 400 and the `catch` swallows it, so the alert is silently lost. Truncate interpolated values (URL, reason) before building the payload.
- **Keep the per-domain cooldown.** One alert per domain per hour. A block that repeats on every request would otherwise flood the channel and get rate-limited by Discord, burying the first (useful) alert.
- **Send a `User-Agent: DiscordBot (<url>, <version>)` header on the POST.** Discord's webhook endpoint sits behind Cloudflare, which rejects requests carrying a default HTTP-client User-Agent (Node's built-in `fetch`, `python-urllib`, bare `curl`) at the edge with `HTTP 403` and the body `{"code": 1010}`. `alertBlock()` currently sets only `Content-Type`, so an alert can be dropped before it ever reaches Discord. The diagnostic tell is code `1010` with no `message` field — Discord's own permission failures come back as 403 with code `50001`/`50013` and a human-readable message. Because the rejection is at the edge, the webhook URL is not the problem and retrying an unchanged request never succeeds.
- **Check the response status — a non-2xx `fetch` does not throw.** The `try/catch` around the POST only fires on network/DNS errors, so a 403 (Cloudflare bot block) or a 400 (over the 2000-char cap) resolves normally and the alert is lost with *no log line at all*. Read `res.ok`/`res.status` and log the status plus a truncated body when the post fails. Delivery still fails open — a broken webhook must never break `/fetch` — but it must never fail silently, or a monitoring channel that has stopped receiving alerts is indistinguishable from one with nothing to report.

### Block and Signal Classification

From `agentGuidance/guidance/browser-page-reader.md`. Applies to `BLOCK_PATTERNS` / `detectBlock()` in `src/server.js`, `hasCaptcha` in `src/extractor.js`, and `signals.requires` in `src/signals.js`. A false "blocked" makes consumers escalate to more expensive fetch paths or mark a live page dead.

- **Bot-management infrastructure appears on pages that are served normally, so it cannot by itself mean blocked.** Vendors inject their client script and cookies on successful responses too: the Cloudflare `/cdn-cgi/challenge-platform/` script, Turnstile/reCAPTCHA/hCaptcha widget tags (for example a captcha on a login form), and protection cookies such as `_abck` or `datadome`. Count these only with corroboration: a blocking status code, or a document with no readable content.
- **Conclusive challenge markers** (only present on challenge pages): `__cf_chl_`, `cf_chl_opt` / `window._cf_chl_opt`, `_Incapsula_Resource`, `geo.captcha-delivery.com`, and the `cf-mitigated` response header. Treat these as blocked at any status, since a managed challenge can answer 200.
- **Measure visible text, not raw byte length.** A challenge page is a large JS payload around one sentence. Strip script/style/noscript and tags and collapse whitespace before any length check.
- **Do not loop diagnostics against a live target.** Repeated headless loads through one path can flip a page from served to challenged via behavioural scoring. Keep intervals long and reuse a per-host result instead of re-probing.

### Test Practice

From `agentGuidance/guidance/testing.md`:

- **Bug fixes get a regression test, and prove it discriminates.** Write a test that fails without the fix and passes with it. Before trusting it, stash only the source change (keep the test), run it, and confirm it fails at the branch you meant to exercise. A test whose input matches an earlier check (for example a hostname suffix rule) passes on buggy code because the faulty branch never runs.
- **`isInternalHost()` is a regex/prefix security boundary, so test its anchors.** Plain valid/invalid inputs pass even when a `^` or `$` is dropped. Include valid-shaped addresses embedded in a longer string (for example `10.0.0.1.example.com`, an IPv6 literal that merely contains `fe80:` mid-string, or a `::ffff:` mapping with a trailing suffix) with explicit expected results, so removing any anchor fails a test.
- **Mock at boundaries, not the unit under test.** Feed `extractor.js` / `signals.js` saved HTML fixtures rather than live sites, and keep live-browser coverage in `reader.test.js` minimal, since repeated headless loads can flip a target into serving a challenge page.
