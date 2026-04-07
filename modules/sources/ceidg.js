'use strict';

/**
 * CEIDG v3.0 — Wyszukiwanie jednoosobowych działalności gospodarczych
 *
 * Źródła:
 *   A. Panorama Firm SEARCH — szukaj?k= (inne wyniki niż kategorie w krs.js)
 *   B. DuckDuckGo — "działalność gospodarcza [branża] [miasto]"
 *   C. Aleo.com — agregator firm z danymi rejestrowymi
 *   D. CEIDG API (jeśli klucz dostępny)
 */

const axios = require('axios');
const cheerio = require('cheerio');
const logger = require('../logger');

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7',
};

const BLACKLIST_PHONES = new Set(['224573095', '48224573095']);
const BLACKLIST_EMAILS = new Set(['kontakt@wenet.pl', 'info@panoramafirm.pl', 'biuro@wenet.pl']);

const DIACRITICS = { ą:'a', ć:'c', ę:'e', ł:'l', ń:'n', ó:'o', ś:'s', ź:'z', ż:'z' };

function noDiacritics(s) {
  return s.toLowerCase().replace(/[ąćęłńóśźż]/g, c => DIACRITICS[c] || c);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function cleanPhone(raw) {
  const digits = String(raw).replace(/\D/g, '');
  const last9 = digits.slice(-9);
  if (last9.length !== 9 || !/^[1-9]/.test(last9)) return '';
  if (BLACKLIST_PHONES.has(digits) || BLACKLIST_PHONES.has(last9)) return '';
  return '+48' + last9;
}

function cleanEmail(raw) {
  const email = String(raw).toLowerCase().trim().split('?')[0];
  if (!email.includes('@') || email.length < 5) return '';
  if (BLACKLIST_EMAILS.has(email) || /panoramafirm|wenet\.pl/.test(email)) return '';
  return email;
}

// ── Source A: Panorama Firm SEARCH — different queries than krs.js categories ─
async function fromPanoramaSearch(params) {
  const results = [];
  const industries = (params.industry || '').split(',').map(s => s.trim()).filter(Boolean);
  const city = params.city || '';

  const queries = [];
  for (const ind of industries) {
    if (city) {
      queries.push(`${ind} ${city}`);
    } else {
      // "cała Polska" — use broader queries
      const cities = ['warszawa', 'krakow', 'wroclaw', 'poznan', 'gdansk', 'lodz', 'katowice', 'lublin'];
      for (const c of cities) {
        queries.push(`${ind} ${c}`);
      }
    }
  }

  const maxQ = Math.min(queries.length, 20);
  logger.info(`[CEIDG/PanoramaSearch] ${maxQ} zapytań`);

  const seenHrefs = new Set();

  for (let i = 0; i < maxQ; i++) {
    const q = queries[i];
    try {
      const url = `https://panoramafirm.pl/szukaj?k=${encodeURIComponent(q)}`;
      const r = await axios.get(url, { headers: HEADERS, timeout: 12000 });
      const $ = cheerio.load(r.data);

      const detailLinks = [];
      $('h2 a').each((_, el) => {
        const href = $(el).attr('href');
        const name = $(el).text().trim();
        if (href && name && name.length >= 3 && !seenHrefs.has(href)) {
          seenHrefs.add(href);
          detailLinks.push({ name, href, industry: q.split(' ')[0] });
        }
      });

      // Visit detail pages (max 5 per query)
      for (const item of detailLinks.slice(0, 5)) {
        try {
          const dUrl = 'https://panoramafirm.pl' + item.href;
          const d = await axios.get(dUrl, { headers: HEADERS, timeout: 8000 });
          const $d = cheerio.load(d.data);
          const body = $d('body').text();

          // Extract contacts
          const phones = new Set();
          $d('a[href^="tel:"]').each((_, el) => {
            const p = cleanPhone($d(el).attr('href').replace('tel:', ''));
            if (p) phones.add(p);
          });
          const bpMatches = body.match(/(?:\+48[\s.-]?)?\d{2,3}[\s.-]\d{3}[\s.-]\d{2,3}/g) || [];
          for (const bp of bpMatches) { const p = cleanPhone(bp); if (p) phones.add(p); }

          const emails = new Set();
          $d('a[href^="mailto:"]').each((_, el) => {
            const e = cleanEmail($d(el).attr('href').replace('mailto:', ''));
            if (e) emails.add(e);
          });

          const nipMatch = body.match(/NIP[\s:]*(\d{3}[\s-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}|\d{10})/);
          const nip = nipMatch ? nipMatch[1].replace(/[\s-]/g, '') : '';

          const cityFromQ = q.split(' ').pop() || city;

          results.push({
            name: item.name,
            nip, krs: '', regon: '',
            city: cityFromQ,
            voivodeship: params.voivodeship || '',
            address: '',
            industry: item.industry || params.industry || '',
            pkd_code: params.pkd || '',
            reg_date: '',
            has_website: 0,
            website: '',
            phone: [...phones][0] || '',
            email: [...emails][0] || '',
            source: 'CEIDG (Panorama)',
            form: 'JDG',
          });
        } catch {}
        await sleep(300 + Math.random() * 500);
      }

      await sleep(800 + Math.random() * 700);
    } catch (err) {
      logger.warn(`[CEIDG/PanoramaSearch] błąd: ${err.message}`);
    }
  }

  logger.info(`[CEIDG/PanoramaSearch] ${results.length} firm`);
  return results;
}

// ── Source B: DuckDuckGo — wyszukiwanie JDG/CEIDG ───────────────────────────
async function fromDDGCeidg(params) {
  const results = [];
  const industries = (params.industry || '').split(',').map(s => s.trim()).filter(Boolean);
  const city = params.city || '';

  const queries = [];
  for (const ind of industries.slice(0, 3)) {
    if (city) {
      queries.push(`${ind} ${city} kontakt telefon email`);
      queries.push(`nowa działalność ${ind} ${city}`);
    } else {
      queries.push(`nowa działalność ${ind} Polska 2025`);
      queries.push(`${ind} mała firma kontakt telefon`);
    }
  }

  logger.info(`[CEIDG/DDG] ${queries.length} zapytań`);

  for (const q of queries.slice(0, 5)) {
    try {
      const res = await axios.get('https://html.duckduckgo.com/html/', {
        params: { q },
        headers: { ...HEADERS, Referer: 'https://duckduckgo.com/' },
        timeout: 10000,
      });
      const $ = cheerio.load(res.data);

      $('.result').each((_, el) => {
        const $el = $(el);
        const title = $el.find('.result__title a, .result__a').first().text().trim();
        const snippet = $el.find('.result__snippet').first().text().trim();
        const link = $el.find('.result__title a, .result__a').first().attr('href') || '';

        if (!title || title.length < 5) return;
        if (/panoramafirm|pkt\.pl|wikipedia|youtube|facebook\.com/i.test(link)) return;

        const phoneMatch = snippet.match(/(?:\+48[\s.-]?)?\d{3}[\s.-]\d{3}[\s.-]\d{3}/);
        const phone = phoneMatch ? cleanPhone(phoneMatch[0]) : '';
        const emailMatch = snippet.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
        const email = emailMatch ? cleanEmail(emailMatch[0]) : '';
        const nipMatch = snippet.match(/NIP[\s:]*(\d{10})/);
        const nip = nipMatch ? nipMatch[1] : '';

        const name = title.replace(/\s*[-|–].*$/, '').replace(/\s*\(.*\)$/, '').trim();
        if (name.length < 3 || name.length > 120) return;

        results.push({
          name, nip, krs: '', regon: '',
          city: city || '', voivodeship: params.voivodeship || '',
          address: '', industry: params.industry || '',
          pkd_code: '', reg_date: '',
          has_website: 0, website: '',
          phone, email,
          source: 'CEIDG (DDG)', form: 'JDG',
        });
      });

      await sleep(1500 + Math.random() * 1000);
    } catch (err) {
      logger.warn(`[CEIDG/DDG] błąd: ${err.message}`);
    }
  }

  logger.info(`[CEIDG/DDG] ${results.length} firm`);
  return results;
}

// ── Source C: Aleo.com ───────────────────────────────────────────────────────
async function fromAleo(params) {
  const results = [];
  try {
    const industries = (params.industry || 'usługi').split(',').map(s => s.trim()).filter(Boolean);
    const city = params.city || '';

    for (const ind of industries.slice(0, 3)) {
      const query = encodeURIComponent(city ? `${ind} ${city}` : ind);
      logger.info(`[CEIDG/Aleo] "${ind}"`);

      try {
        const res = await axios.get(`https://aleo.com/pl/firmy?q=${query}`, {
          headers: HEADERS,
          timeout: 12000,
        });

        const $ = cheerio.load(res.data);

        // Try multiple selector patterns (Aleo changes layout frequently)
        const selectors = [
          '[data-company-id]',
          '.company-card',
          '.search-results-list > div',
          'article',
          '.company-item',
        ];

        for (const sel of selectors) {
          if (results.length > 0) break;
          $(sel).each((_, el) => {
            const $el = $(el);
            const name = $el.find('h2 a, h3 a, .company-name, [itemprop="name"]').first().text().trim()
              || $el.find('a').first().text().trim();
            if (!name || name.length < 3 || name.length > 120) return;

            const text = $el.text();
            const nipMatch = text.match(/NIP[\s:]*(\d{10})/);
            const nip = nipMatch ? nipMatch[1] : '';
            const cityVal = $el.find('[itemprop="addressLocality"], .city, .location').first().text().trim();
            const phone = $el.find('[itemprop="telephone"], .phone').first().text().trim();
            const regDate = $el.find('.date, .reg-date, time').first().text().trim();

            results.push({
              name, nip, krs: '', regon: '',
              city: cityVal || city,
              voivodeship: params.voivodeship || '',
              address: '',
              industry: ind || '',
              pkd_code: params.pkd || '',
              reg_date: regDate,
              has_website: 0, website: '',
              phone: cleanPhone(phone),
              email: '',
              source: 'CEIDG (Aleo)', form: 'JDG',
            });
          });
        }
      } catch {}

      await sleep(1000 + Math.random() * 500);
    }

    logger.info(`[CEIDG/Aleo] ${results.length} firm`);
  } catch (err) {
    logger.warn(`[CEIDG/Aleo] błąd: ${err.message}`);
  }
  return results;
}

// ── Source D: CEIDG API (wymaga klucza) ──────────────────────────────────────
async function fromCeidgAPI(params) {
  const apiKey = process.env.CEIDG_API_KEY;
  if (!apiKey) return [];

  const results = [];
  try {
    const { pkd = '', days = 60, city = '', voivodeship = '', industry = '' } = params;
    const dateFrom = new Date();
    dateFrom.setDate(dateFrom.getDate() - days);
    const dateStr = dateFrom.toISOString().split('T')[0];

    logger.info(`[CEIDG/API] od ${dateStr} PKD=${pkd || 'wszystkie'}`);

    const res = await axios.get('https://dane.biznes.gov.pl/api/ceidg/v2/firmy', {
      headers: { ...HEADERS, Authorization: `Bearer ${apiKey}` },
      timeout: 15000,
      params: {
        dataRozpoczeciaDzialalnosciOd: dateStr,
        ...(pkd ? { kodPKD: pkd } : {}),
        ...(city ? { miejscowosc: city } : {}),
        ...(voivodeship ? { wojewodztwo: voivodeship } : {}),
        limit: 50,
        status: 'AKTYWNA',
      },
    });

    const items = res.data?.firmy || res.data?.results || [];
    for (const c of items) {
      const name = c.firma || c.imieNazwisko || c.name || '';
      if (!name) continue;
      const addr = c.adresDzialalnosci || c.adres || {};
      results.push({
        name: name.trim(),
        nip: String(c.nip || '').replace(/\D/g, ''),
        krs: '', regon: String(c.regon || '').trim(),
        city: String(addr.miejscowosc || city).trim(),
        voivodeship: String(addr.wojewodztwo || voivodeship).trim(),
        address: [addr.ulica, addr.nrDomu].filter(Boolean).join(' ').trim(),
        industry: String(c.nazwaPkd || c.pkdOpis || industry).trim(),
        pkd_code: String(c.kodPkd || pkd).trim(),
        reg_date: String(c.dataRozpoczeciaDzialalnosci || c.dataRejestracji || '').trim(),
        has_website: c.stronaWww ? 1 : 0,
        website: String(c.stronaWww || c.www || '').trim(),
        phone: String(c.telefon || '').trim(),
        email: String(c.email || '').trim(),
        source: 'CEIDG (API)', form: 'JDG',
      });
    }
    logger.info(`[CEIDG/API] ${results.length} firm`);
  } catch (err) {
    logger.warn(`[CEIDG/API] błąd: ${err.message}`);
  }
  return results;
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function scrapeCEIDG(params) {
  const [pf, ddg, aleo, api] = await Promise.allSettled([
    fromPanoramaSearch(params),
    fromDDGCeidg(params),
    fromAleo(params),
    fromCeidgAPI(params),
  ]);

  const all = [
    ...(pf.status === 'fulfilled' ? pf.value : []),
    ...(ddg.status === 'fulfilled' ? ddg.value : []),
    ...(aleo.status === 'fulfilled' ? aleo.value : []),
    ...(api.status === 'fulfilled' ? api.value : []),
  ];

  // Sort: contact data first
  return all.sort((a, b) => {
    const ac = (a.phone ? 2 : 0) + (a.email ? 1 : 0);
    const bc = (b.phone ? 2 : 0) + (b.email ? 1 : 0);
    if (ac !== bc) return bc - ac;
    return a.name.localeCompare(b.name, 'pl');
  });
}

module.exports = { scrapeCEIDG };
