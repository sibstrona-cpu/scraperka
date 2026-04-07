'use strict';

/**
 * Contact Enricher — agresywne wyszukiwanie email i telefon
 *
 * Dla każdego leada bez pełnego kontaktu, przeszukuje:
 *   1. KRS pełny odpis (api-krs.ms.gov.pl)
 *   2. DuckDuckGo web search (lenient, no captcha)
 *   3. Panorama Firm (detail pages)
 *   4. PKT.pl (detail pages)
 *   5. Strona firmy (kontakt / about page)
 *   6. rejestr.io (detail page)
 *   7. aleo.com (company page)
 *   8. Bing search (backup)
 *
 * Zatrzymuje się wcześnie gdy znajdzie i telefon i email.
 * Rate limiting: random delays 1-3s między requestami.
 * Concurrency: 3 leady równolegle, źródła per lead — sekwencyjnie.
 */

const axios = require('axios');
const cheerio = require('cheerio');
const logger = require('../logger');

const CONCURRENCY = 3;
const MIN_DELAY = 1000;
const MAX_DELAY = 2800;
const REQUEST_TIMEOUT = 10000;
const MAX_LEADS_TO_ENRICH = 150;

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36 Edg/123.0.0.0',
];

function randomUA() { return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)]; }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function randomDelay() { return sleep(MIN_DELAY + Math.random() * (MAX_DELAY - MIN_DELAY)); }

function headers(accept = 'text/html') {
  return {
    'User-Agent': randomUA(),
    'Accept': accept,
    'Accept-Language': 'pl-PL,pl;q=0.9,en;q=0.5',
    'DNT': '1',
    'Connection': 'keep-alive',
    'Upgrade-Insecure-Requests': '1',
  };
}

// ── Phone extraction — Polish phone numbers ─────────────────────────────────
function extractPhones(text) {
  const str = String(text || '');
  const phones = new Set();

  // Pattern: +48 XXX XXX XXX or XXX-XXX-XXX or XXX XXX XXX (9+ digits)
  const patterns = [
    /(?:\+48[\s.\-]?)?(\d{3})[\s.\-](\d{3})[\s.\-](\d{3})/g,
    /(?:\+48[\s.\-]?)?(\d{2})[\s.\-](\d{3})[\s.\-](\d{2})[\s.\-](\d{2})/g,
    /(?:telefon|phone|tel|mob|fax)[.:\s]*(?:\+48[\s.\-]?)?\d[\d\s.\-]{7,14}/gi,
    /\+48\s?\d{9}/g,
  ];

  for (const pat of patterns) {
    let m;
    while ((m = pat.exec(str)) !== null) {
      let phone = m[0]
        .replace(/^(?:telefon|phone|tel|mob|fax)[.:\s]*/i, '')
        .replace(/[\s.\-]+/g, '')
        .replace(/[()]/g, '');
      if (!phone.startsWith('+') && phone.length === 9) phone = '+48' + phone;
      const digits = phone.replace(/\D/g, '');
      if (digits.length >= 9 && digits.length <= 13) {
        // Filter junk: all same digit, all zeros, test numbers
        if (/^(\d)\1+$/.test(digits.slice(-9))) continue;
        if (/^0+$/.test(digits)) continue;
        if (digits.endsWith('123456789')) continue;
        if (digits.endsWith('000000000')) continue;
        phones.add(phone);
      }
    }
  }

  // Deduplicate by digit content
  const seen = new Set();
  return [...phones].filter(p => {
    const digits = p.replace(/\D/g, '').slice(-9);
    if (seen.has(digits)) return false;
    seen.add(digits);
    return true;
  }).slice(0, 5);
}

// ── Email extraction ────────────────────────────────────────────────────────
function extractEmails(text) {
  const str = String(text || '');
  const pattern = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
  const emails = new Set();
  let m;
  while ((m = pattern.exec(str)) !== null) {
    const email = m[0].toLowerCase().replace(/\.+$/, '');
    // Filter junk
    if (
      email.includes('example.') || email.startsWith('test@') ||
      email.includes('noreply') || email.includes('no-reply') ||
      email.includes('wixpress') || email.includes('sentry.') ||
      email.includes('cloudflare') || email.includes('webpack') ||
      email.includes('eslint') || email.includes('prettier') ||
      email.endsWith('.png') || email.endsWith('.jpg') ||
      email.endsWith('.gif') || email.endsWith('.svg') ||
      email.includes('support@google') || email.includes('abuse@') ||
      email.includes('admin@example') || email.includes('user@') ||
      email.includes('privacy@') || email.includes('postmaster@') ||
      email.includes('@sentry') || email.includes('cookie') ||
      email.length > 60
    ) continue;
    emails.add(email);
  }
  return [...emails].slice(0, 5);
}

