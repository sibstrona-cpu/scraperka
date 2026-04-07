'use strict';

const ExcelJS = require('exceljs');
const path = require('path');
const fs = require('fs');
const db = require('../database/db');

const STATUS_PL = {
  new: 'Nowy', contacted: 'Skontaktowany', interested: 'Zainteresowany',
  signed: 'Podpisany', rejected: 'Odrzucony',
};

async function exportToExcel(scan_id) {
  const scan = db.getScanById(scan_id);
  const leads = db.getLeadsByScan(scan_id);

  const wb = new ExcelJS.Workbook();
  wb.creator = 'Scraperka';
  wb.created = new Date();

  const ws = wb.addWorksheet('Leady', { views: [{ state: 'frozen', ySplit: 1 }] });

  // Header style
  const headerFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1a1a2e' } };
  const headerFont = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };

  ws.columns = [
    { header: 'Lp.', key: 'lp', width: 6 },
    { header: 'Nazwa firmy', key: 'name', width: 35 },
    { header: 'Miasto', key: 'city', width: 18 },
    { header: 'Branża', key: 'industry', width: 22 },
    { header: 'NIP', key: 'nip', width: 14 },
    { header: 'KRS', key: 'krs', width: 14 },
    { header: 'Data rejestracji', key: 'reg_date', width: 17 },
    { header: 'Ma stronę', key: 'has_website', width: 11 },
    { header: 'Strona WWW', key: 'website', width: 28 },
    { header: 'Telefon', key: 'phone', width: 15 },
    { header: 'Email', key: 'email', width: 28 },
    { header: 'Adres', key: 'address', width: 30 },
    { header: 'Score AI', key: 'ai_score', width: 10 },
    { header: 'Notatka AI', key: 'ai_notes', width: 40 },
    { header: 'Źródło', key: 'source', width: 20 },
    { header: 'Status', key: 'contact_status', width: 16 },
    { header: 'Notatki', key: 'notes', width: 35 },
  ];

  // Style header row
  ws.getRow(1).eachCell(cell => {
    cell.fill = headerFill;
    cell.font = headerFont;
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
    cell.border = { bottom: { style: 'thin', color: { argb: 'FF16213e' } } };
  });
  ws.getRow(1).height = 28;

  // Data rows
  leads.forEach((l, i) => {
    const row = ws.addRow({
      lp: i + 1,
      name: l.name,
      city: l.city,
      industry: l.industry,
      nip: l.nip,
      krs: l.krs,
      reg_date: l.reg_date,
      has_website: l.has_website ? 'TAK' : 'NIE',
      website: l.website,
      phone: l.phone,
      email: l.email,
      address: l.address,
      ai_score: l.ai_score,
      ai_notes: l.ai_notes,
      source: l.source,
      contact_status: STATUS_PL[l.contact_status] || l.contact_status,
      notes: l.notes,
    });

    // Highlight firms without website
    if (!l.has_website) {
      row.getCell('has_website').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFD7D7' } };
      row.getCell('has_website').font = { bold: true, color: { argb: 'FFc0392b' } };
    }

    // Score color
    const score = l.ai_score || 0;
    row.getCell('ai_score').fill = {
      type: 'pattern', pattern: 'solid',
      fgColor: { argb: score >= 80 ? 'FFd4edda' : score >= 60 ? 'FFfff3cd' : 'FFf8d7da' },
    };

    row.eachCell(cell => {
      cell.alignment = { vertical: 'middle', wrapText: false };
    });
  });

  // Autofilter
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columns.length } };

  // Stats sheet
  const stats = db.getScanStats(scan_id);
  const wsStats = wb.addWorksheet('Podsumowanie');
  wsStats.addRow(['Parametr', 'Wartość']);
  wsStats.addRow(['Data skanu', scan?.created_at || '-']);
  wsStats.addRow(['Miasto', scan?.city || '-']);
  wsStats.addRow(['Branża', scan?.industry || '-']);
  wsStats.addRow(['Wszystkich leadów', stats.total]);
  wsStats.addRow(['Z kontaktem (tel/email)', stats.z_kontaktem || 0]);
  wsStats.addRow(['Z telefonem', stats.z_telefonem || 0]);
  wsStats.addRow(['Z emailem', stats.z_emailem]);
  wsStats.addRow(['Bez strony WWW', stats.bez_strony]);
  wsStats.addRow(['Score ≥70', stats.high_score || 0]);
  wsStats.addRow(['Skontaktowanych', stats.contacted]);

  const exportsDir = path.join(__dirname, '..', 'exports');
  if (!fs.existsSync(exportsDir)) fs.mkdirSync(exportsDir, { recursive: true });

  const filename = `leady_${scan_id}_${Date.now()}.xlsx`;
  const filepath = path.join(exportsDir, filename);
  await wb.xlsx.writeFile(filepath);
  return filepath;
}

module.exports = { exportToExcel };
