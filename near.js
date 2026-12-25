// SWTR near-support check — GitHub Actions
// Reads the candidates in candidates.json ("top"), gets one live Finnhub quote
// per ticker and pushes the names trading just above support. Writes near.json.
//
// Env: FINNHUB_KEY, EXPO_PUSH_TOKEN (GitHub Secrets), THRESHOLD (percent, default 3)

const fs = require('fs');
const { postExpo } = require('./scan.js');

const CALL_GAP_MS   = 1300;   // ~46 calls/min, under the 50/min cap
const MIN_HIT_RATE  = 60;     // replay hit rate floor, same as the app's Discover verdict
const COOLDOWN_DAYS = 3;      // no repeat push for a ticker within this many days
const DAY_MS        = 24 * 60 * 60 * 1000;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function readJson(path, fallback) {
  try { return JSON.parse(fs.readFileSync(path, 'utf8')); } catch { return fallback; }
}

async function fetchPrice(ticker, key) {
  const url = `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(ticker)}&token=${key}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const d = await res.json();
  if (!d || !(d.c > 0)) throw new Error('no price');
  return d.c;
}

// Whole UTC days, so a run starting a few minutes early or late doesn't matter.
function daysBetween(iso, now) {
  return Math.floor(now.getTime() / DAY_MS) - Math.floor(Date.parse(iso) / DAY_MS);
}

async function main() {
  const KEY = process.env.FINNHUB_KEY;
  if (!KEY) throw new Error('FINNHUB_KEY env var not set');
  const threshold = process.env.THRESHOLD ? Number(process.env.THRESHOLD) : 3;
  if (!(threshold >= 0)) throw new Error(`Bad THRESHOLD: ${process.env.THRESHOLD}`);

  const feed = JSON.parse(fs.readFileSync('candidates.json', 'utf8')).top || [];
  const top = feed.filter(c => !(c.replayHitRate < MIN_HIT_RATE));
  if (top.length < feed.length) console.log(`Skipping ${feed.length - top.length} with a replay hit rate under ${MIN_HIT_RATE}%`);
  const now = new Date();

  // Drop expired entries so the map stays small.
  const lastNotified = {};
  for (const [t, iso] of Object.entries(readJson('near.json', {}).lastNotified || {})) {
    if (daysBetween(iso, now) < COOLDOWN_DAYS) lastNotified[t] = iso;
  }

  const near = [], toNotify = [];
  let quoted = 0;
  for (let i = 0; i < top.length; i++) {
    const { ticker, support, resistance } = top[i];
    if (i > 0) await sleep(CALL_GAP_MS);
    try {
      const price = await fetchPrice(ticker, KEY);
      quoted++;
      const dist = (price - support) / support * 100;
      const hit = dist >= 0 && dist <= threshold && price <= resistance;
      console.log(`${ticker} $${price} · ${dist.toFixed(1)}% from support $${support}${hit ? ' · NEAR' : ''}`);
      if (!hit) continue;
      near.push({ ticker, price, distancePct: +dist.toFixed(1) });
      if (lastNotified[ticker]) console.log(`  already notified ${lastNotified[ticker]}`);
      else toNotify.push({ ticker, price, support, dist });
    } catch (e) {
      console.log(`${ticker} quote failed: ${e.message}`);
    }
  }
  // One bad quote is fine; none at all means a bad key or an outage.
  if (top.length && !quoted) throw new Error('Every quote failed');

  const token = process.env.EXPO_PUSH_TOKEN;
  if (!token) console.log('No EXPO_PUSH_TOKEN set — skipping push.');
  else if (toNotify.length) {
    try {
      const res = await postExpo(toNotify.map(n => ({
        to: token,
        title: `SWTR — ${n.ticker} near support`,
        body: `${n.ticker} $${+n.price.toFixed(2)} is ${n.dist.toFixed(1)}% above support $${n.support} - open Discover`,
        sound: 'default', priority: 'high',
        data: { type: 'near_support', ticker: n.ticker },
      })));
      // Expo returns one ticket per message, in order; only accepted ones start the cooldown.
      toNotify.forEach((n, i) => {
        if (res.data?.[i]?.status === 'ok') lastNotified[n.ticker] = now.toISOString();
      });
    } catch (e) {
      console.log(`Push failed: ${e.message}`);
    }
  }

  fs.writeFileSync('near.json', JSON.stringify({ at: now.toISOString(), near, lastNotified }, null, 2));
  console.log(`Wrote near.json — ${near.length} near support (${quoted}/${top.length} quoted, threshold ${threshold}%).`);
}

main().catch(e => { console.error(e); process.exit(1); });
