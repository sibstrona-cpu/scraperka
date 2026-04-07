'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '.env') });

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const path = require('path');

const logger = require('./modules/logger');
const db = require('./database/db');
const { runScan } = require('./modules/scraper');
const { exportToExcel } = require('./modules/exporter');

db.initDB();

const app = express();
const PORT = process.env.PORT || 3333;

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(rateLimit({ windowMs: 15 * 60 * 1000, max: 200, standardHeaders: true, legacyHeaders: false }));
app.use(express.static(path.join(__dirname, 'public')));

// ── Active jobs ────────────────────────────────────────────────────────────────
const activeJobs = new Map(); // scan_id → 'running' | 'done' | 'error'

// ── GET / ──────────────────────────────────────────────────────────────────────
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// Mount all API routes under /api
const router = require('express').Router();
app.use('/api', router);

// ── GET /api/scans ─────────────────────────────────────────────────────────────
router.get('/scans', (req, res) => {
  try { res.json(db.getAllScans()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// ── POST /api/scan — start new scan ───────────────────────────────────────────
router.post('/scan', (req, res) => {
  const { city = '', voivodeship = '', industry = '', pkd = '', days = 60, bez_strony = true } = req.body;

  if (!city && !voivodeship && !industry && !pkd) {
    return res.status(400).json({ error: 'Podaj co najmniej: miasto, województwo lub branżę' });
  }

  const scan_id = db.createScan({ city, voivodeship, industry, pkd, days, bez_strony });
  activeJobs.set(scan_id, 'running');

  res.status(202).json({ scan_id, message: 'Skan rozpoczęty' });

  // Run async
  runScan(scan_id, { city, voivodeship, industry, pkd, days: Number(days), bez_strony })
    .then(saved => {
      activeJobs.set(scan_id, 'done');
      logger.info(`[Server] Skan #${scan_id} gotowy: ${saved} leadów`);
    })
    .catch(err => {
      activeJobs.set(scan_id, 'error');
      db.updateScan(scan_id, 'error', 0);
      logger.error(`[Server] Skan #${scan_id} błąd: ${err.message}`);
    });
});

// ── GET /api/scan/:id ──────────────────────────────────────────────────────────
router.get('/scan/:id', (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const scan = db.getScanById(id);
    if (!scan) return res.status(404).json({ error: 'Nie znaleziono' });
    const log = (() => { try { return JSON.parse(scan.log || '[]'); } catch { return []; } })();
    res.json({ ...scan, log, job_status: activeJobs.get(id) || scan.status });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /api/scan/:id/leads ────────────────────────────────────────────────────
router.get('/scan/:id/leads', (req, res) => {
  try {
    const leads = db.getLeadsByScan(parseInt(req.params.id));
    res.json(leads);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /api/scan/:id/stats ────────────────────────────────────────────────────
router.get('/scan/:id/stats', (req, res) => {
  try { res.json(db.getScanStats(parseInt(req.params.id))); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /api/scan/:id/export ───────────────────────────────────────────────────
router.get('/scan/:id/export', async (req, res) => {
  try {
    const filepath = await exportToExcel(parseInt(req.params.id));
    res.download(filepath, require('path').basename(filepath));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── PATCH /api/lead/:id/status ─────────────────────────────────────────────────
router.patch('/lead/:id/status', (req, res) => {
  try {
    const { status, notes } = req.body;
    const valid = ['new', 'contacted', 'interested', 'signed', 'rejected'];
    if (!valid.includes(status)) return res.status(400).json({ error: 'Nieprawidłowy status' });
    db.updateLeadStatus(parseInt(req.params.id), status, notes || '');
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /api/lead/:id ──────────────────────────────────────────────────────────
router.get('/lead/:id', (req, res) => {
  try {
    const lead = db.getLeadById(parseInt(req.params.id));
    if (!lead) return res.status(404).json({ error: 'Nie znaleziono' });
    res.json(lead);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /api/scan/:id/stream — SSE real-time ──────────────────────────────────
router.get('/scan/:id/stream', (req, res) => {
  const id = parseInt(req.params.id);
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();

  let lastLen = 0;

  const send = () => {
    const scan = db.getScanById(id);
    if (!scan) { res.end(); return; }
    const log = (() => { try { return JSON.parse(scan.log || '[]'); } catch { return []; } })();
    const newLines = log.slice(lastLen);
    lastLen = log.length;
    const jobStatus = activeJobs.get(id) || scan.status;
    res.write(`data: ${JSON.stringify({ status: jobStatus, log: newLines, lead_count: scan.lead_count })}\n\n`);
    if (jobStatus === 'done' || jobStatus === 'error') { clearInterval(timer); res.end(); }
  };

  const timer = setInterval(send, 1500);
  send();
  req.on('close', () => clearInterval(timer));
});

// ── GET /api/system/status ────────────────────────────────────────────────────
router.get('/system/status', (req, res) => {
  res.json({
    claude: !!process.env.ANTHROPIC_API_KEY,
    google_places: !!process.env.GOOGLE_SEARCH_KEY,
    ceidg: !!process.env.CEIDG_API_KEY,
    krs: true,
  });
});

// ── Start — auto-detect free port ─────────────────────────────────────────────
function startServer(port = 3333) {
  port = Number(port);
  const server = app.listen(port, () => {
    const line = '═'.repeat(56);
    console.log(`\n${line}`);
    console.log(`  SCRAPERKA v3.0 — Leady KRS/CEIDG + Claude AI + Enricher`);
    console.log(`${line}`);
    console.log(`  Adres:       http://localhost:${port}`);
    console.log(`  Claude AI:   ${process.env.ANTHROPIC_API_KEY ? '✅ Aktywny (jedyny AI)' : '⚪ Brak klucza'}`);
    console.log(`  Google:      ${process.env.GOOGLE_SEARCH_KEY ? '✅ Aktywny' : '⚪ Brak klucza'}`);
    console.log(`  CEIDG API:   ${process.env.CEIDG_API_KEY ? '✅ Aktywny' : '⚪ Brak klucza'}`);
    console.log(`  KRS API:     ✅ Aktywny (bez klucza)`);
    console.log(`  Enricher:    ✅ Aktywny (DDG, PanoramaFirm, PKT, rejestr.io, Aleo, Bing)`);
    console.log(`${line}\n`);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`  Port ${port} zajęty — próbuję ${port + 1}...`);
      startServer(port + 1);
    } else {
      throw err;
    }
  });
}

startServer(PORT);

module.exports = app;
