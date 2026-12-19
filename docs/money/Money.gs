/**
 * Money: Gmail bank-alert reader. Runs in Google Apps Script under your own Google account.
 * Every hour it reads new HDFC / Axis / ICICI debit, credit and card alerts (with the time they arrived) and adds them to the Money app.
 * Running setup again is safe: transactions already in Money are never re-sent, only missing times are filled in.
 * READ-ONLY on Gmail: it never sends, labels or deletes anything.
 *
 * Setup (5 min): script.google.com → New project → paste this whole file →
 * fill in the three lines below (the Money app's Settings → "Gmail auto-capture" shows them) →
 * choose `setup` in the toolbar → Run → approve. Done.
 */
const CODE = 'PASTE_MONEY_CODE';   // mny-…
const PERSON = 'PASTE_PERSON_ID';  // e.g. rashmi
const PNAME = 'PASTE_NAME';        // e.g. Rashmi
const BACKFILL_FROM = '2026/01/01';  // first run reads every alert from this date (in batches if needed)

const SUPA_URL = 'https://niltxgliqvwfsdczpxzo.supabase.co';
const SUPA_KEY = 'sb_publishable_A9eaF9Rdphn8e6ly4ty6UA_VEgtEeoU';
const QUERY = '-in:spam -in:trash (from:hdfcbank.bank.in OR from:hdfcbank.net OR from:axis.bank.in OR from:axisbank.com OR from:icici.bank.in OR from:icicibank.com) ' +
  '(debited OR spent OR credited OR "used for a transaction") -subject:(statement OR offer OR loan OR emi OR reward OR cashback OR points)';

function setup() {
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('run').timeBased().everyHours(1).create();
  PropertiesService.getScriptProperties().deleteAllProperties();
  run();
}

function run() {
  const props = PropertiesService.getScriptProperties();
  const t0 = Date.now(), outOfTime = () => Date.now() - t0 > 4.5 * 60e3;
  const seen = JSON.parse(props.getProperty('seen') || '{}');
  let unread = JSON.parse(props.getProperty('unread') || '[]');   // bank emails that couldn't be read: shown in the app
  const known = knownTxns();   // what Money already has: those are never sent again, so your edits are never undone
  const docs = [];
  let added = 0, timed = 0;
  const take = (m, remember) => {
    const mid = m.getId(), id = 'gm:' + mid;
    const time = Utilities.formatDate(m.getDate(), 'Asia/Kolkata', 'HH:mm');
    if (id in known) {   // already in Money: only fill in the time if it's missing
      if (!known[id]) { docs.push({ id, kind: 'txn', data: { time } }); known[id] = time; timed++; }
      return;
    }
    if (seen[mid]) return;
    if (remember) seen[mid] = Date.now();
    // Read the email both ways: some banks send only formatted (HTML) mail, and Google's plain-text version
    // of it marks bold words with * (e.g. "Rs. 2238.89* has been debited"), which hides the amount.
    const html = String(m.getBody() || '').replace(/<(br|\/p|\/div|\/td|\/li)[^>]*>/gi, ' ').replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    const plain = String(m.getPlainBody() || '').replace(/\*/g, ' ');
    const t = parseAlert(html, m.getSubject(), m.getDate()) || parseAlert(plain, m.getSubject(), m.getDate());
    if (!t) {
      if (!unread.some(x => x.id === mid)) unread.push({ id: mid, d: Utilities.formatDate(m.getDate(), 'Asia/Kolkata', 'yyyy-MM-dd HH:mm'), s: String(m.getSubject()).slice(0, 90) });
      return;
    }
    t.time = time; t.who = PERSON; t.wname = PNAME; t.src = 'email'; t.check = !!t.check;
    docs.push({ id, kind: 'txn', data: t }); known[id] = time; added++;
  };

  // 1. New alerts from the last 3 days (every hour).
  GmailApp.search(QUERY + ' newer_than:3d', 0, 100).forEach(th => th.getMessages().forEach(m => take(m, true)));

  // 2. One-time backfill of older alerts (also fills in times), continued on the next run if it doesn't finish in time.
  let bf = props.getProperty('backfill');
  if (bf !== 'done') {
    let start = +(bf || 0);
    while (!outOfTime()) {
      const threads = GmailApp.search(QUERY + ' after:' + BACKFILL_FROM, start, 50);
      threads.forEach(th => th.getMessages().forEach(m => take(m, false)));
      start += threads.length;
      if (threads.length < 50) { start = 'done'; break; }
    }
    props.setProperty('backfill', String(start === 'done' ? 'done' : Math.max(0, start - 5)));
  }

  // 3. A heartbeat for the app: when this last ran, and the bank emails from the last 30 days it couldn't read.
  const month = Utilities.formatDate(new Date(Date.now() - 30 * 864e5), 'Asia/Kolkata', 'yyyy-MM-dd');
  unread = unread.filter(x => x.d >= month).slice(-25);
  docs.push({ id: 'health:' + PERSON, kind: 'setting', data: { who: PERSON, at: new Date().toISOString(), skipped: unread.map(x => ({ id: x.id, d: x.d, s: x.s })), backfill: props.getProperty('backfill') } });

  for (let i = 0; i < docs.length; i += 100) {
    UrlFetchApp.fetch(SUPA_URL + '/rest/v1/rpc/money_sync', {
      method: 'post', contentType: 'application/json', headers: { apikey: SUPA_KEY },
      payload: JSON.stringify({ p_space: CODE, p_since: new Date().toISOString(), p_upserts: docs.slice(i, i + 100) }) });
  }
  const cutoff = Date.now() - 5 * 864e5;   // only recent ids are needed (the hourly search looks back 3 days)
  Object.keys(seen).forEach(k => { if (seen[k] < cutoff) delete seen[k]; });
  props.setProperty('seen', JSON.stringify(seen));
  props.setProperty('unread', JSON.stringify(unread));
  console.log(added + ' new transactions, ' + timed + ' times filled in, ' + unread.length + ' unreadable bank emails (30 days), backfill: ' + props.getProperty('backfill'));
}

