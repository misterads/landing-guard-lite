# Landing Guard Lite

![License: MIT](https://img.shields.io/badge/license-MIT-green) ![Google Ads Script](https://img.shields.io/badge/Google%20Ads-Script-blue) ![Read-only](https://img.shields.io/badge/account%20changes-none-lightgrey)

A free Google Ads Script that checks the landing pages of your ads and emails you a report of the ones that are **really** broken.

- **Report only.** It never pauses, enables or labels anything in your account: it reads your ads, requests your landing pages and sends you an email. That is all.
- **Confirmed errors only.** A 404, 410 or 5xx is requested a second time before it is reported as broken.
- **No firewall noise.** 403, 429, 503 and similar answers are listed apart as "possible robot block", not as broken pages.
- **One file, no dependencies.** `landing-guard-lite.js`, for one Google Ads account. Plain ASCII on purpose: the Google Ads script editor can corrupt accented or other non-ASCII characters.

## What it does

Each run:

1. Collects the final URLs (and mobile final URLs) of every enabled ad in enabled campaigns and ad groups.
2. Optionally adds the landing pages that received clicks in the last 30 days in campaigns without classic ads (Performance Max, Shopping...). URLs that already belong to a checked ad are not reported twice.
3. Cleans ValueTrack templates so the URL can be requested: query parameters with braces (`utm_content={campaignid}`) are removed, the path is cut at `{ignore}`, and URLs with braces in the host or path (`{lpurl}/...`) are reported as "not checkable".
4. Requests each distinct page once, in batches, with a URL-by-URL fallback if a batch fails.
5. Classifies the answer:
   - **404, 410 and 5xx (except 503)**: it waits 3 seconds and asks again. Only if the second answer is also broken is the ad listed as **broken**.
   - **401, 403, 405, 406, 429, 451, 503**: typical firewall, rate-limit or maintenance answers. Listed apart as "possible robot block".
   - Other 4xx and network errors (DNS, timeout, SSL): listed for review.
6. Sends one HTML email, kept under about 150 KB (Google rejects emails over 200 KB on consumer accounts): rows that do not fit are counted and left out. If Google still rejects it, a short text email with the summary is sent instead.

## Installation (5 steps)

1. In your Google Ads account, go to **Tools > Bulk actions > Scripts** and click **+** (New script). Name it, for example, `Landing Guard Lite`.
2. Delete the sample code and paste the whole content of [`landing-guard-lite.js`](landing-guard-lite.js).
3. Edit the `CONFIG` block at the top: at least `ALERT_EMAILS`, for example `ALERT_EMAILS: ['ppc@example.com']`.
4. Click **Authorize** and accept with a Google user that has access to the account. Then click **Preview**, read the log at the bottom, click **Run** and read the email.
5. Set a schedule. Daily is enough for most accounts; run it more often only if a broken page costs you real money, and stay within Google's daily request quota (see Limitations).

## Configuration

| Key | Default | What it does |
|---|---|---|
| `ALERT_EMAILS` | `[]` | Recipients of the HTML report. |
| `SEND_EMAIL` | `'issues'` | `'always'`, `'issues'` (something broken, to review or unchecked) or `'never'`. |
| `PAUSE_CODES` | `[404, 410]` | Codes that count as broken. Same name as in the full edition; in Lite they are only reported. |
| `PAUSE_ON_5XX` | `true` | Any 5xx also counts as broken, except codes in `ROBOT_BLOCK_CODES`. Must be `true` or `false` without quotes. |
| `ROBOT_BLOCK_CODES` | `[401, 403, 405, 406, 429, 451, 503]` | Listed as "possible robot block", never as broken. |
| `CONFIRM_DELAY_MS` | `3000` | Wait before the confirmation request. |
| `CHECK_OTHER_DESTINATIONS` | `true` | Also check landing pages of PMax / Shopping / other campaigns. Must be `true` or `false`. |
| `MAX_URLS` | `1000` | Distinct URLs checked per run. |
| `MAX_FETCHES_PER_RUN` | `2000` | Requests per run, first pass plus confirmations. Part is always kept for confirmations. When it is reached, the rest is reported as unchecked. |
| `BATCH_SIZE` | `40` | URLs per `fetchAll` call. |
| `NETWORK_FAILURE_LIMIT` | `3` | Network errors in one batch before the rest of that batch is skipped. |
| `TIME_BUDGET_MINUTES` | `22` | Google stops scripts at 30 minutes. |
| `MAX_REPORT_ROWS` | `500` | Rows kept per table. The email is also capped at about 150 KB. |
| `USER_AGENT` | `'Mozilla/5.0 (compatible; LandingGuard/1.0)'` | Sent with every request. |

Invalid values (for example `PAUSE_ON_5XX: 'false'` as text, or a bad email address) stop the script with a clear error instead of running with a guess.

## Limitations

- Checks **ad** final URLs only (plus a report of PMax / Shopping landing pages). Keyword final URLs and sitelinks are not checked.
- Does not read page content, so it cannot detect "soft 404s" (a 200 page that says "not found").
- Checks at most `MAX_URLS` distinct URLs per run and always starts from the beginning: it does not resume across runs.
- One account per script. There is no manager account (MCC) edition of Lite.
- Google's daily UrlFetch quota is 20,000 requests for a consumer Google account and 100,000 for Google Workspace, shared by all scripts of the user who authorized them (https://developers.google.com/apps-script/guides/services/quotas, read on 2026-10-05). Keep *distinct URLs x runs per day* under it: 1,000 URLs hourly is 24,000 a day. When the quota runs out, the rest is reported as unchecked.
- Google Ads selectors return at most 50,000 results by default: in an account with more than 50,000 enabled ads, the rest are not checked; the email says so.
- The email is capped at about 150 KB: in a big incident it lists the first rows of each table and says how many were left out.
- Tested with Node.js test doubles of the Google Ads objects (`tests/landing-guard-lite.test.js`), not against a live account by the author of this package.

## Need it to pause and re-enable ads, or run across an MCC?

Lite tells you which ads point to a broken page. The full edition, **Landing Guard**, also acts on them:

| | Lite (free, this repo) | Landing Guard (full) |
|---|---|---|
| Finds ads with broken landing pages, confirmed by a second request | Yes | Yes |
| Keeps firewall answers (403, 429, 503) apart from real errors | Yes | Yes |
| ValueTrack cleaning, Performance Max / Shopping landing pages | Yes | Yes |
| HTML email report | Yes | Yes |
| **Pauses** the ads whose page is confirmed broken | No | Yes (dry-run mode first, safety cap per run) |
| **Turns them back on** on the first run after the page answers 200 again | No | Yes, only the ads it paused itself |
| **Manager account (MCC)** edition, one consolidated email | No | Yes, up to 50 accounts in parallel |
| Google Sheet log | No | Yes |
| License | MIT | Commercial |

Get Landing Guard: https://carlesmister.gumroad.com/l/landing-guard

The URL-checking code (cleaning, batching, confirmation, classification) is the same in both editions, and `CONFIG` uses the same key names, so your settings carry over if you upgrade. Settings that only exist in the full edition (`DRY_RUN`, `LABEL_NAME`, `REACTIVATE_ADS`, `MAX_PAUSES_PER_RUN`, `SHEET_URL`) are ignored by Lite: Lite contains no code that changes your account, whatever the configuration says.

## The set

Three free, read-only Google Ads Scripts, one for each silent failure:

| Script | Watches |
|---|---|
| [Landing Guard Lite](https://github.com/misterads/landing-guard-lite) | Ads that point to a really broken page |
| [Tracking Alarm Lite](https://github.com/misterads/tracking-alarm-lite) | Spend without conversions, conversion-rate collapse |
| [Account Watchdog Lite](https://github.com/misterads/account-watchdog-lite) | Spend spikes and drops, account not serving |

Run several accounts or want one subscription for all three, MCC editions and white-label reports? See [Ads Scripts Pro](https://carlesmister.gumroad.com/l/ads-scripts-pro) (EUR 29/month).

## Tests

Requires Node.js, no dependencies to install (last run with Node.js 22.18.0):

```
node tests/landing-guard-lite.test.js
```

The tests load the script in a sandbox with test doubles for `AdsApp`, `UrlFetchApp`, `MailApp` and `Utilities`; nothing talks to Google or to the network. Every ad and the `AdsApp` object are wrapped in a recorder, and the tests fail if the script ever touches `pause()`, `enable()`, `applyLabel()`, `removeLabel()` or `createLabel()`, or any member that is not read-only.

One test compares the URL-checking functions with the full edition and is skipped in this repository, because the full edition is not included.

## Feedback

Found a false positive, or a failure this does not catch? Open an issue with the (anonymised) log. Pull requests are welcome.

## License

MIT, Copyright (c) 2026 CAES Marketing SL. See [`LICENSE`](LICENSE).
