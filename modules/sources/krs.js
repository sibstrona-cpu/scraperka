'use strict';

/**
 * KRS v3.0 — GŁÓWNE ŹRÓDŁO LEADÓW
 *
 * Źródła (testowane, działające):
 *   A. Panorama Firm — scraping kategorii + stron szczegółów → NIP, tel, email
 *   B. DuckDuckGo — wyszukiwanie firm "nowa firma [branża] [miasto]"
 *   C. KRS Detail API — wzbogacanie firm z numerem KRS (reg_date, PKD, forma prawna)
 *
 * Panorama Firm to GŁÓWNE źródło — zwraca 25-35 firm per kategoria/miasto
 * z NIP-em, telefonem i emailem ze stron szczegółów.
 */

const axios = require('axios');
const cheerio = require('cheerio');
const logger = require('../logger');

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7',
};

// Panorama Firm platform numbers/emails — NOT real company data
const BLACKLIST_PHONES = new Set(['224573095', '48224573095', '+48224573095']);
const BLACKLIST_EMAILS = new Set([
  'kontakt@wenet.pl', 'info@panoramafirm.pl', 'reklama@panoramafirm.pl',
  'biuro@wenet.pl', 'pomoc@panoramafirm.pl',
]);

// Industry keyword → Panorama Firm URL slugs
const CATEGORY_MAP = {
  'fryzjer':       ['fryzjer', 'salon_fryzjerski'],
  'salon fryzjerski': ['salon_fryzjerski', 'fryzjer'],
  'hydraulik':     ['hydraulik', 'instalacje_sanitarne'],
  'odzież':        ['odziez', 'sklep_odziezowy', 'butik'],
  'butik':         ['butik', 'sklep_odziezowy'],
  'mechanik':      ['mechanik_samochodowy', 'warsztat_samochodowy'],
  'dentysta':      ['dentysta', 'stomatolog'],
  'kosmetyczka':   ['salon_kosmetyczny', 'kosmetyczka'],
  'restauracja':   ['restauracja', 'gastronomia'],
  'kwiaciarnia':   ['kwiaciarnia'],
  'fotograf':      ['fotograf', 'studio_fotograficzne'],
  'piekarnia':     ['piekarnia', 'cukiernia'],
  'weterynarz':    ['weterynarz', 'lecznica_weterynaryjna'],
  'elektryk':      ['elektryk', 'instalacje_elektryczne'],
  'architekt':     ['architekt', 'biuro_architektoniczne'],
  'prawnik':       ['kancelaria_prawna', 'adwokat', 'radca_prawny'],
  'księgowy':      ['biuro_rachunkowe', 'ksiegowosc'],
  'taxi':          ['taxi', 'przewoz_osob'],
  'fizjoterapeuta':['fizjoterapia', 'rehabilitacja'],
  'barber':        ['barber', 'fryzjer_meski'],
  'tatuaż':       ['studio_tatuazu', 'tatuaz'],
  'autodetailing': ['auto_detailing', 'myjnia_samochodowa'],
  'catering':      ['catering', 'uslugi_cateringowe'],
  'trener':        ['trener_personalny', 'fitness'],
};

const DIACRITICS = { ą:'a', ć:'c', ę:'e', ł:'l', ń:'n', ó:'o', ś:'s', ź:'z', ż:'z',
                     Ą:'A', Ć:'C', Ę:'E', Ł:'L', Ń:'N', Ó:'O', Ś:'S', Ź:'Z', Ż:'Z' };

// Top Polish cities (URL-safe, no diacritics)
const CITIES_ALL = [
  'warszawa', 'krakow', 'lodz', 'wroclaw', 'poznan', 'gdansk',
  'szczecin', 'bydgoszcz', 'lublin', 'bialystok', 'katowice',
  'gdynia', 'czestochowa', 'radom', 'torun', 'kielce',
  'rzeszow', 'olsztyn', 'opole', 'gorzow_wielkopolski',
];

