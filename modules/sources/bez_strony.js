'use strict';

/**
 * Firmy BEZ STRONY WWW v3.0 — dodatkowe źródła leadów
 *
 * Źródła:
 *   A. PKT.pl — katalog firm (działający!)
 *   B. Google Places API (wymaga klucza)
 *   C. Google Custom Search (wymaga klucza)
 *   D. Bing Search — scraping wyników
 */

const axios = require('axios');
const cheerio = require('cheerio');
const logger = require('../logger');

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7',
};

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

const DIACRITICS = { ą:'a', ć:'c', ę:'e', ł:'l', ń:'n', ó:'o', ś:'s', ź:'z', ż:'z' };
function noDiacritics(s) {
  return s.toLowerCase().replace(/[ąćęłńóśźż]/g, c => DIACRITICS[c] || c);
}

// ── Source A: PKT.pl — katalog firm ──────────────────────────────────────────
async function fromPKT(params) {
  const results = [];
  try {
    const { city = '', industry = '' } = params;
    const industries = industry.split(',').map(s => s.trim()).filter(Boolean);
    const targetCity = city || 'warszawa';

    for (const ind of industries.slice(0, 3)) {
      const q = encodeURIComponent(ind);
      const c = encodeURIComponent(noDiacritics(targetCity));
      const urls = [
        `https://www.pkt.pl/szukaj/${q}/${c}`,
        `https://www.pkt.pl/${q}/${c}`,
      ];

      for (const url of urls) {
        try {
          logger.info(`[BezStrony/PKT] "${ind}" w "${targetCity}"`);
          const res = await axios.get(url, { headers: HEADERS, timeout: 12000 });
          const $ = cheerio.load(res.data);

          // Try multiple selector patterns
          $('h2 a, h3 a, .company-name a, .search-result a[href*="/firma/"]').each((_, el) => {
            const name = $(el).text().trim();
            if (!name || name.length < 3 || name.length > 120) return;

            const parent = $(el).closest('.result, .company, article, li, tr, div');
            const phone = extractPhone(parent.text());
            const addr = parent.find('.address, .city, .location').first().text().trim();

            results.push({
              name, nip: '', krs: '', regon: '',
              city: addr || targetCity,
              voivodeship: params.voivodeship || '',
              address: '', industry: ind,
              pkd_code: '', reg_date: '',
              has_website: 0, website: '',
              phone, email: '',
              source: 'PKT.pl',
            });
          });

          if (results.length > 0) break;
        } catch {}
      }
      await sleep(1000 + Math.random() * 500);
    }

    logger.info(`[BezStrony/PKT] ${results.length} firm`);
  } catch (err) {
    logger.warn(`[BezStrony/PKT] błąd: ${err.message}`);
  }
  return results;
}

// ── Source B: Google Places API ───────────────────────────────────────────────
async function fromGooglePlaces(params) {
  const apiKey = process.env.GOOGLE_SEARCH_KEY;
  if (!apiKey) return [];

  const results = [];
  try {
    const { city = '', industry = '' } = params;
    const query = `${industry} ${city}`.trim() || 'usługi lokalne';
    logger.info(`[BezStrony/Places] "${query}"`);

    const res = await axios.get('https://maps.googleapis.com/maps/api/place/textsearch/json', {
      timeout: 12000,
      params: { query, key: apiKey, language: 'pl', region: 'pl' },
    });

    for (const p of res.data?.results || []) {
      if (p.website) continue;
      const name = p.name || '';
      if (!name) continue;

      const addr = p.formatted_address || '';
      const cityMatch = addr.match(/\d{2}-\d{3}\s+([\w\s-]+),/)?.[1]?.trim() || city;

      results.push({
        name: name.trim(),
        nip: '', krs: '', regon: '',
        city: cityMatch,
        voivodeship: params.voivodeship || '',
        address: addr,
        industry: p.types?.[0]?.replace(/_/g, ' ') || industry,
        pkd_code: '', reg_date: '',
        has_website: 0, website: '',
        phone: p.formatted_phone_number || '',
        email: '',
        source: 'Google Places',
      });
    }

    logger.info(`[BezStrony/Places] ${results.length} firm`);
  } catch (err) {
    logger.warn(`[BezStrony/Places] błąd: ${err.message}`);
  }
  return results;
}