// ── Safe HTTP GET ────────────────────────────────────────────────────────────
async function safeGet(url, opts = {}) {
  return axios.get(url, {
    headers: headers(opts.accept || 'text/html'),
    timeout: opts.timeout || REQUEST_TIMEOUT,
    maxRedirects: 3,
    validateStatus: s => s < 400,
    ...opts,
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// SOURCES
// ═══════════════════════════════════════════════════════════════════════════════

// ── 1. KRS pełny odpis ──────────────────────────────────────────────────────
async function fromKrsDetail(lead) {
  const result = { phones: [], emails: [], regDate: '' };
  if (!lead.krs) return result;

  try {
    await randomDelay();
    const res = await safeGet(
      `https://api-krs.ms.gov.pl/api/krs/OdsijPodmiot/${lead.krs}`,
      { accept: 'application/json' }
    );
    const data = res.data?.odppisPelny?.dane || res.data?.dane || res.data || {};

    if (data.adresStronyInternetowej) lead.website = data.adresStronyInternetowej;
    if (data.adresEmail || data.email) {
      result.emails.push(String(data.adresEmail || data.email).toLowerCase());
    }
    if (data.numerTelefonu || data.telefon) {
      result.phones.push(...extractPhones(data.numerTelefonu || data.telefon));
    }
    if (data.dataWpisuDoRejestru) result.regDate = data.dataWpisuDoRejestru;

    // Check wspólnicy / reprezentacja for more data
    const repr = data.reprezentacja?.sklad || [];
    for (const r of repr) {
      if (r.email) result.emails.push(String(r.email).toLowerCase());
    }
  } catch (err) {
    logger.debug(`[Enricher/KRS] ${lead.name}: ${err.message}`);
  }

  return result;
}

// ── 2. DuckDuckGo web search ─────────────────────────────────────────────────
async function fromDuckDuckGo(companyName, city) {
  const result = { phones: [], emails: [], snippets: [] };

  try {
    const query = `"${companyName}" ${city || ''} telefon email kontakt`.trim();
    await randomDelay();

    const res = await safeGet('https://html.duckduckgo.com/html/', {
      params: { q: query },
      headers: {
        ...headers(),
        'Referer': 'https://duckduckgo.com/',
      },
    });

    const $ = cheerio.load(res.data);

    // Extract from result snippets
    $('.result__snippet, .result__body').each((_, el) => {
      const text = $(el).text().trim();
      result.phones.push(...extractPhones(text));
      result.emails.push(...extractEmails(text));
      if (text.length > 30) result.snippets.push(text.slice(0, 300));
    });

    // Extract from result titles and URLs
    $('.result__title, .result__url').each((_, el) => {
      const text = $(el).text().trim();
      result.phones.push(...extractPhones(text));
      result.emails.push(...extractEmails(text));
    });

    // Also check the entire page
    const pageText = $('body').text();
    result.phones.push(...extractPhones(pageText));
    result.emails.push(...extractEmails(pageText));

  } catch (err) {
    logger.debug(`[Enricher/DDG] ${companyName}: ${err.message}`);
  }

  return result;
}

// ── 3. Panorama Firm — search + detail page ──────────────────────────────────
async function fromPanoramaFirm(companyName, city) {
  const result = { phones: [], emails: [] };

  try {
    const q = encodeURIComponent(`${companyName} ${city || ''}`.trim());
    await randomDelay();

    const searchRes = await safeGet(`https://panoramafirm.pl/szukaj?k=${q}`);
    const $ = cheerio.load(searchRes.data);

    // Get first matching company link
    const links = [];
    $('a.company-name, h2 a, .listing-title a, a[href*="/firma/"]').each((_, el) => {
      const href = $(el).attr('href');
      if (href && href.includes('/firma/') || href?.match(/panoramafirm\.pl\/.+\/.+/)) {
        links.push(href.startsWith('http') ? href : `https://panoramafirm.pl${href}`);
      }
    });

    // Extract from search results page
    const searchText = $('body').text();
    result.phones.push(...extractPhones(searchText));
    result.emails.push(...extractEmails(searchText));

    // Visit first detail page
    if (links.length > 0) {
      try {
        await randomDelay();
        const detailRes = await safeGet(links[0]);
        const $d = cheerio.load(detailRes.data);
        const detailText = $d('body').text();

        result.phones.push(...extractPhones(detailText));
        result.emails.push(...extractEmails(detailText));

        // Specific selectors
        $d('[itemprop="telephone"], .phone-number, .company-phone, .tel-number').each((_, el) => {
          result.phones.push(...extractPhones($d(el).text()));
        });
        $d('[itemprop="email"], a[href^="mailto:"]').each((_, el) => {
          const mailto = $d(el).attr('href');
          if (mailto?.startsWith('mailto:')) {
            result.emails.push(mailto.replace('mailto:', '').split('?')[0].toLowerCase());
          } else {
            result.emails.push(...extractEmails($d(el).text()));
          }
        });
      } catch {}
    }
  } catch (err) {
    logger.debug(`[Enricher/PanoramaFirm] ${companyName}: ${err.message}`);
  }

  return result;
}

// ── 4. PKT.pl ────────────────────────────────────────────────────────────────
async function fromPKT(companyName, city) {
  const result = { phones: [], emails: [] };

  try {
    const q = encodeURIComponent(companyName);
    const c = encodeURIComponent(city || 'polska');
    await randomDelay();

    const res = await safeGet(`https://www.pkt.pl/szukaj/${q}/${c}`);
    const $ = cheerio.load(res.data);
    const text = $('body').text();

    result.phones.push(...extractPhones(text));
    result.emails.push(...extractEmails(text));

    // Try first detail link
    const link = $('a.company-link, .result-title a, h2 a, h3 a').first().attr('href');
    if (link) {
      try {
        const fullUrl = link.startsWith('http') ? link : `https://www.pkt.pl${link}`;
        await randomDelay();
        const detail = await safeGet(fullUrl);
        const $d = cheerio.load(detail.data);
        result.phones.push(...extractPhones($d('body').text()));
        result.emails.push(...extractEmails($d('body').text()));

        $d('a[href^="tel:"]').each((_, el) => {
          result.phones.push(...extractPhones($d(el).attr('href').replace('tel:', '')));
        });
        $d('a[href^="mailto:"]').each((_, el) => {
          const email = $d(el).attr('href').replace('mailto:', '').split('?')[0].toLowerCase();
          if (email.includes('@')) result.emails.push(email);
        });
      } catch {}
    }
  } catch (err) {
    logger.debug(`[Enricher/PKT] ${companyName}: ${err.message}`);
  }

  return result;
}

// ── 5. Company website scraping ──────────────────────────────────────────────
async function fromCompanyWebsite(url) {
  const result = { phones: [], emails: [] };
  if (!url) return result;

  try {
    const fullUrl = url.startsWith('http') ? url : `https://${url}`;
    await randomDelay();

    const res = await safeGet(fullUrl, { timeout: 8000 });
    const $ = cheerio.load(res.data);
    const mainText = $('body').text();

    result.phones.push(...extractPhones(mainText));
    result.emails.push(...extractEmails(mainText));

    // mailto: and tel: links
    $('a[href^="mailto:"]').each((_, el) => {
      const email = $(el).attr('href').replace('mailto:', '').split('?')[0].trim().toLowerCase();
      if (email.includes('@')) result.emails.push(email);
    });
    $('a[href^="tel:"]').each((_, el) => {
      result.phones.push(...extractPhones($(el).attr('href').replace('tel:', '')));
    });

    // Try /kontakt, /contact, /about pages
    const contactPaths = [];
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href') || '';
      if (/\/(kontakt|contact|about|o-nas|kontakty)\/?$/i.test(href)) {
        contactPaths.push(href);
      }
    });

    for (const cp of [...new Set(contactPaths)].slice(0, 2)) {
      try {
        const kontaktUrl = cp.startsWith('http') ? cp : new URL(cp, fullUrl).href;
        await randomDelay();
        const kontaktRes = await safeGet(kontaktUrl, { timeout: 6000 });
        const $k = cheerio.load(kontaktRes.data);

        result.phones.push(...extractPhones($k('body').text()));
        result.emails.push(...extractEmails($k('body').text()));

        $k('a[href^="mailto:"]').each((_, el) => {
          const email = $k(el).attr('href').replace('mailto:', '').split('?')[0].trim().toLowerCase();
          if (email.includes('@')) result.emails.push(email);
        });
        $k('a[href^="tel:"]').each((_, el) => {
          result.phones.push(...extractPhones($k(el).attr('href').replace('tel:', '')));
        });
      } catch {}
    }
  } catch (err) {
    logger.debug(`[Enricher/Website] ${url}: ${err.message}`);
  }

  return result;
}

// ── 6. rejestr.io detail page ────────────────────────────────────────────────
async function fromRejestrIO(lead) {
  const result = { phones: [], emails: [], regDate: '' };

  try {
    let url = null;
    if (lead.krs) url = `https://rejestr.io/krs/${lead.krs}`;
    else if (lead.nip) url = `https://rejestr.io/nip/${lead.nip}`;
    else return result;

    await randomDelay();
    const res = await safeGet(url);
    const $ = cheerio.load(res.data);
    const text = $('body').text();

    result.phones.push(...extractPhones(text));
    result.emails.push(...extractEmails(text));

    // Registration date
    const dateMatch = text.match(
      /data\s+(?:rejestracji|wpisu|założenia|rozpoczęcia)[:\s]*(\d{4}-\d{2}-\d{2}|\d{2}[./]\d{2}[./]\d{4})/i
    );
    if (dateMatch) {
      let d = dateMatch[1];
      // Normalize DD.MM.YYYY → YYYY-MM-DD
      if (d.includes('.') || d.includes('/')) {
        const parts = d.split(/[./]/);
        if (parts.length === 3 && parts[2].length === 4) d = `${parts[2]}-${parts[1]}-${parts[0]}`;
      }
      result.regDate = d;
    }
  } catch (err) {
    logger.debug(`[Enricher/rejestr.io] ${lead.name}: ${err.message}`);
  }

  return result;
}

// ── 7. aleo.com ──────────────────────────────────────────────────────────────
async function fromAleo(lead) {
  const result = { phones: [], emails: [] };

  try {
    // Search by company name
    const q = encodeURIComponent(lead.name);
    await randomDelay();

    const res = await safeGet(`https://aleo.com/pl/firmy?q=${q}`);
    const $ = cheerio.load(res.data);

    // Extract from search results
    result.phones.push(...extractPhones($('body').text()));
    result.emails.push(...extractEmails($('body').text()));

    // Try first detail link
    const link = $('a[href*="/pl/firma/"]').first().attr('href');
    if (link) {
      try {
        const fullUrl = link.startsWith('http') ? link : `https://aleo.com${link}`;
        await randomDelay();
        const detail = await safeGet(fullUrl);
        const $d = cheerio.load(detail.data);

        result.phones.push(...extractPhones($d('body').text()));
        result.emails.push(...extractEmails($d('body').text()));

        $d('a[href^="tel:"]').each((_, el) => {
          result.phones.push(...extractPhones($d(el).attr('href').replace('tel:', '')));
        });
        $d('a[href^="mailto:"]').each((_, el) => {
          const email = $d(el).attr('href').replace('mailto:', '').split('?')[0].toLowerCase();
          if (email.includes('@')) result.emails.push(email);
        });
      } catch {}
    }
  } catch (err) {
    logger.debug(`[Enricher/Aleo] ${lead.name}: ${err.message}`);
  }

  return result;
}

// ── 8. Bing search (backup) ──────────────────────────────────────────────────
async function fromBing(companyName, city) {
  const result = { phones: [], emails: [] };

  try {
    const q = encodeURIComponent(`"${companyName}" ${city || ''} telefon email kontakt`);
    await randomDelay();

    const res = await safeGet(`https://www.bing.com/search?q=${q}&setlang=pl&cc=PL`, {
      headers: { ...headers(), 'Referer': 'https://www.bing.com/' },
    });

    const $ = cheerio.load(res.data);
    const text = $('body').text();

    result.phones.push(...extractPhones(text));
    result.emails.push(...extractEmails(text));
  } catch (err) {
    logger.debug(`[Enricher/Bing] ${companyName}: ${err.message}`);
  }

  return result;
}

// ═══════════════════════════════════════════════════════════════════════════════
// ORCHESTRATOR — Enrich single lead (tiered approach)
// ═══════════════════════════════════════════════════════════════════════════════

async function enrichLead(lead) {
  const enriched = { ...lead };
  const allPhones = new Set();
  const allEmails = new Set();

  // Already complete? Skip
  if (lead.phone && lead.email) return enriched;

  // ── Tier 1: Official registries (fast, reliable) ──
  const [krsRes, rejestrRes] = await Promise.allSettled([
    fromKrsDetail(lead),
    fromRejestrIO(lead),
  ]);

  for (const r of [krsRes, rejestrRes]) {
    if (r.status !== 'fulfilled') continue;
    r.value.phones.forEach(p => allPhones.add(p));
    r.value.emails.forEach(e => allEmails.add(e));
    if (r.value.regDate && !enriched.reg_date) enriched.reg_date = r.value.regDate;
  }

  // Check if we're done
  if ((!enriched.phone && allPhones.size === 0) || (!enriched.email && allEmails.size === 0)) {
    // ── Tier 2: Business directories (moderate) ──
    const [panoramaRes, pktRes, aleoRes] = await Promise.allSettled([
      fromPanoramaFirm(lead.name, lead.city),
      fromPKT(lead.name, lead.city),
      fromAleo(lead),
    ]);

    for (const r of [panoramaRes, pktRes, aleoRes]) {
      if (r.status !== 'fulfilled') continue;
      r.value.phones.forEach(p => allPhones.add(p));
      r.value.emails.forEach(e => allEmails.add(e));
    }
  }

  // Still missing? Try web search
  if ((!enriched.phone && allPhones.size === 0) || (!enriched.email && allEmails.size === 0)) {
    // ── Tier 3: Web search (aggressive) ──
    const [ddgRes, bingRes] = await Promise.allSettled([
      fromDuckDuckGo(lead.name, lead.city),
      fromBing(lead.name, lead.city),
    ]);

    for (const r of [ddgRes, bingRes]) {
      if (r.status !== 'fulfilled') continue;
      r.value.phones.forEach(p => allPhones.add(p));
      r.value.emails.forEach(e => allEmails.add(e));
    }
  }

  // Try company website
  if (lead.website && ((!enriched.phone && allPhones.size === 0) || (!enriched.email && allEmails.size === 0))) {
    try {
      const webRes = await fromCompanyWebsite(lead.website);
      webRes.phones.forEach(p => allPhones.add(p));
      webRes.emails.forEach(e => allEmails.add(e));
    } catch {}
  }

  // Apply results
  const phones = [...allPhones];
  const emails = [...allEmails];

  if (!enriched.phone && phones.length > 0) enriched.phone = phones[0];
  if (!enriched.email && emails.length > 0) enriched.email = emails[0];

  // Store extra contacts for AI analysis
  if (phones.length > 1) enriched._extraPhones = phones.slice(1, 4);
  if (emails.length > 1) enriched._extraEmails = emails.slice(1, 4);

  return enriched;
}

// ═══════════════════════════════════════════════════════════════════════════════
// BATCH — Enrich all leads with concurrency limit
// ═══════════════════════════════════════════════════════════════════════════════

async function enrichLeads(leads, logFn = () => {}) {
  if (!leads.length) return leads;

  const needsWork = leads.filter(l => !l.phone || !l.email);
  const total = Math.min(leads.length, MAX_LEADS_TO_ENRICH);

  logFn(`🔍 Wzbogacanie kontaktów: ${needsWork.length}/${leads.length} firm bez pełnego kontaktu`);

  const results = [...leads];
  let foundContacts = 0;
  let processed = 0;

  // Process in batches of CONCURRENCY
  for (let i = 0; i < Math.min(results.length, MAX_LEADS_TO_ENRICH); i += CONCURRENCY) {
    const batchEnd = Math.min(i + CONCURRENCY, results.length, MAX_LEADS_TO_ENRICH);
    const batchPromises = [];

    for (let j = i; j < batchEnd; j++) {
      const lead = results[j];
      if (lead.phone && lead.email) {
        batchPromises.push(Promise.resolve(lead));
        continue;
      }

      batchPromises.push(
        enrichLead(lead).catch(err => {
          logger.warn(`[Enricher] Błąd: ${lead.name}: ${err.message}`);
          return lead;
        })
      );
    }

    const enrichedBatch = await Promise.all(batchPromises);

    for (let j = 0; j < enrichedBatch.length; j++) {
      const idx = i + j;
      const original = results[idx];
      const enriched = enrichedBatch[j];

      if ((enriched.phone && !original.phone) || (enriched.email && !original.email)) {
        foundContacts++;
      }
      results[idx] = enriched;
    }

    processed += enrichedBatch.length;

    if (processed % 6 === 0 || processed >= total) {
      logFn(`📞 Wzbogacanie: ${processed}/${total} firm (nowe kontakty: ${foundContacts})`);
    }
  }

  const phonesFound = results.filter(l => l.phone).length;
  const emailsFound = results.filter(l => l.email).length;

  logFn(`✅ Wzbogacanie zakończone: ${foundContacts} nowych kontaktów | Łącznie: ${phonesFound} telefonów, ${emailsFound} emaili`);

  return results;
}

module.exports = { enrichLeads, enrichLead, extractPhones, extractEmails };