function noDiacritics(s) {
  return s.toLowerCase().replace(/[ąćęłńóśźżĄĆĘŁŃÓŚŹŻ]/g, c => DIACRITICS[c] || c);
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
  if (BLACKLIST_EMAILS.has(email)) return '';
  if (/panoramafirm|wenet\.pl/.test(email)) return '';
  return email;
}

function getCategories(industry) {
  const key = noDiacritics(industry.trim());
  for (const [k, v] of Object.entries(CATEGORY_MAP)) {
    const nk = noDiacritics(k);
    if (key.includes(nk) || nk.includes(key)) return v;
  }
  return [key.replace(/\s+/g, '_')];
}

function getCities(params) {
  if (params.city) return [noDiacritics(params.city)];
  return CITIES_ALL.slice(0, 12); // top 12 for "cała Polska"
}

// ── Source A: Panorama Firm — category scraping + detail pages ────────────────
async function fromPanoramaFirm(params) {
  const results = [];
  const industries = (params.industry || 'usługi').split(',').map(s => s.trim()).filter(Boolean);
  const cities = getCities(params);

  // Generate category+city combos (limit to avoid over-scraping)
  const combos = [];
  for (const ind of industries) {
    const cats = getCategories(ind);
    for (const cat of cats.slice(0, 2)) { // max 2 categories per industry
      for (const city of cities) {
        combos.push({ category: cat, city, industry: ind });
      }
    }
  }

  const maxCombos = Math.min(combos.length, 40);
  logger.info(`[KRS/PanoramaFirm] ${maxCombos} kombinacji (${industries.join(', ')} × ${cities.length} miast)`);

  // Phase 1: Scrape listing pages → collect detail URLs
  const detailItems = [];
  for (let i = 0; i < maxCombos; i++) {
    const { category, city, industry } = combos[i];
    try {
      const url = `https://panoramafirm.pl/${category}/${city}`;
      const r = await axios.get(url, { headers: HEADERS, timeout: 12000 });
      const $ = cheerio.load(r.data);

      $('h2 a').each((_, el) => {
        const href = $(el).attr('href');
        const name = $(el).text().trim();
        if (href && name && name.length >= 3) {
          detailItems.push({ name, href, city, industry });
        }
      });
    } catch {
      // Fallback: search URL
      try {
        const sUrl = `https://panoramafirm.pl/szukaj?k=${encodeURIComponent(industry + ' ' + city)}`;
        const r = await axios.get(sUrl, { headers: HEADERS, timeout: 12000 });
        const $ = cheerio.load(r.data);
        $('h2 a').each((_, el) => {
          const href = $(el).attr('href');
          const name = $(el).text().trim();
          if (href && name && name.length >= 3) {
            detailItems.push({ name, href, city, industry });
          }
        });
      } catch {}
    }
    await sleep(600 + Math.random() * 900);
  }

  // Deduplicate by href
  const seen = new Set();
  const unique = detailItems.filter(u => {
    if (seen.has(u.href)) return false;
    seen.add(u.href);
    return true;
  });

  logger.info(`[KRS/PanoramaFirm] ${unique.length} unikalnych firm, odwiedzam strony szczegółów...`);

  // Phase 2: Visit detail pages in batches of 5
  const BATCH = 5;
  const maxDetails = Math.min(unique.length, 120);

  for (let i = 0; i < maxDetails; i += BATCH) {
    const batch = unique.slice(i, i + BATCH);
    const settled = await Promise.allSettled(
      batch.map(item => scrapeDetailPage(item))
    );

    for (const res of settled) {
      if (res.status === 'fulfilled' && res.value) results.push(res.value);
    }

    if (i + BATCH < maxDetails) await sleep(800 + Math.random() * 1200);
  }

  logger.info(`[KRS/PanoramaFirm] ${results.length} firm z danymi kontaktowymi`);
  return results;
}

