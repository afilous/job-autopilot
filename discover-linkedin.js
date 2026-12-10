/**
 * Job Autopilot — LinkedIn discovery
 *
 * Searches LinkedIn's public (logged-out) job-search endpoint, the same one the
 * website uses for visitors who are not signed in. No account, no API key, no cost.
 *
 *   keywords x locations -> job cards (title, company, location, posted date, id)
 *   -> scored with lib/scoring.js -> inserted into `applications` as LinkedIn rows
 *
 * The rows are inserted with a REAL location (LinkedIn alert emails never had one)
 * and linkedin_job_id set. The database trigger classifies them, and
 * resolve-linkedin.js (every 6 hours) swaps in the employer's own posting link so
 * Tsenta can apply.
 *
 * Env: SUPABASE_URL, SUPABASE_ANON_KEY
 *      LINKEDIN_WINDOW=r86400   posted within: r86400 (24h), r604800 (week), r2592000 (month)
 *      LINKEDIN_PAGES=2         pages of 25 results per keyword+location
 *      DRY_RUN=true             print what would be inserted, write nothing
 *
 * Be polite: one request at a time with a pause between them, and the run stops
 * early if LinkedIn starts refusing (HTTP 429 / sign-in wall). LinkedIn is known to
 * throttle datacenter IPs (GitHub Actions included), so a blocked run is reported
 * loudly in the log and in run_log instead of failing quietly.
 */

const { createClient } = require('@supabase/supabase-js');
const { scoreJob } = require('./lib/scoring');
const { logRun } = require('./lib/runlog');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const WINDOW = process.env.LINKEDIN_WINDOW || 'r86400';
const PAGES = Math.max(1, Math.min(4, parseInt(process.env.LINKEDIN_PAGES || '2', 10)));
const DRY_RUN = process.env.DRY_RUN === 'true';

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function jitter(base) { return base + Math.floor(Math.random() * base); }

// ── What to search ────────────────────────────────────────────────────────────
// Titles Aaron said are good: strategy and operations, business operations,
// strategic initiatives, strategy, operations and strategy, chief of staff,
// special projects, GTM / revenue / sales ops (apply last).

const KEYWORDS = [
  'strategy and operations',
  'business operations manager',
  'strategic operations',
  'strategic initiatives',
  'strategy manager',
  'operations and strategy',
  'chief of staff',
  'special projects',
  'bizops',
  'business strategy',
  'corporate strategy',
  'founders office',
  'GTM operations',
  'GTM strategy',
  'revenue operations manager',
  'sales operations manager',
  'program manager strategy operations',
  'partner operations',
];

// f_WT: 1 on-site, 2 remote, 3 hybrid. Bay Area: any work type. US-wide: remote only.
const LOCATIONS = [
  { label: 'Bay Area', location: 'San Francisco Bay Area', f_WT: '' },
  { label: 'Remote US', location: 'United States', f_WT: '2' },
];

// ── Fetch ─────────────────────────────────────────────────────────────────────

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml',
  'Accept-Language': 'en-US,en;q=0.9',
};

let blocked = 0; // consecutive refusals

async function fetchPage(keywords, loc, start) {
  const params = new URLSearchParams({
    keywords, location: loc.location, f_TPR: WINDOW, start: String(start), sortBy: 'DD',
  });
  if (loc.f_WT) params.set('f_WT', loc.f_WT);
  const url = `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?${params}`;

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(20000) });
      if (res.status === 429 || res.status === 999 || res.status === 403) {
        log(`   ⚠ LinkedIn answered ${res.status} (attempt ${attempt}/3)`);
        await sleep(jitter(8000) * attempt);
        continue;
      }
      if (res.status === 400) return { html: '', done: true }; // past the last page
      if (!res.ok) { log(`   ⚠ LinkedIn HTTP ${res.status}`); return { html: '', done: true }; }
      const html = await res.text();
      if (/authwall|sign in to view|uas\/login/i.test(html) && !/base-search-card|job-search-card/.test(html)) {
        log('   ⚠ LinkedIn returned a sign-in wall');
        await sleep(jitter(8000) * attempt);
        continue;
      }
      blocked = 0;
      return { html, done: false };
    } catch (e) {
      log(`   ⚠ request failed: ${e.message} (attempt ${attempt}/3)`);
      await sleep(jitter(3000));
    }
  }
  blocked++;
  return { html: '', done: true, failed: true };
}

