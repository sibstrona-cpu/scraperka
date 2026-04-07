'use strict';

/**
 * Pipeline scrapowania v3.0:
 *   1. KRS  — nowe spółki z rejestru (prawdziwe dane)
 *   2. CEIDG — nowe JDG z rejestru (prawdziwe dane)
 *   3. Bez strony — opcjonalnie Panorama Firm / Google Places
 *   4. Deduplikacja po NIP / nazwie
 *   5. Sprawdzenie strony WWW (szybki HEAD request)
 *   6. NOWE: Wzbogacanie kontaktów (email + telefon z wielu źródeł)
 *   7. Claude AI analizuje → score + notatka + walidacja kontaktów
 *   8. Zapis do bazy
 */

const axios = require('axios');
const logger = require('./logger');
const db = require('../database/db');
const { scrapeKRS } = require('./sources/krs');
const { scrapeCEIDG } = require('./sources/ceidg');
const { scrapeBezStrony } = require('./sources/bez_strony');
const { enrichLeads } = require('./sources/enricher');
const { analyzeLeads } = require('./sources/ai');

// ── Deduplikacja po NIP (najlepszy klucz) lub nazwie ─────────────────────────
function deduplicate(leads) {
  const byNip = new Map();
  const byName = new Map();
  const result = [];

  for (const l of leads) {
    const nip = String(l.nip || '').replace(/\D/g, '');

    if (nip.length === 10) {
      if (byNip.has(nip)) {
        // Merge — uzupełniaj brakujące pola
        const ex = byNip.get(nip);
        if (!ex.phone && l.phone) ex.phone = l.phone;
        if (!ex.email && l.email) ex.email = l.email;
        if (!ex.website && l.website) { ex.website = l.website; ex.has_website = 1; }
        if (!ex.reg_date && l.reg_date) ex.reg_date = l.reg_date;
        if (!ex.city && l.city) ex.city = l.city;
        if (!ex.krs && l.krs) ex.krs = l.krs;
        continue;
      }
      byNip.set(nip, l);
      result.push(l);
      continue;
    }

    const key = l.name.toLowerCase().replace(/[\s.,\-']+/g, '').slice(0, 35);
    if (byName.has(key)) continue;
    byName.set(key, true);
    result.push(l);
  }

  return result;
}

// ── Szybkie sprawdzenie czy firma ma stronę WWW ───────────────────────────────
async function checkWebsite(lead) {
  // Jeśli strona już wpisana z rejestru — zaufaj temu
  if (lead.website) {
    try {
      const url = lead.website.startsWith('http') ? lead.website : `https://${lead.website}`;
      await axios.head(url, { timeout: 5000, maxRedirects: 3 });
      return { ...lead, has_website: 1, website: url };
    } catch {
      // Strona z rejestru nie odpowiada — oznacz jako brak
      return { ...lead, has_website: 0, website: '' };
    }
  }

  // Spróbuj znaleźć stronę po nazwie firmy (prosty guess)
  const namePart = lead.name
    .toLowerCase()
    .replace(/\s+(sp\.?\s*z\.?\s*o\.?\s*o\.?|s\.a\.|s\.c\.|sp\.?\s*j\.?|spółka.*)/i, '')
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 20);

  if (!namePart) return lead;

  const guesses = [
    `https://www.${namePart}.pl`,
    `https://${namePart}.pl`,
    `https://www.${namePart}.com`,
  ];

  for (const url of guesses) {
    try {
      const res = await axios.head(url, { timeout: 4000, maxRedirects: 3 });
      if (res.status < 400) {
        return { ...lead, has_website: 1, website: url };
      }
    } catch {}
  }

  return lead;
}

// ── Filtr junk nazw ───────────────────────────────────────────────────────────
const JUNK = new Set(['sp', 'sp.', 'firma', 'test', 'example', 'polska', 'poland', 'company']);

function isValid(l) {
  if (!l.name || l.name.length < 3) return false;
  const low = l.name.toLowerCase().trim();
  return !JUNK.has(low) && !/^\d+$/.test(low);
}

// ── Główna funkcja ────────────────────────────────────────────────────────────
async function runScan(scan_id, params) {
  const log = (msg) => {
    db.appendLog(scan_id, msg);
    logger.info(`[Scan ${scan_id}] ${msg}`);
  };

  const { city = '', voivodeship = '', industry = '', pkd = '', days = 60, bez_strony = true } = params;

  log(`Szukam nowych firm: branża=${industry || pkd || 'wszystkie'}, region=${city || voivodeship || 'cała Polska'}, ostatnie ${days} dni`);
  db.updateScan(scan_id, 'running', 0);

  // ── Faza 1: Zbieranie danych z rejestrów ─────────────────────────────────
  log('Pobieranie danych z KRS i CEIDG (prawdziwe rejestry rządowe)...');

  const sources = [
    ['KRS', scrapeKRS(params)],
    ['CEIDG', scrapeCEIDG(params)],
  ];

  if (bez_strony) {
    sources.push(['BezStrony', scrapeBezStrony(params)]);
  }

  const settled = await Promise.allSettled(sources.map(([, p]) => p));
  const names = sources.map(([n]) => n);

  let all = [];
  settled.forEach((res, i) => {
    const count = res.status === 'fulfilled' ? res.value.length : 0;
    log(`${names[i]}: ${count} wyników${res.status === 'rejected' ? ` (błąd: ${res.reason?.message})` : ''}`);
    if (res.status === 'fulfilled') all = all.concat(res.value);
  });

  // ── Faza 2: Deduplikacja ───────────────────────────────────────────────────
  const filtered = all.filter(isValid);
  const unique = deduplicate(filtered);
  log(`Po deduplikacji: ${all.length} → ${unique.length} unikalnych firm`);

  // ── Faza 3: Sprawdzenie stron WWW ─────────────────────────────────────────
  log('Sprawdzam czy firmy mają strony WWW...');
  const checked = await Promise.all(
    unique.map(l => checkWebsite(l).catch(() => l))
  );

  // ── Faza 4: Filtr "bez strony" ─────────────────────────────────────────────
  const toAnalyze = bez_strony ? checked.filter(l => !l.has_website) : checked;
  log(`Firm bez strony: ${toAnalyze.length}`);

  // ── Faza 5: Wzbogacanie kontaktów (email + telefon) ───────────────────────
  log('🔍 Szukam danych kontaktowych (email, telefon) z wielu źródeł...');
  const enriched = await enrichLeads(toAnalyze, log);

  const withPhone = enriched.filter(l => l.phone).length;
  const withEmail = enriched.filter(l => l.email).length;
  log(`📊 Kontakty: ${withPhone} z telefonem, ${withEmail} z emailem`);

  // ── Faza 6: Claude AI analizuje prawdziwe firmy ───────────────────────────
  if (process.env.ANTHROPIC_API_KEY) {
    log(`🤖 Claude AI analizuje ${enriched.length} firm (score + notatka + walidacja kontaktów)...`);
  } else {
    log('⚠️ Brak klucza ANTHROPIC_API_KEY — pomijam analizę AI');
  }

  const analyzed = await analyzeLeads(enriched);

  // Sortuj: najwyższy score na górze
  analyzed.sort((a, b) => (b.ai_score || 0) - (a.ai_score || 0));

  // ── Faza 7: Zapis ─────────────────────────────────────────────────────────
  let saved = 0;
  for (const l of analyzed.slice(0, 200)) {
    if (db.insertLead({ ...l, scan_id })) saved++;
  }

  db.updateScan(scan_id, 'done', saved);
  log(`✅ Zapisano ${saved} leadów. Gotowe!`);

  const withScore = analyzed.filter(l => l.ai_score >= 70).length;
  const withContact = analyzed.filter(l => l.phone || l.email).length;
  if (withScore) log(`🎯 ${withScore} firm z wysokim score (≥70) — priorytet do kontaktu`);
  if (withContact) log(`📞 ${withContact} firm z danymi kontaktowymi (email/telefon)`);

  return saved;
}

module.exports = { runScan };