async function scrapeDetailPage(item) {
  try {
    const url = 'https://panoramafirm.pl' + item.href;
    const r = await axios.get(url, { headers: HEADERS, timeout: 8000 });
    const $ = cheerio.load(r.data);
    const body = $('body').text();

    // PHONES — from tel: links and body text
    const phones = new Set();
    $('a[href^="tel:"]').each((_, el) => {
      const p = cleanPhone($(el).attr('href').replace('tel:', ''));
      if (p) phones.add(p);
    });
    const bodyPhones = body.match(/(?:\+48[\s.-]?)?\d{2,3}[\s.-]\d{3}[\s.-]\d{2,3}/g) || [];
    for (const bp of bodyPhones) {
      const p = cleanPhone(bp);
      if (p) phones.add(p);
    }
    // Also try 9-digit unformatted
    const raw9 = body.match(/(?<!\d)(?:\+48\s?)?(\d{9})(?!\d)/g) || [];
    for (const r9 of raw9) {
      const p = cleanPhone(r9);
      if (p) phones.add(p);
    }

    // EMAILS — from mailto: links
    const emails = new Set();
    $('a[href^="mailto:"]').each((_, el) => {
      const e = cleanEmail($(el).attr('href').replace('mailto:', ''));
      if (e) emails.add(e);
    });
    // Also from body text
    const bodyEmails = body.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
    for (const be of bodyEmails) {
      const e = cleanEmail(be);
      if (e) emails.add(e);
    }

    // NIP / REGON / KRS from text
    const nipMatch = body.match(/NIP[\s:]*(\d{3}[\s-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}|\d{10})/);
    const nip = nipMatch ? nipMatch[1].replace(/[\s-]/g, '') : '';
    const regonMatch = body.match(/REGON[\s:]*(\d{9,14})/);
    const regon = regonMatch ? regonMatch[1] : '';
    const krsMatch = body.match(/KRS[\s:]*0*(\d{10})/);
    const krs = krsMatch ? krsMatch[1] : '';

    // Voivodeship and address from URL path
    // URL format: /województwo,,miasto,dzielnica,ulica,numer/firma_name-hash.html
    const pathParts = item.href.split('/').filter(Boolean);
    const locationParts = (pathParts[0] || '').split(',');
    const voivodeship = (locationParts[0] || '').replace(/_/g, ' ');
    const street = (locationParts[4] || '').replace(/_/g, ' ');
    const number = (locationParts[5] || '').replace(/_/g, ' ');
    const address = [street, number].filter(Boolean).join(' ').trim();

    return {
      name: item.name,
      nip, krs, regon,
      city: item.city,
      voivodeship,
      address,
      industry: item.industry,
      pkd_code: '',
      reg_date: '',
      has_website: 0,
      website: '',
      phone: [...phones][0] || '',
      email: [...emails][0] || '',
      source: 'Panorama Firm',
      form: '',
    };
  } catch {
    // Return basic data even without detail page
    return {
      name: item.name, nip: '', krs: '', regon: '',
      city: item.city, voivodeship: '', address: '',
      industry: item.industry, pkd_code: '', reg_date: '',
      has_website: 0, website: '', phone: '', email: '',
      source: 'Panorama Firm', form: '',
    };
  }
}

