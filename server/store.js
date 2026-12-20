// Uncle Bone Logs — tiny SQLite store for parsed reports.
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const DATA_DIR = process.env.UNCLEBONE_DATA_DIR || path.resolve(process.cwd(), 'data')

let db = null

function openDb() {
  if (db) return db
  fs.mkdirSync(DATA_DIR, { recursive: true })
  db = new DatabaseSync(path.join(DATA_DIR, 'unclebone.db'))
  db.exec(`
    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      sort_time INTEGER NOT NULL,
      title TEXT NOT NULL,
      zone TEXT NOT NULL,
      file_name TEXT,
      duration_ms INTEGER NOT NULL,
      fight_count INTEGER NOT NULL,
      boss_kills INTEGER NOT NULL,
      boss_fights INTEGER NOT NULL,
      player_count INTEGER NOT NULL,
      size_bytes INTEGER NOT NULL,
      is_sample INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'upload',
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS reports_sort_time ON reports(sort_time DESC);
  `)
  const cols = db.prepare('PRAGMA table_info(reports)').all().map((r) => r.name)
  if (!cols.includes('source')) db.exec("ALTER TABLE reports ADD COLUMN source TEXT NOT NULL DEFAULT 'upload'")
  return db
}

function makeSummary(row) {
  return {
    id: row.id,
    createdAt: row.created_at,
    startTime: row.sort_time,
    title: row.title,
    zone: row.zone,
    fileName: row.file_name,
    durationMs: row.duration_ms,
    fightCount: row.fight_count,
    bossKills: row.boss_kills,
    bossFights: row.boss_fights,
    playerCount: row.player_count,
    sizeBytes: row.size_bytes,
    isSample: !!row.is_sample,
    source: row.source === 'warcraftlogs' ? 'warcraftlogs' : 'upload',
  }
}

const SUMMARY_COLS =
  'id, created_at, sort_time, title, zone, file_name, duration_ms, fight_count, boss_kills, boss_fights, player_count, size_bytes, is_sample, source'

export function listReports() {
  const rows = openDb().prepare(`SELECT ${SUMMARY_COLS} FROM reports ORDER BY is_sample DESC, sort_time DESC`).all()
  return rows.map(makeSummary)
}

export function getReport(id) {
  const row = openDb().prepare('SELECT data FROM reports WHERE id = ?').get(id)
  if (!row) return null
  try {
    return JSON.parse(row.data)
  } catch {
    return null
  }
}

export function getSummary(id) {
  const row = openDb().prepare(`SELECT ${SUMMARY_COLS} FROM reports WHERE id = ?`).get(id)
  return row ? makeSummary(row) : null
}

export function insertReport(report, opts = {}) {
  const id = opts.id || crypto.randomBytes(6).toString('hex')
  const createdAt = opts.createdAt || Date.now()
  const zone = report.zone || 'Unknown'
  if (opts.id && opts.replace !== false) {
    openDb().prepare('DELETE FROM reports WHERE id = ?').run(id)
  }
  const fights = report.fights || []
  const bossFights = fights.filter((f) => f.kind === 'boss').length
  const bossKills = fights.filter((f) => f.kind === 'boss' && f.status === 'kill').length
  const playerGuids = new Set()
  for (const f of fights) for (const p of f.damage || []) if (!p.pet) playerGuids.add(p.guid)
  for (const p of report.players || []) playerGuids.add(p.guid)
  const source = report.source === 'warcraftlogs' ? 'warcraftlogs' : 'upload'
  const out = {
    ...report,
    id,
    title: report.title || zone,
    zone,
    uploadedAt: createdAt,
    isSample: opts.isSample ?? !!opts.id,
  }
  const json = JSON.stringify(out)
  const sortTime = Number.isFinite(report.startTime) ? report.startTime : createdAt
  openDb()
    .prepare(
      `INSERT INTO reports (id, created_at, sort_time, title, zone, file_name, duration_ms, fight_count, boss_kills, boss_fights, player_count, size_bytes, is_sample, source, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      createdAt,
      sortTime,
      out.title,
      zone,
      report.fileName || null,
      report.durationMs || 0,
      fights.length,
      bossKills,
      bossFights,
      playerGuids.size,
      Buffer.byteLength(json),
      out.isSample ? 1 : 0,
      source,
      json,
    )
  return getSummary(id)
}

export function hasReport(id) {
  const row = openDb().prepare('SELECT 1 AS x FROM reports WHERE id = ?').get(id)
  return !!row
}

export function countReports() {
  return openDb().prepare('SELECT COUNT(*) AS n FROM reports').get().n
}

export default { listReports, getReport, getSummary, insertReport, hasReport, countReports }
