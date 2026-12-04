/**
 * Landing Guard Lite 1.0.1 - free, report-only edition (one account)
 * Google Ads Script that checks the landing pages of your ads and emails you
 * a report of the ones that are really broken (404, 410, 5xx confirmed by a
 * second request). Firewall / bot-protection answers (403, 429, 503...) are
 * listed apart for review, so they do not flood the report as "broken".
 *
 * Lite NEVER changes your account: it only reads ads and requests your
 * landing pages. Nothing is paused, enabled or labelled. The full edition of
 * Landing Guard (link at the end of every report) also pauses the broken ads,
 * turns them back on when the page is fixed, and has a manager account (MCC)
 * edition.
 *
 * Install: Google Ads > Tools > Bulk actions > Scripts > + New script.
 * Paste this whole file, edit CONFIG below, Authorize, Preview, then Run.
 *
 * This file is plain ASCII on purpose: the Google Ads script editor can
 * corrupt accented or other non-ASCII characters.
 *
 * License: MIT (see LICENSE).
 */

var CONFIG = {
  // Who receives the report. One or more addresses, e.g. ['ppc@example.com'].
  ALERT_EMAILS: [],

  // When to email: 'always', 'issues' (anything broken, to review or
  // unchecked) or 'never'.
  SEND_EMAIL: 'issues',

  // HTTP codes that mean "really broken" (after confirmation). Same key names
  // as the full edition, so your settings carry over if you upgrade. In Lite
  // they are only reported.
  PAUSE_CODES: [404, 410],
  // Also count any 5xx (500, 502, 504...) as broken, except those in
  // ROBOT_BLOCK_CODES.
  PAUSE_ON_5XX: true,
  // Codes typical of firewalls, rate limits, bot challenges and maintenance
  // pages. Listed for review, never counted as broken.
  ROBOT_BLOCK_CODES: [401, 403, 405, 406, 429, 451, 503],
  // Wait before the confirmation request (milliseconds).
  CONFIRM_DELAY_MS: 3000,

  // Also check landing pages of campaigns without classic ads (Performance
  // Max, Shopping...).
  CHECK_OTHER_DESTINATIONS: true,

  // Advanced.
  MAX_URLS: 1000,               // distinct URLs checked per run
  // Requests per run (first pass + confirmations). Google allows 20,000
  // UrlFetch requests a day for a consumer Google account and 100,000 for
  // Google Workspace, shared by every script of the user who authorized this
  // one. Keep MAX_FETCHES_PER_RUN x runs per day under that.
  MAX_FETCHES_PER_RUN: 2000,
  BATCH_SIZE: 40,               // URLs per UrlFetchApp.fetchAll call
  NETWORK_FAILURE_LIMIT: 3,     // network errors in one batch before skipping the rest of it
  TIME_BUDGET_MINUTES: 22,      // Google stops scripts at 30 minutes
  MAX_REPORT_ROWS: 500,         // rows kept per table (the email is also capped at about 150 KB)
  USER_AGENT: 'Mozilla/5.0 (compatible; LandingGuard/1.0)'
};

// Where the full edition is sold. Replaced before publishing this file.
var LGL_STORE_URL = 'https://carlesmister.gumroad.com/l/landing-guard';

function main() {
  var cfg = lgConfig(CONFIG);
  var deadline = Date.now() + cfg.TIME_BUDGET_MINUTES * 60000;
  var out;
  try {
    out = lgRunAccount(cfg, deadline);
  } catch (e) {
    var acc = AdsApp.currentAccount();
    out = lgErrorResult(acc.getCustomerId(), acc.getName(), (e && e.message) || e);
    lgReport(out, cfg);
    throw e;
  }
  lgReport(lgTrim(out, cfg.MAX_REPORT_ROWS), cfg);
}

// ===========================================================================
// LANDING GUARD LITE - do not edit below this line unless you know what you
// are doing.
// ===========================================================================
var LG_VERSION = '1.0.1';
// Google: 200 KB per email body for consumer accounts, 400 KB for Workspace.
var LG_EMAIL_MAX_BYTES = 150000;
// Google Ads selectors return at most 50,000 results by default.
var LG_ITERATOR_LIMIT = 50000;

