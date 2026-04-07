'use strict';

const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const DB_DIR = path.join(__dirname);
const DB_PATH = path.join(DB_DIR, 'scraperka.db');

let db;

function getDB() {
  if (!db) db = new DatabaseSync(DB_PATH);
  return db;
}

function initDB() {
  const d = getDB();
  d.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA foreign_keys=ON;

    CREATE TABLE IF NOT EXISTS scans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      city TEXT,
      voivodeship TEXT,
      industry TEXT,
      pkd TEXT,
      date_from TEXT,
      date_to TEXT,
      bez_strony INTEGER DEFAULT 1,
      lead_count INTEGER DEFAULT 0,
      status TEXT DEFAULT 'pending',
      log TEXT DEFAULT '[]',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scan_id INTEGER REFERENCES scans(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      nip TEXT DEFAULT '',
      krs TEXT DEFAULT '',
      regon TEXT DEFAULT '',
      city TEXT DEFAULT '',
      voivodeship TEXT DEFAULT '',
      address TEXT DEFAULT '',
      industry TEXT DEFAULT '',
      pkd_code TEXT DEFAULT '',
      reg_date TEXT DEFAULT '',
      has_website INTEGER DEFAULT 0,
      website TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      email TEXT DEFAULT '',
      source TEXT DEFAULT '',
      contact_status TEXT DEFAULT 'new',
      notes TEXT DEFAULT '',
      ai_score INTEGER DEFAULT 0,
      ai_notes TEXT DEFAULT '',
      ai_confidence TEXT DEFAULT '',
      website_type TEXT DEFAULT '',
      form TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_leads_scan ON leads(scan_id);
    CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(contact_status);
  `);

  // Migration — add new columns to existing DB
  const cols = d.prepare('PRAGMA table_info(leads)').all().map(c => c.name);
  const newCols = {
    ai_confidence: 'TEXT DEFAULT ""',
    website_type: 'TEXT DEFAULT ""',
    form: 'TEXT DEFAULT ""',
  };
  for (const [col, def] of Object.entries(newCols)) {
    if (!cols.includes(col)) {
      d.exec(`ALTER TABLE leads ADD COLUMN ${col} ${def}`);
    }
  }
}

// ── Scans ──────────────────────────────────────────────────────────────────────

function createScan(params) {
  const d = getDB();
  const { city = '', voivodeship = '', industry = '', pkd = '', date_from = '', date_to = '', bez_strony = 1 } = params;
  const r = d.prepare(`
    INSERT INTO scans (city, voivodeship, industry, pkd, date_from, date_to, bez_strony)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(city, voivodeship, industry, pkd, date_from, date_to, bez_strony ? 1 : 0);
  return r.lastInsertRowid;
}

function getAllScans() {
  return getDB().prepare(`SELECT * FROM scans ORDER BY created_at DESC LIMIT 100`).all();
}

function getScanById(id) {
  return getDB().prepare(`SELECT * FROM scans WHERE id = ?`).get(id) || null;
}

function updateScan(id, status, lead_count) {
  getDB().prepare(`UPDATE scans SET status = ?, lead_count = ? WHERE id = ?`).run(status, lead_count, id);
}

function appendLog(id, msg) {
  const scan = getScanById(id);
  if (!scan) return;
  let log = [];
  try { log = JSON.parse(scan.log || '[]'); } catch {}
  log.push(`[${new Date().toLocaleTimeString('pl-PL')}] ${msg}`);
  if (log.length > 100) log.shift();
  getDB().prepare(`UPDATE scans SET log = ? WHERE id = ?`).run(JSON.stringify(log), id);
}

// ── Leads ──────────────────────────────────────────────────────────────────────

function insertLead(lead) {
  const d = getDB();
  const exists = d.prepare(`
    SELECT id FROM leads WHERE scan_id = ? AND (nip = ? OR name = ?)
  `).get(lead.scan_id, lead.nip || '__none__', lead.name);
  if (exists) return false;

  d.prepare(`
    INSERT INTO leads
      (scan_id, name, nip, krs, regon, city, voivodeship, address, industry, pkd_code,
       reg_date, has_website, website, phone, email, source, ai_score, ai_notes,
       ai_confidence, website_type, form)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    lead.scan_id, lead.name || '', lead.nip || '', lead.krs || '', lead.regon || '',
    lead.city || '', lead.voivodeship || '', lead.address || '',
    lead.industry || '', lead.pkd_code || '', lead.reg_date || '',
    lead.has_website ? 1 : 0, lead.website || '',
    lead.phone || '', lead.email || '', lead.source || '',
    lead.ai_score || 0, lead.ai_notes || '',
    lead.ai_confidence || '', lead.website_type || '', lead.form || ''
  );
  return true;
}

function getLeadsByScan(scan_id) {
  return getDB().prepare(`SELECT * FROM leads WHERE scan_id = ? ORDER BY ai_score DESC, id ASC`).all(scan_id);
}

function getLeadById(id) {
  return getDB().prepare(`SELECT * FROM leads WHERE id = ?`).get(id) || null;
}

function updateLeadStatus(id, contact_status, notes) {
  getDB().prepare(`UPDATE leads SET contact_status = ?, notes = ? WHERE id = ?`).run(contact_status, notes, id);
}

function getScanStats(scan_id) {
  const d = getDB();
  const total = d.prepare(`SELECT COUNT(*) as c FROM leads WHERE scan_id = ?`).get(scan_id)?.c || 0;
  const bez_strony = d.prepare(`SELECT COUNT(*) as c FROM leads WHERE scan_id = ? AND has_website = 0`).get(scan_id)?.c || 0;
  const z_emailem = d.prepare(`SELECT COUNT(*) as c FROM leads WHERE scan_id = ? AND email != ''`).get(scan_id)?.c || 0;
  const z_telefonem = d.prepare(`SELECT COUNT(*) as c FROM leads WHERE scan_id = ? AND phone != ''`).get(scan_id)?.c || 0;
  const z_kontaktem = d.prepare(`SELECT COUNT(*) as c FROM leads WHERE scan_id = ? AND (email != '' OR phone != '')`).get(scan_id)?.c || 0;
  const contacted = d.prepare(`SELECT COUNT(*) as c FROM leads WHERE scan_id = ? AND contact_status != 'new'`).get(scan_id)?.c || 0;
  const high_score = d.prepare(`SELECT COUNT(*) as c FROM leads WHERE scan_id = ? AND ai_score >= 70`).get(scan_id)?.c || 0;
  const z_data_rej = d.prepare(`SELECT COUNT(*) as c FROM leads WHERE scan_id = ? AND reg_date != ''`).get(scan_id)?.c || 0;
  return { total, bez_strony, z_emailem, z_telefonem, z_kontaktem, contacted, high_score, z_data_rej };
}

module.exports = {
  initDB, createScan, getAllScans, getScanById, updateScan, appendLog,
  insertLead, getLeadsByScan, getLeadById, updateLeadStatus, getScanStats,
};
