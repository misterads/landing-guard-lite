// Landing Guard Lite tests. Run: node tests/landing-guard-lite.test.js
// Loads the Lite script in a sandbox with test doubles for AdsApp, UrlFetchApp,
// MailApp and Utilities. Nothing here talks to Google or to the network.
//
// The main point of these tests: Lite NEVER changes the account. Every ad and
// every AdsApp object handed to the script is wrapped in a Proxy that records
// each property the script touches; the tests assert that pause(), enable(),
// applyLabel(), removeLabel() and createLabel() are never called, and that
// only read-only members are ever accessed.
const fs = require('fs'), vm = require('vm'), assert = require('assert'), path = require('path');
const LITE_PATH = path.join(__dirname, '..', 'landing-guard-lite.js');
const LITE = fs.readFileSync(LITE_PATH, 'utf8');
const FULL_PATH = path.join(__dirname, '..', 'landing-guard.js');
let passed = 0, skipped = 0;
function test(name, fn) { fn(); passed++; console.log('OK   ' + name); }
function skip(name, why) { skipped++; console.log('SKIP ' + name + ' (' + why + ')'); }

const MUTATORS = ['pause', 'enable', 'remove', 'applyLabel', 'removeLabel', 'createLabel', 'setAdRotationType', 'bidding'];
const AD_READ_ONLY = ['getId', 'getCampaign', 'getAdGroup', 'urls'];
const ADSAPP_READ_ONLY = ['currentAccount', 'ads', 'search'];