/** Every email transaction Money already has (deleted ones too), as id → time ('' if none yet). */
function knownTxns() {
  const known = {};
  for (let off = 0; ; off += 1000) {
    const r = UrlFetchApp.fetch(SUPA_URL + '/rest/v1/rpc/money_sync?order=updated_at,id&limit=1000&offset=' + off, {
      method: 'post', contentType: 'application/json', headers: { apikey: SUPA_KEY },
      payload: JSON.stringify({ p_space: CODE, p_since: null, p_upserts: [] }) });
    const page = JSON.parse(r.getContentText());
    page.forEach(x => { if (x.id.indexOf('gm:') === 0) known[x.id] = (x.data && x.data.time) || ''; });
    if (page.length < 1000) return known;
  }
}

/** Turns one bank email into {date, amt, payee, acct, via, type}, or null if it isn't a completed debit or credit. */
function parseAlert(body, subject, when) {
  const t = parseDebit(body, subject, when) || parseCredit(body, subject, when);
  if (t) t.type = t.type || 'debit';
  return t;
}
function parseDebit(body, subject, when) {
  const s = String(body).replace(/\s+/g, ' ');
  const num = x => parseFloat(String(x).replace(/,/g, ''));
  const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  const ymd = (d, m, y) => (String(y).length === 2 ? '20' + y : y) + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  const fallbackDate = () => Utilities.formatDate(when, 'Asia/Kolkata', 'yyyy-MM-dd');
  let m;
  // HDFC UPI: Rs.731.00 is debited from your account ending 6407 towards VPA xx@hdfcbank (BLINKIT) on 18-12-26.
  if ((m = s.match(/Rs\.?\s?([\d,]+(?:\.\d+)?) is debited from your account ending (\d{4}) towards VPA (\S+) \(([^)]*)\) on (\d{2})-(\d{2})-(\d{2,4})/i)))
    return { amt: num(m[1]), acct: 'HDFC ' + m[2], via: 'UPI', payee: (m[4] || m[3]).trim(), vpa: m[3], date: ymd(m[5], m[6], m[7]) };
  // HDFC UPI (other wording): Rs.89.00 has been debited from account 6407 to VPA kajay@okhdfcbank ANUSHKA SONKAR on 06-05-26.
  //                           Rs.45000.00 has been debited from account 6407 to account *0881 on 30-11-26.
  if ((m = s.match(/Rs\.?\s?([\d,]+(?:\.\d+)?) has been debited from account (\d{4}) to (?:VPA (\S+) (.+?)|account (\S+)) on (\d{2})-(\d{2})-(\d{2,4})/i)))
    return { amt: num(m[1]), acct: 'HDFC ' + m[2], via: 'UPI', payee: m[4] ? m[4].trim() : 'Bank account ' + m[5].replace(/\*+/, '*'), vpa: m[3] || '', date: ymd(m[6], m[7], m[8]) };
  // HDFC credit card: Rs. 1303.00 has been debited from your HDFC Bank Credit Card ending 8056 towards ASSPL on 12 Dec, 2026
  if ((m = s.match(/Rs\.?\s?([\d,]+(?:\.\d+)?) (?:has been|is) (?:debited|spent) (?:from|on) your HDFC Bank Credit Card ending (\d{4}) (?:towards|at) (.+?) on (\d{1,2}) (\w{3})\w*,? (\d{4})/i)))
    return { amt: num(m[1]), acct: 'HDFC Card ' + m[2], via: 'Card', payee: m[3].trim(), date: ymd(m[4], MON[m[5].toLowerCase()], m[6]) };
  // ICICI credit card: Your ICICI Bank Credit Card XX1004 has been used for a transaction of INR 2503.00 on Dec 12, 2026 at 03:50:06. Info: AMAZON PAY IN E COMMERCE.
  if ((m = s.match(/ICICI Bank Credit Card (XX\d+) has been used for a transaction of (?:INR|Rs\.?) ?([\d,]+(?:\.\d+)?) on (\w{3})\w* (\d{1,2}),? (\d{4})(?: at [\d:]+)?\. Info: (.+?)\. (?:The Available|Available|If)/i)))
    return { amt: num(m[2]), acct: 'ICICI Card ' + m[1].slice(2), via: 'Card', payee: m[6].trim(), date: ymd(m[4], MON[m[3].toLowerCase()], m[5]) };
  // Axis (new style): Amount Debited: INR 127.00 Account Number: XX0426 Date & Time: 19-11-26, ... Transaction Info: UPI/P2A/…/NAME
  if ((m = s.match(/Amount Debited: INR ([\d,]+(?:\.\d+)?) Account Number: (XX\d+) Date & Time: (\d{2})-(\d{2})-(\d{2,4}),.{0,30}?Transaction Info: (.+?) (?:If this|To block|Always open)/i)))
    return { amt: num(m[1]), acct: 'Axis ' + m[2].slice(2), via: axisVia(m[6]), payee: axisPayee(m[6]), info: m[6].trim(), date: ymd(m[3], m[4], m[5]) };
  // Axis (old style): A/c no. XX0426 has been debited with INR 292.00 on 09-12-2026 12:33:08 IST by APY/501107311831/919010089.
  if ((m = s.match(/A\/c no\. (XX\d+) has been debited with INR ([\d,]+(?:\.\d+)?) on (\d{2})-(\d{2})-(\d{4})[^b]*by (.+?)\. /i)))
    return { amt: num(m[2]), acct: 'Axis ' + m[1].slice(2), via: axisVia(m[6]), payee: axisPayee(m[6]), info: m[6].trim(), date: ymd(m[3], m[4], m[5]) };
  // Anything else that clearly reports a completed debit: keep it, flagged for a check in the app.
  if (!/will be debited|upcoming|reminder|due/i.test(s) &&
      (m = s.match(/(?:Rs\.?|INR|₹)\s?([\d,]+(?:\.\d+)?)\s+(?:is|has been|was)\s+(?:debited|spent)/i)))
    return { amt: num(m[1]), acct: /axis/i.test(String(subject)) ? 'Axis' : /icici/i.test(String(subject)) ? 'ICICI' : 'HDFC', via: 'Bank', payee: 'Check: ' + String(subject).slice(0, 60), date: fallbackDate(), check: true };
  return null;
}
function parseCredit(body, subject, when) {
  const s = String(body).replace(/\s+/g, ' ');
  if (/credited to your [^.]{0,40}credit card|credit card (?:ending|no\.?|xx)[^.]{0,60}credited/i.test(s)) return null;   // card bill payments received: already counted as "Card bill"
  const num = x => parseFloat(String(x).replace(/,/g, ''));
  const ymd = (d, m, y) => (String(y).length === 2 ? '20' + y : y) + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  let m;
  // HDFC: Rs.50000.00 has been successfully credited to your HDFC Bank account ending in 6407. Transaction Details: a. Date: 30-10-26 b. Sender: NAME (VPA: …)
  if ((m = s.match(/Rs\.?\s?([\d,]+(?:\.\d+)?) has been (?:successfully )?credited to your HDFC Bank account ending in (\d{4})\. Transaction Details: a\. Date: (\d{2})-(\d{2})-(\d{2,4}) b\. (?:Sender|Remitter|From)?:? ?(.+?)(?: \(| c\. |$)/i)))
    return { type: 'credit', amt: num(m[1]), acct: 'HDFC ' + m[2], via: 'UPI', payee: m[6].trim(), date: ymd(m[3], m[4], m[5]) };
  // HDFC (older wording): Rs. 30000.00 is successfully credited to your account **6407 by VPA x@okaxis RAMA SUSHIL on 05-05-26.
  if ((m = s.match(/Rs\.?\s?([\d,]+(?:\.\d+)?) (?:is|has been) (?:successfully )?credited to your account \*+(\d{4}) by (?:VPA (\S+) (.+?)|(.+?)) on (\d{2})-(\d{2})-(\d{2,4})/i)))
    return { type: 'credit', amt: num(m[1]), acct: 'HDFC ' + m[2], via: m[3] ? 'UPI' : 'Bank', payee: (m[4] || m[5]).trim(), vpa: m[3] || '', date: ymd(m[6], m[7], m[8]) };
  // Axis: Amount Credited: INR 40000.00 Account Number: XX0426 Date & Time: 30-11-26, … Transaction Info: UPI/P2A/…/KANHA JO/SBIN/…
  if ((m = s.match(/Amount Credited: INR ([\d,]+(?:\.\d+)?) Account Number: (XX\d+) Date & Time: (\d{2})-(\d{2})-(\d{2,4}),.{0,30}?Transaction Info: (.+?) (?:Feel free|If this|Always open)/i)))
    return { type: 'credit', amt: num(m[1]), acct: 'Axis ' + m[2].slice(2), via: axisVia(m[6]), payee: axisPayee(m[6]), info: m[6].trim(), date: ymd(m[3], m[4], m[5]) };
  // Other completed credits: keep, flagged for a check.
  if (!/will be credited|upcoming|reward|points/i.test(s) && (m = s.match(/(?:Rs\.?|INR|₹)\s?([\d,]+(?:\.\d+)?)\s+(?:is|has been|was)\s+(?:successfully\s+)?credited/i)))
    return { type: 'credit', amt: num(m[1]), acct: /axis/i.test(String(subject)) ? 'Axis' : 'HDFC', via: 'Bank', payee: 'Check: ' + String(subject).slice(0, 60), date: Utilities.formatDate(when, 'Asia/Kolkata', 'yyyy-MM-dd'), check: true };
  return null;
}
function axisVia(info) { return /^UPI/i.test(info) ? 'UPI' : /^(NEFT|IMPS|RTGS)/i.test(info) ? 'Bank' : /^(POS|ECOM)/i.test(info) ? 'Card' : 'Bank'; }
function axisPayee(info) {
  const parts = String(info).split('/').map(x => x.trim()).filter(Boolean);
  if (/^UPI$/i.test(parts[0]) && parts[3] && /[a-z]{2}/i.test(parts[3])) return parts[3];
  const named = parts.filter(p => /[a-z]{2}/i.test(p) && !/^(UPI|P2A|P2M|IMPS|NEFT|RTGS|POS|ECOM|MB|IB)$/i.test(p));
  return (named.length ? named[named.length - 1] : parts[0] || info).trim();
}