// ── Source C: Google Custom Search ────────────────────────────────────────────
async function fromGoogleCSE(params) {
  const apiKey = process.env.GOOGLE_SEARCH_KEY;
  const cx = process.env.GOOGLE_SEARCH_CX;
  if (!apiKey || !cx) return [];

  const results = [];
  try {
    const { city = '', industry = '' } = params;
    const q = `firma ${industry} ${city} telefon kontakt -site:facebook.com -site:linkedin.com`;
    logger.info(`[BezStrony/CSE] "${q.slice(0, 50)}..."`);

    const res = await axios.get('https://www.googleapis.com/customsearch/v1', {
      timeout: 10000,
      params: { key: apiKey, cx, q, num: 10, gl: 'pl', lr: 'lang_pl' },
    });

    for (const item of res.data?.items || []) {
      const name = item.title || '';
      const snippet = item.snippet || '';
      if (!name) continue;
      results.push({
        name: name.replace(/\s*[-|].*$/, '').trim(),
        nip: '', krs: '', regon: '',
        city: city, voivodeship: params.voivodeship || '',
        address: '', industry: industry,
        pkd_code: '', reg_date: '',
        has_website: 0, website: '',
        phone: extractPhone(snippet),
        email: extractEmail(snippet),
        source: 'Google CSE',
      });
    }

    logger.info(`[BezStrony/CSE] ${results.length} wyników`);
  } catch (err) {
    logger.warn(`[BezStrony/CSE] błąd: ${err.message}`);
  }
  return results;
}

// ── Source D: Bing Search scraping ───────────────────────────────────────────
async function fromBing(params) {
  const results = [];
  try {
    const industries = (params.industry || '').split(',').map(s => s.trim()).filter(Boolean);
    const city = params.city || '';

    for (const ind of industries.slice(0, 2)) {
      const q = encodeURIComponent(`${ind} ${city} firma kontakt telefon email`);
      logger.info(`[BezStrony/Bing] "${ind} ${city}"`);

      try {
        const res = await axios.get(`https://www.bing.com/search?q=${q}&cc=pl&setlang=pl`, {
          headers: HEADERS, timeout: 10000,
        });
        const $ = cheerio.load(res.data);

        $('li.b_algo').each((_, el) => {
          const $el = $(el);
          const title = $el.find('h2 a').first().text().trim();
          const snippet = $el.find('.b_caption p, .b_paractl').first().text().trim();

          if (!title || title.length < 5) return;
          if (/wikipedia|youtube|facebook/i.test(title)) return;

          const phone = extractPhone(snippet);
          const email = extractEmail(snippet);
          const name = title.replace(/\s*[-|–].*$/, '').trim();
          if (name.length < 3 || name.length > 120) return;

          results.push({
            name, nip: '', krs: '', regon: '',
            city: city, voivodeship: params.voivodeship || '',
            address: '', industry: ind,
            pkd_code: '', reg_date: '',
            has_website: 0, website: '',
            phone, email,
            source: 'Bing Search',
          });
        });
      } catch {}

      await sleep(1500 + Math.random() * 1000);
    }

    logger.info(`[BezStrony/Bing] ${results.length} wyników`);
  } catch (err) {
    logger.warn(`[BezStrony/Bing] błąd: ${err.message}`);
  }
  return results;
}

// ── Helpers ──────────────────────────────────────────────────────────────────
function extractPhone(text) {
  const m = String(text).match(/(\+48[\s-]?)?(\d{3}[\s-]\d{3}[\s-]\d{3}|\d{2}[\s-]\d{3}[\s-]\d{2}[\s-]\d{2})/);
  if (!m) return '';
  const digits = m[0].replace(/\D/g, '');
  const last9 = digits.slice(-9);
  if (last9.length !== 9 || !/^[1-9]/.test(last9)) return '';
  return '+48' + last9;
}

function extractEmail(text) {
  const m = String(text).match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  if (!m) return '';
  const email = m[0].toLowerCase();
  if (/panoramafirm|wenet\.pl|example\.com/.test(email)) return '';
  return email;
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function scrapeBezStrony(params) {
  const [a, b, c, d] = await Promise.allSettled([
    fromPKT(params),
    fromGooglePlaces(params),
    fromGoogleCSE(params),
    fromBing(params),
  ]);

  return [
    ...(a.status === 'fulfilled' ? a.value : []),
    ...(b.status === 'fulfilled' ? b.value : []),
    ...(c.status === 'fulfilled' ? c.value : []),
    ...(d.status === 'fulfilled' ? d.value : []),
  ];
}

module.exports = { scrapeBezStrony };