// --- doubles -----------------------------------------------------------------
// spec: {id, name, ads:[{id, url, mobile, status, labels, campaign}], others:[[campaign, channel, url]], labels:[names]}
// net:  {codes:{url:code}, codes2:{url:code} (2nd+ request), invalid:[url], down:[url]}
function sandbox(spec, net, configPatch, source) {
  const st = { mutations: [], adAccess: new Set(), adsAppAccess: new Set(), batches: [], singles: [], sleeps: [], emails: [], logs: [], headers: [] };
  const iter = items => { let n = 0; return { hasNext: () => n < items.length, next: () => items[n++] }; };
  const watch = (target, set, label) => new Proxy(target, {
    get: (t, k) => {
      if (typeof k === 'string') set.add(k);
      if (typeof k === 'string' && MUTATORS.includes(k)) {
        return function () { st.mutations.push(label + '.' + k); throw new Error('MUTATION ATTEMPT: ' + label + '.' + k); };
      }
      return t[k];
    }
  });
  const ads = (spec.ads || []).map(a => {
    const s = Object.assign({ status: 'ENABLED', labels: [], campaign: 'Campaign A', adGroup: 'Group 1' }, a);
    const raw = {
      getId: () => a.id,
      getCampaign: () => ({ getName: () => s.campaign }),
      getAdGroup: () => ({ getName: () => s.adGroup }),
      urls: () => ({ getFinalUrl: () => a.url, getMobileFinalUrl: () => a.mobile || null })
    };
    return { s, proxy: watch(raw, st.adAccess, 'ad' + a.id) };
  });
  const labels = (spec.labels || []).map(n => watch({ getName: () => n, ads: () => { st.mutations.push('label.ads read'); return { withCondition() { return this; }, get: () => iter([]) }; } }, new Set(), 'label'));
  const adsAppRaw = {
    currentAccount: () => ({ getCustomerId: () => spec.id, getName: () => spec.name }),
    ads: () => {
      const conds = [];
      const s = {
        withCondition: q => { conds.push(q); return s; },
        get: () => {
          assert(conds.includes('Status = ENABLED') && conds.includes('AdGroupStatus = ENABLED') && conds.includes('CampaignStatus = ENABLED'));
          return iter(ads.filter(ad => ad.s.status === 'ENABLED').map(ad => ad.proxy));
        }
      };
      return s;
    },
    labels: () => ({ get: () => iter(labels) }),
    search: q => {
      assert(q.includes('FROM landing_page_view'));
      // GAQL: campaign fields used in WHERE must also be in SELECT (EXPECTED_REFERENCED_FIELD_IN_SELECT_CLAUSE, seen live 04-12-2026)
      const [gaqlSel, gaqlWhere = ''] = q.split(' WHERE ');
      (gaqlWhere.match(/\bcampaign\.\w+/g) || []).forEach(f => assert(gaqlSel.includes(f), 'GAQL: ' + f + ' used in WHERE must be in SELECT'));
      return iter((spec.others || []).map(([campaign, channel, url]) => ({ campaign: { name: campaign, advertisingChannelType: channel }, landingPageView: { unexpandedFinalUrl: url } })));
    }
  };
  const seen = {};
  const codeFor = u => {
    seen[u] = (seen[u] || 0) + 1;
    const map = seen[u] > 1 && net.codes2 && u in net.codes2 ? net.codes2 : (net.codes || {});
    assert(u in map, 'URL not expected by the test: ' + u);
    return map[u];
  };
  const invalid = u => /[{}\s]/.test(u) || !/^https?:\/\//.test(u) || (net.invalid || []).includes(u);
  const c = {
    Logger: { log: s => st.logs.push(String(s)) }, Date, Math, JSON, Number, String, Object, Array, Error, parseInt, isFinite,
    Utilities: { sleep: ms => { st.sleeps.push(ms); } },
    AdsApp: watch(adsAppRaw, st.adsAppAccess, 'AdsApp'),
    MailApp: { sendEmail: m => st.emails.push(m) },
    UrlFetchApp: {
      fetchAll: reqs => {
        const urls = reqs.map(r => r.url); st.batches.push(urls);
        if (net.quotaAfter !== undefined && st.batches.length > net.quotaAfter) throw new Error('Service invoked too many times for one day: urlfetch.');
        reqs.forEach(r => { assert(r.muteHttpExceptions && r.followRedirects); assert(!r.method || r.method === 'get'); st.headers.push(r.headers); });
        const bad = urls.find(invalid); if (bad) throw new Error('Invalid argument: ' + bad);
        const down = urls.find(u => (net.down || []).includes(u)); if (down) throw new Error('Timeout: ' + down);
        return urls.map(u => { const code = codeFor(u); return { getResponseCode: () => code }; });
      },
      fetch: (u, o) => {
        st.singles.push(u); st.headers.push(o.headers); assert(o.muteHttpExceptions && o.followRedirects); assert(!o.method || o.method === 'get');
        if (invalid(u)) throw new Error('Invalid argument: ' + u);
        if ((net.down || []).includes(u)) throw new Error('Timeout: ' + u);
        const code = codeFor(u); return { getResponseCode: () => code };
      }
    }
  };
  vm.createContext(c);
  vm.runInContext(source || LITE, c);
  Object.assign(c.CONFIG, { ALERT_EMAILS: ['alerts@example.com'], SEND_EMAIL: 'always' }, configPatch || {});
  c.st = st;
  return c;
}
const ACC = { id: '111-111-1111', name: 'Test account' };
const acc = (ads, others, extra) => Object.assign({}, ACC, { ads, others: others || [] }, extra || {});
const result = c => c.lgRunAccount(c.lgConfig(c.CONFIG), Date.now() + 60000);
function assertReadOnly(c) {
  assert.deepEqual(c.st.mutations, [], 'mutation attempted: ' + c.st.mutations.join(', '));
  for (const k of c.st.adAccess) assert(AD_READ_ONLY.includes(k), 'ad member accessed that is not read-only: ' + k);
  for (const k of c.st.adsAppAccess) assert(ADSAPP_READ_ONLY.includes(k), 'AdsApp member accessed that is not read-only: ' + k);
}

