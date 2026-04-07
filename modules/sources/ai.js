'use strict';

/**
 * Claude AI — analizator i enricher prawdziwych firm z KRS/CEIDG
 *
 * Claude ANALIZUJE prawdziwe dane z KRS/CEIDG i dla każdej firmy:
 *   - Ocenia potrzebę strony (score 0-100)
 *   - Generuje personalizowaną notatkę do kontaktu
 *   - Sugeruje typ strony
 *   - Waliduje i czyści dane kontaktowe (telefon, email)
 *   - Generuje sugerowany email na podstawie nazwy firmy + domeny
 *
 * Claude jest JEDYNYM AI — brak fallbacka na Gemini (niższa jakość wyników).
 */

const Anthropic = require('@anthropic-ai/sdk');
const logger = require('../logger');

const BATCH_SIZE = 12;

// ── Claude analizuje batch firm ──────────────────────────────────────────────
async function analyzeWithClaude(companies) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey || !companies.length) return companies;

  const results = [...companies];

  try {
    const client = new Anthropic({ apiKey });

    for (let i = 0; i < results.length; i += BATCH_SIZE) {
      const batch = results.slice(i, i + BATCH_SIZE);

      const companyList = batch.map((c, idx) => {
        const extras = [];
        if (c._extraPhones?.length) extras.push(`Dodatkowe telefony: ${c._extraPhones.join(', ')}`);
        if (c._extraEmails?.length) extras.push(`Dodatkowe emaile: ${c._extraEmails.join(', ')}`);

        return `${idx + 1}. Nazwa: "${c.name}"
   Branża/PKD: ${c.industry || c.pkd_code || 'nieznana'}
   Miasto: ${c.city || 'Polska'}
   Województwo: ${c.voivodeship || '?'}
   Data rejestracji: ${c.reg_date || 'nieznana'}
   Forma prawna: ${c.form || 'nieznana'}
   NIP: ${c.nip || 'brak'}
   Strona WWW: ${c.website || 'brak'}
   Telefon: ${c.phone || 'brak'}
   Email: ${c.email || 'brak'}
   ${extras.join('\n   ')}`;
      }).join('\n\n');

      const prompt = `Jesteś ekspertem od pozyskiwania klientów B2B i sprzedaży stron internetowych w Polsce. Analizujesz nowo zarejestrowane firmy z KRS/CEIDG.

PRAWDZIWE firmy do analizy (${batch.length}):

${companyList}

Dla KAŻDEJ firmy oceń i odpowiedz:

1. **ai_score** (0-100): Jak bardzo ta firma potrzebuje strony WWW
   - 85-100: Nowa lokalna usługa bez strony (mechanik, fryzjer, budowlanka, gastro) — GORĄCY LEAD
   - 70-84: Nowa firma bez strony, branża potrzebująca obecności online
   - 50-69: Nowa firma, ale branża mniej zależna od WWW
   - 30-49: Firma może mieć stronę lub branża IT/software
   - 0-29: Duża korporacja, oddział zagraniczny, ma stronę

2. **ai_notes** (max 3 zdania po polsku): Konkretna, personalizowana notatka do cold-call/cold-email.
   Wspomnij: branżę firmy, dlaczego akurat teraz potrzebuje strony, co może zyskać.
   Przykład: "Nowo założona piekarnia w Krakowie — w sezonie letnim ruch na Kazimierzu wzrasta 3x. Wizytówka z menu i mapką dojazdu może przyciągnąć turystów szukających 'piekarnia Kraków' w Google."

3. **website_type**: landing_page / wizytowka / sklep / portfolio / rezerwacje / menu_online

4. **confidence**: high / medium / low

5. **suggested_email** (OPCJONALNIE): Jeśli firma NIE MA emaila, zasugeruj prawdopodobny adres email.
   Wzór: kontakt@nazwafirmy.pl, biuro@nazwafirmy.pl, info@domena.pl
   Użyj nazwy firmy bez "sp. z o.o." etc. Mała litera, bez polskich znaków.
   Jeśli nie da się sensownie zgadnąć — zostaw puste.

6. **phone_valid**: true/false — Czy podany telefon wygląda na prawdziwy numer firmowy (nie prywatny, nie fax)?

Odpowiedz WYŁĄCZNIE jako JSON array:
[
  {
    "idx": 1,
    "ai_score": 92,
    "ai_notes": "Nowy warsztat samochodowy w Rzeszowie...",
    "website_type": "wizytowka",
    "confidence": "high",
    "suggested_email": "kontakt@autonaprawy-rzeszow.pl",
    "phone_valid": true
  }
]`;

      logger.info(`[Claude] Analizuję batch ${i + 1}–${Math.min(i + BATCH_SIZE, results.length)} z ${results.length}`);

      const msg = await client.messages.create({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 4000,
        messages: [{ role: 'user', content: prompt }],
      });

      const raw = msg.content[0]?.text?.trim() || '';
      const cleaned = raw.replace(/^```json?\s*/i, '').replace(/```\s*$/i, '').trim();

      let analyses = [];
      try { analyses = JSON.parse(cleaned); }
      catch { const m = cleaned.match(/\[[\s\S]*\]/); if (m) { try { analyses = JSON.parse(m[0]); } catch {} } }

      if (Array.isArray(analyses)) {
        for (const a of analyses) {
          const companyIdx = i + (a.idx - 1);
          if (companyIdx < 0 || companyIdx >= results.length) continue;

          results[companyIdx].ai_score = Number(a.ai_score) || 50;
          results[companyIdx].ai_notes = String(a.ai_notes || '').trim().slice(0, 500);
          results[companyIdx].website_type = String(a.website_type || '').trim();
          results[companyIdx].ai_confidence = String(a.confidence || 'medium').trim();

          if (a.likely_no_website && !results[companyIdx].website) {
            results[companyIdx].has_website = 0;
          }

          // Apply suggested email if lead has none
          if (!results[companyIdx].email && a.suggested_email) {
            results[companyIdx].email = String(a.suggested_email).trim().toLowerCase();
            results[companyIdx].email_source = 'ai_suggested';
          }

          // Mark phone validity
          if (a.phone_valid === false && results[companyIdx].phone) {
            results[companyIdx].phone_note = 'niepewny';
          }
        }
      }
    }

    logger.info(`[Claude] Analiza zakończona: ${results.length} firm`);
  } catch (err) {
    logger.warn(`[Claude] Błąd analizy: ${err.message}`);
  }

  // Clean up internal fields
  for (const r of results) {
    delete r._extraPhones;
    delete r._extraEmails;
  }

  return results;
}

// ── Eksport: Claude-only analysis ────────────────────────────────────────────
async function analyzeLeads(companies) {
  if (!companies.length) return companies;

  if (process.env.ANTHROPIC_API_KEY) {
    return analyzeWithClaude(companies);
  }

  logger.warn('[AI] Brak klucza Claude (ANTHROPIC_API_KEY) — pomijam analizę AI');
  return companies;
}

module.exports = { analyzeLeads };