// ── Source B: DuckDuckGo — wyszukiwanie firm ─────────────────────────────────
async function fromDuckDuckGo(params) {
  const results = [];
  const industries = (params.industry || '').split(',').map(s => s.trim()).filter(Boolean);
  const city = params.city || '';

  const queries = [];
  for (const ind of industries.slice(0, 4)) {
    if (city) {
      queries.push(`nowa firma ${ind} ${city} telefon kontakt`);
      queries.push(`${ind} ${city} NIP rejestracja`);
    } else {
      queries.push(`nowa firma ${ind} Polska telefon kontakt 2025 2026`);
    }
  }

  logger.info(`[KRS/DDG] ${queries.length} zapytań`);

  for (const q of queries.slice(0, 6)) {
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
        // Skip known directory pages
        if (/panoramafirm|pkt\.pl|aleo\.com|regon|wikipedia/i.test(link)) return;

        // Extract phone from snippet
        const phoneMatch = snippet.match(/(?:\+48[\s.-]?)?\d{3}[\s.-]\d{3}[\s.-]\d{3}/);
        const phone = phoneMatch ? cleanPhone(phoneMatch[0]) : '';

        // Extract email from snippet
        const emailMatch = snippet.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
        const email = emailMatch ? cleanEmail(emailMatch[0]) : '';

        // Extract NIP from snippet
        const nipMatch = snippet.match(/NIP[\s:]*(\d{10})/);
        const nip = nipMatch ? nipMatch[1] : '';

        // Clean company name from title
        const name = title.replace(/\s*[-|–].*$/, '').replace(/\s*\(.*\)$/, '').trim();
        if (name.length < 3 || name.length > 120) return;

        results.push({
          name, nip, krs: '', regon: '',
          city: city || '', voivodeship: params.voivodeship || '',
          address: '', industry: params.industry || '',
          pkd_code: '', reg_date: '',
          has_website: 0, website: '',
          phone, email,
          source: 'DuckDuckGo', form: '',
        });
      });

      await sleep(1500 + Math.random() * 1000);
    } catch (err) {
      logger.warn(`[KRS/DDG] błąd: ${err.message}`);
    }
  }

  logger.info(`[KRS/DDG] ${results.length} firm ze snippetów`);
  return results;
}

// ── Source C: KRS Detail API — enrich leads with KRS numbers ─────────────────
async function enrichWithKrsAPI(leads) {
  const toEnrich = leads.filter(l => l.krs && l.krs.length === 10 && !l.reg_date);
  if (!toEnrich.length) return leads;

  logger.info(`[KRS/API] Wzbogacam ${toEnrich.length} firm z numerem KRS...`);

  const BATCH = 3;
  for (let i = 0; i < Math.min(toEnrich.length, 20); i += BATCH) {
    const batch = toEnrich.slice(i, i + BATCH);
    await Promise.allSettled(batch.map(async (lead) => {
      try {
        const res = await axios.get(
          `https://api-krs.ms.gov.pl/api/krs/OdpisAktualny/${lead.krs}?rejestr=P&format=json`,
          { headers: { Accept: 'application/json' }, timeout: 8000 }
        );
        const data = res.data?.odppisPelnyJSON || res.data?.odppisPelnyXML || res.data || {};
        const dane = data?.dane || data?.naglowek || {};

        if (dane.dataRejestracji || dane.dataWpisu) {
          lead.reg_date = dane.dataRejestracji || dane.dataWpisu || '';
        }
        if (dane.formaPrawna) lead.form = dane.formaPrawna;
        if (!lead.nip && dane.nip) lead.nip = String(dane.nip).replace(/\D/g, '');
        if (!lead.regon && dane.regon) lead.regon = dane.regon;
      } catch {}
    }));
    if (i + BATCH < toEnrich.length) await sleep(500);
  }

  return leads;
}

// ── Main export ──────────────────────────────────────────────────────────────
async function scrapeKRS(params) {
  const [pf, ddg] = await Promise.allSettled([
    fromPanoramaFirm(params),
    fromDuckDuckGo(params),
  ]);

  let all = [
    ...(pf.status === 'fulfilled' ? pf.value : []),
    ...(ddg.status === 'fulfilled' ? ddg.value : []),
  ];

  // Enrich leads that have KRS numbers
  all = await enrichWithKrsAPI(all);

  // Sort: leads with contact info first, then by name
  return all.sort((a, b) => {
    const aContact = (a.phone ? 2 : 0) + (a.email ? 1 : 0);
    const bContact = (b.phone ? 2 : 0) + (b.email ? 1 : 0);
    if (aContact !== bContact) return bContact - aContact;
    return a.name.localeCompare(b.name, 'pl');
  });
}

module.exports = { scrapeKRS };