// Validates CONFIG and returns a normalised copy. Throws on bad values.
// Keys that only exist in the full edition (DRY_RUN, LABEL_NAME,
// REACTIVATE_ADS, MAX_PAUSES_PER_RUN, SHEET_URL...) are ignored: Lite has no
// code that changes the account, whatever the configuration says.
function lgConfig(raw) {
  var c = {};
  for (var k in raw) if (Object.prototype.hasOwnProperty.call(raw, k)) c[k] = raw[k];
  if (typeof c.ALERT_EMAILS === 'string') c.ALERT_EMAILS = c.ALERT_EMAILS ? c.ALERT_EMAILS.split(',') : [];
  c.ALERT_EMAILS = (c.ALERT_EMAILS || []).map(function (e) { return String(e).trim(); }).filter(function (e) { return e; });
  c.ALERT_EMAILS.forEach(function (e) { if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new Error('CONFIG.ALERT_EMAILS: invalid address "' + e + '".'); });
  ['PAUSE_CODES', 'ROBOT_BLOCK_CODES'].forEach(function (key) {
    if (!Array.isArray(c[key])) throw new Error('CONFIG.' + key + ' must be a list of numbers.');
    c[key] = c[key].map(function (n) { var v = Number(n); if (!(v >= 100 && v < 600)) throw new Error('CONFIG.' + key + ': invalid HTTP code ' + n + '.'); return v; });
  });
  ['PAUSE_ON_5XX', 'CHECK_OTHER_DESTINATIONS'].forEach(function (key) {
    if (c[key] === undefined) c[key] = true;
    if (typeof c[key] !== 'boolean') throw new Error('CONFIG.' + key + ' must be true or false (without quotes).');
  });
  if (['always', 'issues', 'never'].indexOf(c.SEND_EMAIL) < 0) throw new Error('CONFIG.SEND_EMAIL must be "always", "issues" or "never".');
  c.USER_AGENT = String(c.USER_AGENT || 'Mozilla/5.0 (compatible; LandingGuard/1.0)');
  function num(key, min, max) {
    var v = Number(c[key]);
    if (!(v >= min && v <= max)) throw new Error('CONFIG.' + key + ' must be between ' + min + ' and ' + max + '.');
    c[key] = v;
  }
  num('CONFIRM_DELAY_MS', 0, 30000);
  num('BATCH_SIZE', 1, 100);
  num('MAX_URLS', 1, 20000);
  num('MAX_FETCHES_PER_RUN', 1, 1000000);
  num('NETWORK_FAILURE_LIMIT', 1, 100);
  num('TIME_BUDGET_MINUTES', 1, 28);
  num('MAX_REPORT_ROWS', 10, 5000);
  // Requests left in this run. stop is set when the cap or Google's quota is hit.
  c.fetchState = { left: c.MAX_FETCHES_PER_RUN, stop: null };
  return c;
}

// ---------------------------------------------------------------------------
// URL checking engine: these functions are the same code as in the full
// edition of Landing Guard.
// ---------------------------------------------------------------------------