// A "worst case" account: everything that makes the full edition act.
const LBL = 'Landing Guard - paused (broken URL)';
const U = {
  g404: 'https://a.test/404', g410: 'https://a.test/410', g500: 'https://a.test/500', waf: 'https://a.test/waf',
  maint: 'https://a.test/maint', rate: 'https://a.test/rate', tea: 'https://a.test/418', ok: 'https://a.test/ok',
  flaky: 'https://a.test/flaky', mob: 'https://m.a.test/404', back: 'https://a.test/back', pmax: 'https://a.test/feed'
};
const WORST = acc([
  { id: 1, url: U.g404 + '?utm_content={campaignid}' }, { id: 2, url: U.g410 }, { id: 3, url: U.g500 },
  { id: 4, url: U.waf }, { id: 5, url: U.maint }, { id: 6, url: U.rate }, { id: 7, url: U.tea },
  { id: 8, url: U.ok, mobile: U.mob }, { id: 9, url: U.flaky },
  { id: 10, url: U.back, status: 'PAUSED', labels: [LBL] }, { id: 11, url: 'https://a.test/{lpurl}/x' }
], [['PMax 1', 'PERFORMANCE_MAX', U.pmax + '?gclid={gclid}']], { labels: [LBL] });
const WORST_NET = { codes: { [U.g404]: 404, [U.g410]: 410, [U.g500]: 500, [U.waf]: 403, [U.maint]: 503, [U.rate]: 429, [U.tea]: 418, [U.ok]: 200, [U.mob]: 404, [U.flaky]: 404, [U.back]: 200, [U.pmax]: 404 }, codes2: { [U.flaky]: 200 } };