// ── Parse ─────────────────────────────────────────────────────────────────────

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&#x27;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ').trim();
}
function stripTags(s) { return decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')); }

// Returns [{ id, title, company, location, posted, url }]
function parseCards(html) {
  const out = [];
  const chunks = String(html || '').split(/<li[\s>]/i).slice(1);
  for (const chunk of chunks) {
    if (!/base-search-card|job-search-card|jobPosting/.test(chunk)) continue;

    const idMatch = chunk.match(/urn:li:jobPosting:(\d+)/)
      || chunk.match(/\/jobs\/view\/[^"?\s]*?-(\d{6,})/)
      || chunk.match(/\/jobs\/view\/(\d{6,})/);
    if (!idMatch) continue;
    const id = idMatch[1];

    const title = stripTags((chunk.match(/base-search-card__title[^>]*>([\s\S]*?)<\/h3>/i) || [])[1]
      || (chunk.match(/class="sr-only"[^>]*>([\s\S]*?)<\/span>/i) || [])[1] || '');
    const company = stripTags((chunk.match(/base-search-card__subtitle[^>]*>([\s\S]*?)<\/h4>/i) || [])[1] || '');
    const location = stripTags((chunk.match(/job-search-card__location[^>]*>([\s\S]*?)<\/span>/i) || [])[1] || '');
    const posted = (chunk.match(/<time[^>]*datetime="([^"]+)"/i) || [])[1] || null;

    if (!title || !company) continue;
    out.push({ id, title, company, location, posted, url: `https://www.linkedin.com/jobs/view/${id}` });
  }
  return out;
}

// ── Same job, many rows: dedupe by company + title ────────────────────────────

function normCompany(c) {
  return String(c || '').toLowerCase()
    .replace(/&amp;/g, '&')
    .replace(/\b(inc|llc|corp|corporation|co|ltd|limited|usa|us|holdings)\b\.?/g, '')
    .replace(/[^a-z0-9]/g, '');
}
function normTitle(t) { return String(t || '').toLowerCase().replace(/&amp;/g, '&').replace(/[^a-z0-9&]/g, ''); }
function jobKey(j) { return `${normCompany(j.company)}|${normTitle(j.job_title)}`; }

async function dropKnown(supabase, jobs) {
  if (!jobs.length) return jobs;
  const titles = [...new Set(jobs.map(j => j.job_title))];
  const known = new Set();
  for (let i = 0; i < titles.length; i += 100) {
    const { data, error } = await supabase.from('applications').select('company, job_title')
      .in('job_title', titles.slice(i, i + 100));
    if (error) { log(`  ⚠ company/title lookup failed: ${error.message}`); return jobs; }
    for (const r of data || []) known.add(jobKey(r));
  }
  const kept = jobs.filter(j => !known.has(jobKey(j)));
  log(`   Dropped ${jobs.length - kept.length} jobs already in the database`);
  return kept;
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  log(`🚀 LinkedIn discovery: ${KEYWORDS.length} keywords x ${LOCATIONS.length} locations x ${PAGES} page(s), window ${WINDOW}${DRY_RUN ? ' (DRY RUN)' : ''}`);

  const found = new Map(); // linkedin id -> job
  let requests = 0, cards = 0, stoppedEarly = false;

  outer:
  for (const loc of LOCATIONS) {
    for (const kw of KEYWORDS) {
      for (let p = 0; p < PAGES; p++) {
        if (blocked >= 3) { stoppedEarly = true; break outer; }
        const { html, done, failed } = await fetchPage(kw, loc, p * 25);
        requests++;
        const list = parseCards(html);
        cards += list.length;
        for (const c of list) {
          if (found.has(c.id)) continue;
          // The remote search returns a bare "United States"; tag it so scoring and the
          // database classifier see it as remote instead of an unknown location.
          const location = (loc.f_WT === '2' && !/remote/i.test(c.location)) ? `${c.location} (Remote)` : c.location;
          found.set(c.id, {
            linkedin_job_id: c.id, job_title: c.title, company: c.company, location,
            url: c.url, posted: c.posted,
          });
        }
        if (failed || done || list.length < 20) break; // short page = no more results
        await sleep(jitter(2500));
      }
      await sleep(jitter(2500));
    }
  }

  log(`🔎 ${requests} requests, ${cards} cards, ${found.size} unique LinkedIn jobs${stoppedEarly ? ' (STOPPED EARLY: LinkedIn kept refusing)' : ''}`);
  if (requests > 0 && cards === 0) {
    log('❌ Zero cards parsed. LinkedIn is blocking this runner or the page markup changed.');
  }

  // Score with the shared engine; location is real here.
  const scored = [];
  for (const j of found.values()) {
    const score = scoreJob({ title: j.job_title, department: '', description: '', location: j.location, company: j.company }, { strict: true });
    if (score > 0) scored.push({ ...j, match_score: score });
  }
  log(`📊 ${scored.length} of ${found.size} pass scoring (>=75 queued, below archived)`);

  // one row per company+title, then drop anything already known
  const byKey = new Map();
  for (const j of scored) {
    const k = jobKey(j);
    if (!byKey.has(k) || j.match_score > byKey.get(k).match_score) byKey.set(k, j);
  }
  const fresh = await dropKnown(supabase, [...byKey.values()]);
  const toQueue = fresh.filter(j => j.match_score >= 75);
  const toArchive = fresh.filter(j => j.match_score < 75);
  log(`🆕 ${fresh.length} new: ${toQueue.length} to queue, ${toArchive.length} to archive`);

  if (DRY_RUN) {
    for (const j of toQueue.slice(0, 80)) log(`   would queue: ${j.company} | ${j.job_title} | ${j.location} | score ${j.match_score}`);
    return;
  }

  const row = (j, status) => ({
    job_title: j.job_title, company: j.company, ats_type: 'unknown', external_id: j.url, url: j.url,
    location: j.location || '', status, match_score: j.match_score, source: 'linkedin-search',
    linkedin_job_id: j.linkedin_job_id,
  });

  let inserted = 0, archived = 0;
  if (toQueue.length) {
    const { data, error } = await supabase.from('applications')
      .upsert(toQueue.map(j => row(j, 'queued')), { onConflict: 'url', ignoreDuplicates: true }).select();
    if (error) log(`  ❌ Insert error (queue): ${error.message}`); else inserted = (data || []).length;
  }
  if (toArchive.length) {
    const { data, error } = await supabase.from('applications')
      .upsert(toArchive.map(j => row(j, 'archived')), { onConflict: 'url', ignoreDuplicates: true }).select();
    if (error) log(`  ❌ Insert error (archive): ${error.message}`); else archived = (data || []).length;
  }
  log(`✅ Inserted ${inserted} queued, archived ${archived}`);

  const notes = `${requests} requests, ${cards} cards, ${found.size} unique` + (stoppedEarly ? ', STOPPED EARLY (LinkedIn refusing)' : '') + (cards === 0 && requests > 0 ? ', ZERO CARDS (blocked or markup changed)' : '');
  await logRun(supabase, 'discover-linkedin', { found: found.size, inserted, archived, errors: (stoppedEarly || (cards === 0 && requests > 0)) ? 1 : 0, notes });
}

module.exports = { parseCards, decodeEntities };

if (require.main === module) {
  main().catch(async err => {
    log(`💥 Fatal: ${err.message}`);
    try { await logRun(createClient(SUPABASE_URL, SUPABASE_ANON_KEY), 'discover-linkedin', { errors: 1, notes: err.message }); } catch (_) {}
    process.exit(1);
  });
}