// Returns {url: cleaned, reason: null} or {url: null, reason}. Removes query
// parameters that contain ValueTrack braces ({campaignid}, {keyword}...) and
// empty ones, keeps the rest. A {ignore} in the path marks where tracking
// starts, so the path is cut there. {lpurl} or any other brace left in the host
// or path cannot be requested and is reported as "not checkable".
function lgCleanUrl(url) {
  var u = String(url == null ? '' : url).trim();
  if (!/^https?:\/\//i.test(u)) return { url: null, reason: 'not a valid http(s) URL' };
  var hash = '', ih = u.indexOf('#');
  if (ih >= 0) { hash = u.slice(ih); u = u.slice(0, ih); }
  var iq = u.indexOf('?');
  var base = iq >= 0 ? u.slice(0, iq) : u, query = iq >= 0 ? u.slice(iq + 1) : '';
  var ii = base.indexOf('{ignore}');
  if (ii >= 0) base = base.slice(0, ii);
  if (/[{}]/.test(base)) return { url: null, reason: 'ValueTrack template in host or path' };
  if (!/^https?:\/\/[^\/?#]+/i.test(base)) return { url: null, reason: 'not a valid http(s) URL' };
  var parts = query.split('&').filter(function (p) { return p !== '' && !/[{}]/.test(p); });
  if (/[{}]/.test(hash)) hash = '';
  return { url: base + (parts.length ? '?' + parts.join('&') : '') + hash, reason: null };
}

// "Really broken": listed in PAUSE_CODES, or any 5xx when PAUSE_ON_5XX is on.
// A code listed in ROBOT_BLOCK_CODES never counts as broken (503 is both the
// Cloudflare bot challenge and the WordPress maintenance page).
function lgIsBroken(code, cfg) {
  if (typeof code !== 'number') return false;
  if (cfg.ROBOT_BLOCK_CODES.indexOf(code) >= 0) return false;
  if (cfg.PAUSE_CODES.indexOf(code) >= 0) return true;
  return cfg.PAUSE_ON_5XX && code >= 500 && code < 600;
}
function lgIsRobotBlock(code, cfg) { return cfg.ROBOT_BLOCK_CODES.indexOf(code) >= 0; }
function lgHeaders(cfg) { return { 'User-Agent': cfg.USER_AGENT, 'Accept': 'text/html,*/*' }; }

// Google's UrlFetch quota errors ("Service invoked too many times for one day:
// urlfetch", "Bandwidth quota exceeded"...). Retrying only makes it worse.
function lgIsQuotaError(msg) { return /too many times|quota/i.test(String(msg)); }

// One request. Never throws: {code: n, reason: null} or {code: null, reason}.
// Counts against cfg.fetchState; once the cap or Google's quota is hit it
// returns {code: null} without requesting anything.
function lgFetchOne(url, cfg) {
  var fs = cfg.fetchState;
  if (!fs.stop && fs.left <= 0) fs.stop = 'MAX_FETCHES_PER_RUN reached';
  if (fs.stop) return { code: null, reason: fs.stop };
  fs.left--;
  try {
    var r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true, headers: lgHeaders(cfg) });
    return { code: r.getResponseCode(), reason: null };
  } catch (e) {
    var msg = String((e && e.message) || e).slice(0, 160);
    if (lgIsQuotaError(msg)) fs.stop = 'Google UrlFetch quota reached (' + msg + ')';
    return { code: null, reason: msg };
  }
}

// Requests every URL once, in batches with fetchAll. If a batch throws (one bad
// URL makes fetchAll reject the whole batch), it is retried URL by URL so only
// the failing URL is lost. After NETWORK_FAILURE_LIMIT network errors in the
// same batch the rest of that batch is skipped: 40 timeouts in a row would eat
// the whole run. "Invalid argument" errors do not count as network errors.
// The time budget, MAX_FETCHES_PER_RUN and Google's quota stop the loop: the
// rest is counted as unchecked, never as broken.
function lgFetchCodes(urls, cfg, deadline, out) {
  var codes = {}, fs = cfg.fetchState, i = 0;
  function stopAt(k, why) {
    out.limited = true;
    out.unchecked += urls.length - k;
    out.notes.push(why + ': ' + (urls.length - k) + ' URL(s) left unchecked.');
  }
  while (i < urls.length) {
    if (Date.now() > deadline) { stopAt(i, 'Time budget reached'); break; }
    if (!fs.stop && fs.left <= 0) fs.stop = 'MAX_FETCHES_PER_RUN reached';
    if (fs.stop) { stopAt(i, fs.stop); break; }
    var batch = urls.slice(i, i + Math.min(cfg.BATCH_SIZE, fs.left));
    fs.left -= batch.length;
    var requests = batch.map(function (u) {
      return { url: u, muteHttpExceptions: true, followRedirects: true, headers: lgHeaders(cfg) };
    });
    var res = null, err = null;
    try {
      res = UrlFetchApp.fetchAll(requests);
    } catch (e) {
      err = String((e && e.message) || e);
    }
    if (res) {
      for (var k = 0; k < res.length; k++) codes[batch[k]] = res[k].getResponseCode();
      i += batch.length;
      continue;
    }
    if (lgIsQuotaError(err)) { fs.stop = 'Google UrlFetch quota reached (' + err.slice(0, 120) + ')'; stopAt(i, fs.stop); break; }
    out.notes.push('A batch request failed (' + err.slice(0, 120) + '); retried URL by URL.');
    var abort = null, netFails = 0;
    for (var j = 0; j < batch.length; j++) {
      if (!abort && Date.now() > deadline) { abort = 'time budget reached'; out.limited = true; }
      var one = abort ? { code: null, reason: abort } : lgFetchOne(batch[j], cfg);
      if (one.code !== null) { codes[batch[j]] = one.code; continue; }
      if (fs.stop) { stopAt(i + j, fs.stop); return codes; }
      out.unchecked++;
      out.networkErrors.push({ url: batch[j], reason: one.reason });
      if (!abort && !/invalid argument/i.test(one.reason) && ++netFails >= cfg.NETWORK_FAILURE_LIMIT) {
        abort = 'skipped after ' + netFails + ' network failures in this batch';
      }
    }
    i += batch.length;
  }
  return codes;
}

function lgAdInfo(ad) {
  var info = { adId: '', campaign: '', adGroup: '' };
  try { info.adId = String(ad.getId()); } catch (e) {}
  try { info.adGroup = ad.getAdGroup().getName(); } catch (e) {}
  try { info.campaign = ad.getCampaign().getName(); } catch (e) {}
  return info;
}
function lgAdUrls(ad) {
  var list = [];
  try {
    var u = ad.urls();
    var f = u.getFinalUrl();
    if (f) list.push(f);
    var m = typeof u.getMobileFinalUrl === 'function' ? u.getMobileFinalUrl() : null;
    if (m && m !== f) list.push(m);
  } catch (e) {}
  return list;
}

// ---------------------------------------------------------------------------
// Lite: check and report. Read-only on the account.
// ---------------------------------------------------------------------------

// Checks the account AdsApp points to. Returns a plain object with what was
// found; it never sends email and never changes anything in the account.
function lgRunAccount(cfg, deadline) {
  var acc = AdsApp.currentAccount();
  var out = {
    accountId: acc.getCustomerId(), accountName: acc.getName(),
    totalUrls: 0, checkedUrls: 0, unchecked: 0, adsChecked: 0,
    broken: [], robotBlocks: [], inconclusive: [], transient: [],
    otherBroken: [], notCheckable: [], networkErrors: [], notes: [], error: null
  };

  // 1. Collect what to check.
  var active = [], others = [], read = 0;
  var it = AdsApp.ads()
    .withCondition('Status = ENABLED')
    .withCondition('AdGroupStatus = ENABLED')
    .withCondition('CampaignStatus = ENABLED')
    .get();
  while (it.hasNext()) {
    var ad = it.next(), urls = lgAdUrls(ad);
    read++;
    if (urls.length) active.push({ ad: ad, urls: urls });
  }
  out.adsChecked = active.length;
  if (read >= LG_ITERATOR_LIMIT) out.notes.push('Google Ads returned ' + read + ' enabled ads, the most a script selector returns by default: any ads beyond that were not checked.');
  if (cfg.CHECK_OTHER_DESTINATIONS) {
    try {
      var rows = AdsApp.search('SELECT campaign.name, campaign.status, campaign.advertising_channel_type, landing_page_view.unexpanded_final_url ' +
        'FROM landing_page_view WHERE campaign.status = \'ENABLED\' AND metrics.clicks > 0 AND segments.date DURING LAST_30_DAYS');
      while (rows.hasNext()) {
        var r = rows.next(), lu = (r.landingPageView || {}).unexpandedFinalUrl;
        if (lu) others.push({ campaign: (r.campaign || {}).name || '', channel: (r.campaign || {}).advertisingChannelType || '', url: lu });
      }
    } catch (e) {
      out.notes.push('Could not read landing_page_view (' + String((e && e.message) || e).slice(0, 120) + '); only ad URLs were checked.');
    }
  }

  // 2. Clean and deduplicate. Ad URLs go first so a big feed never pushes them out.
  var cleanOf = {}, seen = {}, ordered = [];
  function add(raw) {
    if (!Object.prototype.hasOwnProperty.call(cleanOf, raw)) {
      var cl = lgCleanUrl(raw);
      cleanOf[raw] = cl.url;
      if (!cl.url) out.notCheckable.push({ url: String(raw), reason: cl.reason });
    }
    var u = cleanOf[raw];
    if (u && !seen[u]) { seen[u] = true; ordered.push(u); }
  }
  active.forEach(function (e) { e.urls.forEach(add); });
  others.forEach(function (o) { add(o.url); });
  out.totalUrls = ordered.length;
  if (ordered.length > cfg.MAX_URLS) {
    out.unchecked += ordered.length - cfg.MAX_URLS;
    out.notes.push(ordered.length + ' distinct URLs found; MAX_URLS is ' + cfg.MAX_URLS + ', so ' + (ordered.length - cfg.MAX_URLS) + ' were not checked this run.');
    ordered = ordered.slice(0, cfg.MAX_URLS);
  }
  // Keep part of the request allowance for the confirmation requests.
  var room = Math.max(0, cfg.fetchState.left - Math.min(200, Math.ceil(cfg.fetchState.left / 5)));
  if (!cfg.fetchState.stop && ordered.length > room) {
    out.limited = true;
    out.unchecked += ordered.length - room;
    out.notes.push('MAX_FETCHES_PER_RUN leaves room for ' + room + ' first requests (the rest is kept for confirmations): ' + (ordered.length - room) + ' URL(s) not checked this run.');
    ordered = ordered.slice(0, room);
  }

  // 3. First pass.
  var codes = lgFetchCodes(ordered, cfg, deadline, out);
  out.checkedUrls = Object.keys(codes).length;
  var where = {};
  active.forEach(function (e) { e.urls.forEach(function (raw) { var u = cleanOf[raw]; if (u && !where[u]) where[u] = lgAdInfo(e.ad).campaign; }); });
  others.forEach(function (o) { var u = cleanOf[o.url]; if (u && !where[u]) where[u] = o.campaign; });
  Object.keys(codes).forEach(function (u) {
    var code = codes[u];
    if (lgIsRobotBlock(code, cfg)) out.robotBlocks.push({ url: u, code: code, campaign: where[u] || '' });
    else if (code >= 400 && !lgIsBroken(code, cfg)) out.inconclusive.push({ url: u, code: code, campaign: where[u] || '' });
  });

  // 4. Confirm with a second request CONFIRM_DELAY_MS later, once per URL.
  //    Confirmed ads are only listed in the report.
  var second = {};
  function noConfirmReason() {
    if (Date.now() > deadline) return 'time budget reached';
    var fs = cfg.fetchState;
    if (fs.stop || fs.left <= 0) return fs.stop || 'MAX_FETCHES_PER_RUN reached';
    return null;
  }
  function confirm(u) {
    if (!Object.prototype.hasOwnProperty.call(second, u)) {
      if (noConfirmReason()) { out.limited = true; return undefined; }
      Utilities.sleep(cfg.CONFIRM_DELAY_MS);
      var r2 = lgFetchOne(u, cfg);
      if (r2.code === null && cfg.fetchState.stop) { out.limited = true; return undefined; }
      second[u] = r2.code;
    }
    return second[u];
  }
  active.forEach(function (e) {
    var hit = null;
    for (var i = 0; i < e.urls.length && !hit; i++) {
      var u = cleanOf[e.urls[i]], c1 = u ? codes[u] : undefined;
      if (!lgIsBroken(c1, cfg)) continue;
      var c2 = confirm(u), info = lgAdInfo(e.ad);
      if (c2 === undefined) { out.transient.push(lgRow(info, u, c1, '', 'not confirmed: ' + (noConfirmReason() || 'request limit reached'))); continue; }
      if (!lgIsBroken(c2, cfg)) { out.transient.push(lgRow(info, u, c1, c2 === null ? 'ERR' : c2, 'second request did not confirm')); continue; }
      hit = lgRow(info, u, c1, c2, 'BROKEN - still running (Lite only reports)');
    }
    if (hit) out.broken.push(hit);
  });

  // 5. Destinations without a classic ad (Performance Max, Shopping...).
  //    URLs that belong to an ad checked above are handled there, not repeated here.
  var reported = {};
  active.forEach(function (e) { e.urls.forEach(function (raw) { if (cleanOf[raw]) reported[cleanOf[raw]] = true; }); });
  others.forEach(function (o) {
    var u = cleanOf[o.url];
    if (!u || reported[u] || !lgIsBroken(codes[u], cfg)) return;
    reported[u] = true;
    out.otherBroken.push({ campaign: o.campaign, channel: o.channel, url: u, code: codes[u] });
  });
  return out;
}

// Result for an account that could not be processed at all.
function lgErrorResult(accountId, accountName, message) {
  return { accountId: accountId, accountName: accountName, error: String(message).slice(0, 300),
    totalUrls: 0, checkedUrls: 0, unchecked: 0, adsChecked: 0, broken: [], robotBlocks: [],
    inconclusive: [], transient: [], otherBroken: [], notCheckable: [], networkErrors: [], notes: [] };
}

function lgRow(info, url, c1, c2, detail) {
  return { adId: info.adId, campaign: info.campaign, adGroup: info.adGroup, url: url, code1: c1, code2: c2, detail: detail };
}

// Keeps the email readable on very large accounts.
function lgTrim(out, max) {
  ['broken', 'robotBlocks', 'inconclusive', 'transient', 'otherBroken', 'notCheckable', 'networkErrors', 'notes'].forEach(function (k) {
    if (out[k].length > max) { out[k + 'Omitted'] = out[k].length - max; out[k] = out[k].slice(0, max); }
  });
  return out;
}

function lgHasIssues(o) {
  return !!(o.error || o.broken.length || o.robotBlocks.length || o.inconclusive.length || o.transient.length ||
    o.otherBroken.length || o.notCheckable.length || o.networkErrors.length || o.unchecked || o.notes.length);
}

function lgSummaryLine(o) {
  if (o.error) return o.accountName + ' (' + o.accountId + '): ERROR ' + o.error;
  return o.accountName + ' (' + o.accountId + '): ' + o.checkedUrls + '/' + o.totalUrls + ' URLs checked; ' +
    o.broken.length + ' ads with a broken landing page; ' + o.robotBlocks.length + ' possible robot blocks; ' +
    o.otherBroken.length + ' other broken destinations; ' + o.notCheckable.length + ' not checkable; ' + o.unchecked + ' unchecked.';
}

function lgEsc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Size of a string in an email body, in bytes (UTF-8, never underestimated).
function lgBytes(s) {
  s = String(s);
  var m = s.match(/[^\x00-\x7f]/g);
  return s.length + (m ? m.length * 2 : 0);
}

// budget = {left: bytes still free in the email, reserve: bytes kept for the
// upgrade block}. Rows that do not fit are counted, not shown, so the email
// stays under Google's body size limit.
function lgHtmlTable(title, note, header, rows, omitted, budget) {
  if (!rows.length) return '';
  var h = '<h3 style="margin:18px 0 4px;font-size:15px">' + lgEsc(title) + ' (' + (rows.length + (omitted || 0)) + ')</h3>';
  if (note) h += '<p style="margin:0 0 6px;color:#555;font-size:13px">' + lgEsc(note) + '</p>';
  var th = '<table style="border-collapse:collapse;font-size:12px;width:100%"><tr>';
  header.forEach(function (c) { th += '<th style="text-align:left;border-bottom:2px solid #ddd;padding:4px 6px">' + lgEsc(c) + '</th>'; });
  th += '</tr>';
  budget.left -= lgBytes(h) + lgBytes(th) + 300;
  var body = '', shown = 0;
  for (var n = 0; n < rows.length; n++) {
    var tr = '<tr>';
    rows[n].forEach(function (c, i) {
      var cell = lgEsc(c);
      if (header[i] === 'URL' && /^https?:\/\//i.test(String(c))) cell = '<a href="' + lgEsc(c) + '">' + cell + '</a>';
      tr += '<td style="border-bottom:1px solid #eee;padding:4px 6px;word-break:break-all">' + cell + '</td>';
    });
    tr += '</tr>';
    var b = lgBytes(tr);
    if (b > budget.left - budget.reserve) break;
    budget.left -= b;
    body += tr;
    shown++;
  }
  if (shown) h += th + body + '</table>';
  var more = [];
  if (shown < rows.length) more.push((rows.length - shown) + ' not shown to keep the email under the size limit');
  if (omitted) more.push(omitted + ' more over MAX_REPORT_ROWS, not listed');
  if (more.length) h += '<p style="font-size:12px;color:#555">... ' + lgEsc(more.join('; ')) + '.</p>';
  return h;
}

function lgHtmlNotes(notes, omitted, budget) {
  if (!notes.length) return '';
  var h = '<h3 style="margin:18px 0 4px;font-size:15px">Notes</h3><ul style="font-size:12px">', shown = 0;
  budget.left -= lgBytes(h) + 200;
  for (var n = 0; n < notes.length; n++) {
    var li = '<li>' + lgEsc(notes[n]) + '</li>', b = lgBytes(li);
    if (b > budget.left - budget.reserve) break;
    budget.left -= b;
    h += li;
    shown++;
  }
  var hidden = notes.length - shown + (omitted || 0);
  if (hidden) h += '<li>' + hidden + ' more note(s) not shown.</li>';
  return h + '</ul>';
}

function lgHtmlAccount(o, budget) {
  var h = '<h2 style="font-size:17px;margin:24px 0 6px;border-top:1px solid #ccc;padding-top:12px">' + lgEsc(o.accountName) + ' <span style="color:#777;font-weight:normal">' + lgEsc(o.accountId) + '</span></h2>';
  if (o.error) { h += '<p style="color:#b00020">The account could not be processed: ' + lgEsc(o.error) + '</p>'; budget.left -= lgBytes(h); return h; }
  h += '<p style="font-size:13px;margin:0">' + lgEsc(lgSummaryLine(o)) + '</p>';
  budget.left -= lgBytes(h);
  var ad = function (r) { return [r.campaign, r.adGroup, r.adId, r.url, r.code1, r.code2, r.detail]; };
  var adHead = ['Campaign', 'Ad group', 'Ad ID', 'URL', 'HTTP 1st', 'HTTP 2nd', 'Status'];
  h += lgHtmlTable('Ads with a broken landing page', 'Broken answer confirmed by a second request. These ads are still running and spending: Lite does not change your account.', adHead, o.broken.map(ad), o.brokenOmitted, budget);
  h += lgHtmlTable('Possible robot block: review', 'Typical firewall, rate-limit or maintenance answers. The page may work for real visitors.', ['Campaign', 'URL', 'HTTP'], o.robotBlocks.map(function (r) { return [r.campaign, r.url, r.code]; }), o.robotBlocksOmitted, budget);
  h += lgHtmlTable('Other 4xx answers: review', 'Not in PAUSE_CODES and not in ROBOT_BLOCK_CODES.', ['Campaign', 'URL', 'HTTP'], o.inconclusive.map(function (r) { return [r.campaign, r.url, r.code]; }), o.inconclusiveOmitted, budget);
  h += lgHtmlTable('Transient errors', 'The first request failed but the confirmation did not, or there was no time or request left to confirm.', adHead, o.transient.map(ad), o.transientOmitted, budget);
  h += lgHtmlTable('Broken destinations without a classic ad', 'Landing pages that got clicks in the last 30 days (Performance Max, Shopping, keyword-level URLs...) and are not the URL of a checked ad. First answer only, not confirmed. Fix the page or the feed.', ['Campaign', 'Type', 'URL', 'HTTP'], o.otherBroken.map(function (r) { return [r.campaign, r.channel, r.url, r.code]; }), o.otherBrokenOmitted, budget);
  h += lgHtmlTable('Not checkable', 'The URL cannot be requested as written (for example {lpurl} in the path).', ['URL', 'Reason'], o.notCheckable.map(function (r) { return [r.url, r.reason]; }), o.notCheckableOmitted, budget);
  h += lgHtmlTable('Network errors', 'No HTTP answer (DNS, timeout, SSL...).', ['URL', 'Reason'], o.networkErrors.map(function (r) { return [r.url, r.reason]; }), o.networkErrorsOmitted, budget);
  h += lgHtmlNotes(o.notes, o.notesOmitted, budget);
  return h;
}

// Last block of every email: what the full edition adds.
function lgUpgradeHtml(o) {
  var n = o.broken ? o.broken.length : 0;
  var lead = n ? 'Landing Guard (full edition) would have paused ' + n + ' of these ads automatically (up to its safety cap per run), and would turn them back on by itself on the first run after their page answers 200 again.'
    : 'Landing Guard (full edition) pauses ads whose landing page is confirmed broken, and turns them back on by itself on the first run after the page answers 200 again.';
  return '<div id="landing-guard-upgrade" style="margin-top:28px;padding:14px 16px;border:1px solid #cfd8e3;border-radius:6px;background:#f5f8fb;font-size:13px">' +
    '<p style="margin:0 0 8px;font-size:15px"><b>Want broken ads off without doing it by hand?</b></p>' +
    '<p style="margin:0 0 8px">' + lgEsc(lead) + '</p>' +
    '<ul style="margin:0 0 8px;padding-left:18px">' +
    '<li>Pauses only after a confirmed 404, 410 or 5xx. Never on firewall answers (403, 429, 503).</li>' +
    '<li>Reactivates only the ads it paused itself (by label); if you turn one of them back on by hand, it drops the label.</li>' +
    '<li>Manager account (MCC) edition: checks your client accounts from the manager account, up to 50 in parallel, with one consolidated email.</li>' +
    '<li>Dry-run mode, safety cap on pauses per run, optional Google Sheet log.</li>' +
    '</ul>' +
    '<p style="margin:0">Get the full edition: <a href="' + lgEsc(LGL_STORE_URL) + '">' + lgEsc(LGL_STORE_URL) + '</a></p>' +
    '</div>';
}

function lgBuildEmail(o) {
  var n = o.broken.length;
  var subject = '[Landing Guard Lite] ' + o.accountName + ': ' + (o.error ? 'ERROR' : n + ' ad(s) with a broken landing page, ' + o.robotBlocks.length + ' to review');
  var upgrade = lgUpgradeHtml(o);
  var budget = { left: LG_EMAIL_MAX_BYTES - 3000 - lgBytes(upgrade), reserve: 0 };
  var html = '<div style="font-family:Arial,Helvetica,sans-serif;color:#222;max-width:960px">' +
    '<h1 style="font-size:20px;margin:0 0 4px">Landing Guard Lite report</h1>' +
    '<p style="margin:0;font-size:13px;color:#555">Version ' + LG_VERSION + ' - report only, nothing in the account was changed - ' + lgEsc(new Date().toISOString()) + ' UTC</p>' +
    lgHtmlAccount(o, budget) +
    upgrade +
    '</div>';
  return { subject: subject, html: html };
}

// Plain-text fallback, used when the HTML report cannot be sent.
function lgShortBody(o, why) {
  return ['Landing Guard Lite ' + LG_VERSION + ' - ' + new Date().toISOString() + ' UTC', '',
    'The full report could not be sent (' + why + '). Summary:', '',
    lgSummaryLine(o), '',
    'Full edition (automatic pause and reactivation, MCC): ' + LGL_STORE_URL].join('\n');
}

function lgReport(o, cfg) {
  Logger.log(lgSummaryLine(o));
  Logger.log('Landing Guard Lite only reports. Full edition (automatic pause and reactivation, MCC): ' + LGL_STORE_URL);
  var issues = lgHasIssues(o);
  if (!cfg.ALERT_EMAILS.length || cfg.SEND_EMAIL === 'never' || (cfg.SEND_EMAIL === 'issues' && !issues)) {
    Logger.log('No email sent (' + (!cfg.ALERT_EMAILS.length ? 'ALERT_EMAILS is empty' : 'SEND_EMAIL = ' + cfg.SEND_EMAIL + (issues ? '' : ', nothing to report')) + ').');
    return;
  }
  var mail = lgBuildEmail(o), to = cfg.ALERT_EMAILS.join(','), why, size = lgBytes(mail.html);
  if (size <= LG_EMAIL_MAX_BYTES) {
    try {
      MailApp.sendEmail({ to: to, subject: mail.subject, htmlBody: mail.html });
      Logger.log('Email sent to ' + cfg.ALERT_EMAILS.join(', ') + ': ' + mail.subject);
      return;
    } catch (e) {
      why = String((e && e.message) || e).slice(0, 200);
      Logger.log('Could not send the full email (' + why + '); sending a short one.');
    }
  } else {
    why = 'it would be ' + size + ' bytes, over the email size limit';
  }
  try {
    MailApp.sendEmail({ to: to, subject: mail.subject + ' [short]', body: lgShortBody(o, why) });
    Logger.log('Short email sent to ' + cfg.ALERT_EMAILS.join(', ') + ': ' + mail.subject);
  } catch (e2) {
    Logger.log('Could not send the email: ' + ((e2 && e2.message) || e2));
  }
}