// --- static checks -----------------------------------------------------------
test('pure ASCII (safe to paste in the Google Ads editor)', () => {
  const bad = [...LITE].findIndex(ch => ch.charCodeAt(0) > 127);
  assert.equal(bad, -1, 'non-ASCII character at index ' + bad);
});
test('the source has no call that changes the account', () => {
  assert(!/\.\s*(pause|enable|remove)\s*\(/.test(LITE), 'pause()/enable()/remove() call found');
  for (const w of ['applyLabel', 'removeLabel', 'createLabel', '.labels(', 'AdsManagerApp', 'executeInParallel', 'SpreadsheetApp', 'PropertiesService', 'mutate', 'bulkUpload'])
    assert(!LITE.includes(w), 'forbidden token in Lite source: ' + w);
});
test('no third-party domains or branding: example.com is the only domain allowed (besides LGL_STORE_URL)', () => {
  const storeUrl = (LITE.match(/var LGL_STORE_URL = '([^']*)';/) || [])[1];
  assert(storeUrl, 'LGL_STORE_URL not found');
  const domains = (LITE.split(storeUrl).join('').match(/\b[a-z0-9-]+\.(com|es|net|org|io|co|br|de|fr|uk)\b/gi) || []);
  domains.forEach(d => assert.equal(d.toLowerCase(), 'example.com', 'unexpected domain in script: ' + d));
});
test('https://carlesmister.gumroad.com/l/landing-guard placeholder appears exactly once, in LGL_STORE_URL', () => {
  assert.equal(LITE.split('https://carlesmister.gumroad.com/l/landing-guard').length - 1, 1);
  assert(LITE.includes("var LGL_STORE_URL = 'https://carlesmister.gumroad.com/l/landing-guard';"));
});
test('defaults: generic User-Agent, same codes as the full edition', () => {
  const ctx = vm.createContext({}); vm.runInContext(LITE, ctx);
  assert.equal(ctx.CONFIG.USER_AGENT, 'Mozilla/5.0 (compatible; LandingGuard/1.0)');
  assert.deepEqual(Array.from(ctx.CONFIG.PAUSE_CODES), [404, 410]);
  assert.deepEqual(Array.from(ctx.CONFIG.ROBOT_BLOCK_CODES), [401, 403, 405, 406, 429, 451, 503]);
  assert.equal(ctx.CONFIG.CONFIRM_DELAY_MS, 3000);
  for (const k of ['DRY_RUN', 'LABEL_NAME', 'REACTIVATE_ADS', 'MAX_PAUSES_PER_RUN']) assert(!(k in ctx.CONFIG), k + ' should not exist in Lite');
});
const ENGINE = ['lgCleanUrl', 'lgIsBroken', 'lgIsRobotBlock', 'lgHeaders', 'lgIsQuotaError', 'lgFetchOne', 'lgFetchCodes', 'lgAdInfo', 'lgAdUrls', 'lgEsc', 'lgBytes'];
if (fs.existsSync(FULL_PATH)) {
  test('same URL-checking engine as the full edition (function source identical)', () => {
    const full = vm.createContext({}); vm.runInContext(fs.readFileSync(FULL_PATH, 'utf8'), full);
    const lite = vm.createContext({}); vm.runInContext(LITE, lite);
    ENGINE.forEach(fn => assert.equal(lite[fn].toString(), full[fn].toString(), fn + ' differs from the full edition'));
  });
} else {
  skip('same URL-checking engine as the full edition', '../landing-guard.js not present');
}

// --- never changes the account ---------------------------------------------------
test('worst-case account: 404/410/500/mobile 404 are reported, nothing is paused, enabled or labelled', () => {
  const c = sandbox(WORST, WORST_NET);
  c.main();
  assertReadOnly(c);
  const out = result(sandbox(WORST, WORST_NET));
  assert.deepEqual(out.broken.map(r => r.adId).sort(), ['1', '2', '3', '8']);
  assert(out.broken.every(r => /BROKEN - still running/.test(r.detail)));
  assert.equal(c.st.emails.length, 1);
});
test('a labelled ad paused by the full edition is never requested nor enabled', () => {
  const c = sandbox(WORST, WORST_NET);
  c.main();
  assert(!c.st.batches.flat().includes(U.back), 'Lite has no reactivation, so the paused ad URL is not even requested');
  assertReadOnly(c);
});
test('full-edition settings pasted into Lite (DRY_RUN false, REACTIVATE_ADS true) still change nothing', () => {
  const c = sandbox(WORST, WORST_NET, { DRY_RUN: false, REACTIVATE_ADS: true, LABEL_NAME: LBL, MAX_PAUSES_PER_RUN: 1000 });
  c.main();
  assertReadOnly(c);
  assert.equal(c.st.emails.length, 1);
});
test('the Proxy guard works: a script that calls pause() is caught', () => {
  const evil = LITE + '\nfunction evilMain() { var it = AdsApp.ads().withCondition("Status = ENABLED").withCondition("AdGroupStatus = ENABLED").withCondition("CampaignStatus = ENABLED").get(); try { it.next().pause(); } catch (e) {} }';
  const c = sandbox(WORST, WORST_NET, {}, evil);
  c.evilMain();
  assert.deepEqual(c.st.mutations, ['ad1.pause']);
  assert.throws(() => assertReadOnly(c), /mutation attempted/);
});
test('the Proxy guard works: AdsApp.createLabel is caught', () => {
  const evil = LITE + '\nfunction evilMain() { try { AdsApp.createLabel("x"); } catch (e) {} }';
  const c = sandbox(WORST, WORST_NET, {}, evil);
  c.evilMain();
  assert.deepEqual(c.st.mutations, ['AdsApp.createLabel']);
});

// --- same checking behaviour -------------------------------------------------------
test('403/429/503 are listed as robot blocks and never trigger a confirmation request', () => {
  const c = sandbox(acc([{ id: 1, url: U.waf }, { id: 2, url: U.maint }, { id: 3, url: U.rate }]), { codes: { [U.waf]: 403, [U.maint]: 503, [U.rate]: 429 } });
  const out = result(c);
  assert.deepEqual(c.st.singles, []);
  assert.deepEqual(c.st.sleeps, []);
  assert.deepEqual(out.robotBlocks.map(r => r.code).sort(), [403, 429, 503]);
  assert.equal(out.broken.length, 0);
});
test('a broken URL is confirmed by a second request 3 s later before being reported as broken', () => {
  const c = sandbox(acc([{ id: 1, url: U.g404 }]), { codes: { [U.g404]: 404 } });
  const out = result(c);
  assert.deepEqual(c.st.sleeps, [3000]);
  assert.deepEqual(c.st.singles, [U.g404]);
  assert.equal(out.broken[0].code1, 404); assert.equal(out.broken[0].code2, 404);
});
test('confirmation answering 200 = transient, not broken', () => {
  const c = sandbox(acc([{ id: 1, url: U.flaky }]), { codes: { [U.flaky]: 404 }, codes2: { [U.flaky]: 200 } });
  const out = result(c);
  assert.equal(out.broken.length, 0);
  assert.equal(out.transient[0].code2, 200);
});
test('no time left: broken URL is not confirmed and goes to transient', () => {
  const c = sandbox(acc([{ id: 1, url: U.g404 }]), { codes: { [U.g404]: 404 } });
  const cfg = c.lgConfig(c.CONFIG);
  let calls = 0; const realNow = Date.now;
  c.Date = { now: () => (++calls > 1 ? Infinity : realNow()) };
  vm.runInContext('Date = this.Date;', c);
  const out = c.lgRunAccount(cfg, realNow() + 60000);
  assert.equal(out.broken.length, 0);
  assert(/time budget/.test(out.transient[0].detail));
});
test('ValueTrack cleaning and dedup: one request per distinct page', () => {
  const c = sandbox(acc([{ id: 1, url: U.g404 + '?a={campaignid}' }, { id: 2, url: U.g404 + '?b={keyword}' }, { id: 3, url: 'https://a.test/{lpurl}/x' }]), { codes: { [U.g404]: 404 } });
  const out = result(c);
  assert.deepEqual(c.st.batches, [[U.g404]]);
  assert.equal(out.broken.length, 2);
  assert.equal(out.notCheckable.length, 1);
});
test('Performance Max destinations: broken ones are reported, never confirmed', () => {
  const c = sandbox(acc([], [['PMax 1', 'PERFORMANCE_MAX', U.pmax]]), { codes: { [U.pmax]: 404 } });
  const out = result(c);
  assert.deepEqual(c.st.singles, []);
  assert.equal(out.otherBroken[0].channel, 'PERFORMANCE_MAX');
  assertReadOnly(c);
});
test('network failures: fallback URL by URL, cut after 3 failures in a batch', () => {
  const urls = [1, 2, 3, 4, 5].map(i => 'https://down.test/' + i);
  const c = sandbox(acc(urls.map((u, i) => ({ id: i + 1, url: u }))), { down: urls });
  const out = result(c);
  assert.deepEqual(c.st.singles, urls.slice(0, 3));
  assert.equal(out.networkErrors.length, 5);
  assert.equal(out.unchecked, 5);
});
test('every request carries the generic User-Agent', () => {
  const c = sandbox(acc([{ id: 1, url: U.g404 }]), { codes: { [U.g404]: 404 } });
  result(c);
  assert(c.st.headers.length >= 2);
  c.st.headers.forEach(h => assert.equal(h['User-Agent'], 'Mozilla/5.0 (compatible; LandingGuard/1.0)'));
});
test('config validation rejects typos', () => {
  const c = sandbox(acc([]), {});
  assert.throws(() => c.lgConfig(Object.assign({}, c.CONFIG, { ALERT_EMAILS: ['nope'] })), /ALERT_EMAILS/);
  assert.throws(() => c.lgConfig(Object.assign({}, c.CONFIG, { SEND_EMAIL: 'yes' })), /SEND_EMAIL/);
  assert.throws(() => c.lgConfig(Object.assign({}, c.CONFIG, { TIME_BUDGET_MINUTES: 45 })), /TIME_BUDGET_MINUTES/);
  assert.throws(() => c.lgConfig(Object.assign({}, c.CONFIG, { PAUSE_CODES: [99] })), /PAUSE_CODES/);
});

// --- email and upgrade block -----------------------------------------------------
test('email: the upgrade block (pause, reactivate, MCC, https://carlesmister.gumroad.com/l/landing-guard link) is the last thing in the report', () => {
  const c = sandbox(WORST, WORST_NET);
  c.main();
  const m = c.st.emails[0];
  assert(/^\[Landing Guard Lite\] Test account: 4 ad\(s\) with a broken landing page, 3 to review$/.test(m.subject), m.subject);
  const i = m.htmlBody.indexOf('id="landing-guard-upgrade"');
  assert(i > 0);
  for (const sec of ['Ads with a broken landing page', 'Possible robot block', 'Not checkable', 'Broken destinations without a classic ad']) {
    const j = m.htmlBody.indexOf(sec);
    assert(j > 0 && j < i, 'section "' + sec + '" must come before the upgrade block');
  }
  const block = m.htmlBody.slice(i);
  assert(/would have paused 4 of these ads automatically/.test(block));
  assert(/turn them back on/.test(block) && /Reactivates only the ads it paused/.test(block));
  assert(/Manager account \(MCC\) edition/.test(block));
  assert(block.includes('<a href="https://carlesmister.gumroad.com/l/landing-guard">https://carlesmister.gumroad.com/l/landing-guard</a>'));
  assert(m.htmlBody.endsWith('</div></div>'), 'nothing after the upgrade block');
  assert(/nothing in the account was changed/.test(m.htmlBody));
});
test('email: once https://carlesmister.gumroad.com/l/landing-guard is replaced, the real link is in the email and in the log', () => {
  const src = LITE.replace('https://carlesmister.gumroad.com/l/landing-guard', 'https://store.example.com/landing-guard');
  const c = sandbox(WORST, WORST_NET, {}, src);
  c.main();
  assert(c.st.emails[0].htmlBody.includes('<a href="https://store.example.com/landing-guard">'));
  assert(!c.st.emails[0].htmlBody.includes('https://carlesmister.gumroad.com/l/landing-guard'));
  assert(c.st.logs.some(l => l.includes('https://store.example.com/landing-guard')));
});
test('email: upgrade block also present when nothing is broken (SEND_EMAIL always)', () => {
  const c = sandbox(acc([{ id: 1, url: U.ok }]), { codes: { [U.ok]: 200 } });
  c.main();
  assert.equal(c.st.emails.length, 1);
  assert(c.st.emails[0].htmlBody.includes('pauses ads whose landing page is confirmed broken'));
  assert(/0 ad\(s\) with a broken landing page/.test(c.st.emails[0].subject));
});
test('email: SEND_EMAIL issues sends nothing when all is fine; empty ALERT_EMAILS sends nothing', () => {
  let c = sandbox(acc([{ id: 1, url: U.ok }]), { codes: { [U.ok]: 200 } }, { SEND_EMAIL: 'issues' });
  c.main();
  assert.equal(c.st.emails.length, 0);
  c = sandbox(acc([{ id: 1, url: U.g404 }]), { codes: { [U.g404]: 404 } }, { ALERT_EMAILS: [] });
  c.main();
  assert.equal(c.st.emails.length, 0);
  assert(c.st.logs.some(l => /ALERT_EMAILS is empty/.test(l)));
});
test('email: values are HTML-escaped', () => {
  const R = 'https://a.test/404?q=<script>';
  const c = sandbox(acc([{ id: 1, url: R }]), { codes: { [R]: 404 } });
  c.main();
  assert(c.st.emails[0].htmlBody.includes('&lt;script&gt;'));
  assert(!c.st.emails[0].htmlBody.includes('<script>'));
});
test('account error: email with the error and the upgrade block, then the error is re-thrown', () => {
  const c = sandbox(acc([]), {});
  c.AdsApp.ads; // touch through the proxy is fine (read-only member)
  const raw = c.AdsApp;
  c.AdsApp = new Proxy({}, { get: (_, k) => (k === 'ads' ? () => { throw new Error('quota'); } : raw[k]) });
  vm.runInContext('AdsApp = this.AdsApp;', c);
  assert.throws(() => c.main(), /quota/);
  assert.equal(c.st.emails.length, 1);
  assert(/ERROR/.test(c.st.emails[0].subject));
  assert(c.st.emails[0].htmlBody.includes('could not be processed') && c.st.emails[0].htmlBody.includes('landing-guard-upgrade'));
  assert.deepEqual(c.st.mutations, []);
});
test('a failing MailApp never throws out of main()', () => {
  const c = sandbox(acc([{ id: 1, url: U.g404 }]), { codes: { [U.g404]: 404 } });
  c.MailApp.sendEmail = () => { throw new Error('limit'); };
  c.main();
  assert(c.st.logs.some(l => /Could not send the email/.test(l)));
});

// --- adversarial review fixes ------------------------------------------------------
const bytes = s => Buffer.byteLength(String(s), 'utf8');
test('email size: 300 broken ads and 1000 robot blocks stay under 150 KB; the upgrade block is still last', () => {
  const ads = [], codes = {};
  for (let i = 0; i < 300; i++) { const u = 'https://a.test/down/page-number-' + i + '?ref=' + 'x'.repeat(40); ads.push({ id: i + 1, url: u, adGroup: 'Ad group with a long descriptive name ' + i }); codes[u] = 500; }
  for (let i = 0; i < 1000; i++) { const u = 'https://waf.test/item-' + i + '?x=' + 'z'.repeat(30); ads.push({ id: 1000 + i, url: u }); codes[u] = 403; }
  const c = sandbox(acc(ads), { codes });
  c.main();
  assertReadOnly(c);
  const html = c.st.emails[0].htmlBody;
  assert(bytes(html) <= 150000, 'email body is ' + bytes(html) + ' bytes');
  assert(/not shown to keep the email under the size limit/.test(html));
  assert(html.includes('Ads with a broken landing page (300)'));
  assert(html.endsWith('</div></div>') && html.includes('id="landing-guard-upgrade"'));
});
test('email: if MailApp rejects the HTML report, a short text email (with the store link) is sent instead', () => {
  const c = sandbox(acc([{ id: 1, url: U.g404 }]), { codes: { [U.g404]: 404 } });
  c.MailApp.sendEmail = m => { if (m.htmlBody) throw new Error('Limit Exceeded: Email Body Size.'); c.st.emails.push(m); };
  c.main();
  assert.equal(c.st.emails.length, 1);
  assert(/\[short\]$/.test(c.st.emails[0].subject));
  assert(c.st.emails[0].body.includes('1 ads with a broken landing page') && c.st.emails[0].body.includes('https://carlesmister.gumroad.com/l/landing-guard'));
});
test('destinations: ad URLs (Search) are not repeated as "without a classic ad", transient ones neither', () => {
  const S = 'https://a.test/search-404', P = 'https://a.test/pmax-404';
  const c = sandbox(acc([{ id: 1, url: S }, { id: 2, url: U.flaky }], [['Search Brand', 'SEARCH', S], ['Search Brand', 'SEARCH', U.flaky], ['PMax', 'PERFORMANCE_MAX', P]]),
    { codes: { [S]: 404, [U.flaky]: 404, [P]: 404 }, codes2: { [U.flaky]: 200 } });
  const out = result(c);
  assert.equal(out.broken.length, 1);
  assert.equal(out.transient.length, 1);
  assert.deepEqual(out.otherBroken.map(o => o.url), [P]);
});
test('config: PAUSE_ON_5XX / CHECK_OTHER_DESTINATIONS must be real booleans', () => {
  const c = sandbox(acc([]), {});
  for (const k of ['PAUSE_ON_5XX', 'CHECK_OTHER_DESTINATIONS']) for (const v of ['false', 0, 'no']) assert.throws(() => c.lgConfig(Object.assign({}, c.CONFIG, { [k]: v })), new RegExp(k));
});
test('UrlFetch quota: the run stops cleanly, no flood of network errors', () => {
  const urls = Array.from({ length: 100 }, (_, i) => 'https://a.test/q' + i), codes = {};
  urls.forEach(u => { codes[u] = 404; });
  const c = sandbox(acc(urls.map((u, i) => ({ id: i + 1, url: u }))), { codes, quotaAfter: 1 });
  const out = result(c);
  assert.equal(c.st.batches.length, 2);
  assert.deepEqual(c.st.singles, []);
  assert.equal(out.networkErrors.length, 0);
  assert.equal(out.unchecked, 60);
  assert.equal(out.broken.length, 0);
  assertReadOnly(c);
});

console.log('\n' + passed + ' tests passed' + (skipped ? ', ' + skipped + ' skipped' : ''));
