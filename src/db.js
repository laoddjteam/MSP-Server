'use strict';

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (e) {
  throw new Error(`[msp-server] 需要 Node.js 22.5+（内置 node:sqlite），当前为 ${process.version}。请升级 Node 后重试。`);
}

let db = null;
let dbPath = '';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  pass_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  refresh_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS credentials (
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  tag TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, provider)
);
CREATE TABLE IF NOT EXISTS tracks (
  track_key TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  folder TEXT,
  name TEXT,
  ext TEXT,
  title TEXT,
  artist TEXT,
  album TEXT,
  duration REAL,
  size INTEGER,
  mtime REAL,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tracks_title ON tracks(title);
CREATE TABLE IF NOT EXISTS favorites (
  user_id TEXT NOT NULL,
  track_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, track_key)
);
CREATE TABLE IF NOT EXISTS play_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  track_key TEXT NOT NULL,
  played_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  user_id TEXT,
  action TEXT NOT NULL,
  ip TEXT NOT NULL,
  ua TEXT NOT NULL,
  ok INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS email_codes (
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  purpose TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (email, purpose)
);
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_codes_exp ON email_codes(expires_at);
CREATE TABLE IF NOT EXISTS lyric_index (
  track_key TEXT NOT NULL,
  lrc_path TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  artist TEXT NOT NULL DEFAULT '',
  imported_at INTEGER NOT NULL,
  PRIMARY KEY (track_key, lrc_path)
);
CREATE INDEX IF NOT EXISTS idx_lyric_index_title ON lyric_index(title);
PRAGMA user_version = 3;
`;

function init(cfg) {
  if (db) return db;
  db = new DatabaseSync(cfg.dbPath);
  dbPath = cfg.dbPath;
  db.exec('PRAGMA journal_mode = WAL;');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  db.exec(SCHEMA);
  // v2：users 增加邮箱字段（幂等迁移）
  if (version < 2) {
    const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
    if (!cols.includes('email')) db.exec('ALTER TABLE users ADD COLUMN email TEXT NOT NULL DEFAULT ""');
    if (!cols.includes('email_verified')) db.exec('ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0');
    db.exec('PRAGMA user_version = 2');
  }
  if (version < 3) {
    const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
    if (!cols.includes('banned')) db.exec('ALTER TABLE users ADD COLUMN banned INTEGER NOT NULL DEFAULT 0');
    if (!cols.includes('banned_at')) db.exec('ALTER TABLE users ADD COLUMN banned_at INTEGER');
    db.exec('PRAGMA user_version = 3');
  }
  return db;
}

// ── 应用设置（SMTP、刮削配置等）──
function getSetting(key) {
  const r = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(String(key));
  return r ? r.value : '';
}
function setSetting(key, value) {
  db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(String(key), String(value), now());
}
function listSettings() {
  return db.prepare('SELECT key, value, updated_at FROM app_settings ORDER BY key').all();
}
function findUserByEmail(email) {
  return db.prepare('SELECT * FROM users WHERE email = ? LIMIT 1').get(String(email || '').toLowerCase()) || null;
}
function setUserEmail(userId, email, verified) {
  db.prepare('UPDATE users SET email = ?, email_verified = ? WHERE id = ?')
    .run(String(email || '').toLowerCase(), verified ? 1 : 0, String(userId));
}

// ── 邮箱验证码 ──
function getEmailCode(email, purpose) {
  return db.prepare('SELECT * FROM email_codes WHERE email = ? AND purpose = ?')
    .get(String(email), String(purpose)) || null;
}
function putEmailCode(email, purpose, codeHash, expiresAt) {
  db.prepare(`INSERT INTO email_codes (email, code_hash, purpose, expires_at, attempts)
              VALUES (?, ?, ?, ?, 0)
              ON CONFLICT(email, purpose) DO UPDATE SET
                code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0`)
    .run(String(email), String(codeHash), String(purpose), Number(expiresAt));
}
function bumpEmailCodeAttempts(email, purpose) {
  db.prepare('UPDATE email_codes SET attempts = attempts + 1 WHERE email = ? AND purpose = ?')
    .run(String(email), String(purpose));
}
function deleteEmailCode(email, purpose) {
  db.prepare('DELETE FROM email_codes WHERE email = ? AND purpose = ?').run(String(email), String(purpose));
}
function hasColumn(table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

// ── 本地歌词索引 ──
function addLyricIndex(trackKey, lrcPath, title, artist) {
  db.prepare(`INSERT INTO lyric_index (track_key, lrc_path, title, artist, imported_at)
              VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(track_key, lrc_path) DO UPDATE SET title = excluded.title, artist = excluded.artist`)
    .run(String(trackKey), String(lrcPath), String(title || ''), String(artist || ''), now());
}
function findLyricByTitle(title, artist) {
  const t = String(title || '').trim();
  if (!t) return null;
  const pat = '%' + t + '%';
  // 双向 LIKE（lrc 文件名常带后缀/序号/feat. 等），歌手相同者优先
  return db.prepare(`SELECT lrc_path, title AS lrc_title, artist AS lrc_artist FROM lyric_index
                     WHERE title LIKE ? COLLATE NOCASE OR ? LIKE ('%' || title || '%') COLLATE NOCASE
                     ORDER BY (artist = ? COLLATE NOCASE) DESC, LENGTH(title) ASC, imported_at DESC LIMIT 1`)
    .get(pat, t, String(artist || '')) || null;
}
function listLyricIndex(limit = 3000) {
  return db.prepare('SELECT track_key, lrc_path, title, artist FROM lyric_index ORDER BY imported_at DESC LIMIT ?')
    .all(Math.min(Math.max(Number(limit) || 3000, 1), 5000));
}
function findLyricByTrack(trackKey) {
  return db.prepare('SELECT lrc_path FROM lyric_index WHERE track_key = ? LIMIT 1').get(String(trackKey)) || null;
}
function countLyrics() {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM lyric_index').get().n);
}

function close() {
  if (db) { db.close(); db = null; }
}

function now() { return Math.floor(Date.now() / 1000); }

function ownerExists() {
  return !!db.prepare('SELECT id FROM users WHERE role = ? LIMIT 1').get('owner');
}

function createUser({ id, account, displayName, passHash, salt, role, email }) {
  db.prepare(`INSERT INTO users (id, account, display_name, pass_hash, salt, role, email, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, account, displayName || '', passHash, salt, role || 'member',
         String(email || '').trim().toLowerCase(), now());
  return findUserByAccount(account);
}

function findUserByAccount(account) {
  return db.prepare('SELECT * FROM users WHERE account = ?').get(String(account || '')) || null;
}

function findUserById(id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(String(id || '')) || null;
}

function listUsers() {
  return db.prepare(`SELECT id, account, display_name, role, email, email_verified, banned, banned_at, created_at
                     FROM users ORDER BY created_at`).all();
}
function setUserBanned(userId, banned) {
  db.prepare('UPDATE users SET banned = ?, banned_at = ? WHERE id = ?')
    .run(banned ? 1 : 0, banned ? now() : null, String(userId));
}
function isBanned(userId) {
  const r = db.prepare('SELECT banned FROM users WHERE id = ?').get(String(userId));
  return !!(r && r.banned);
}
function deleteUser(userId) {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM favorites WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM play_history WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM credentials WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM email_codes WHERE email = (SELECT email FROM users WHERE id = ?)').run(userId);
    db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    db.exec('COMMIT');
    return true;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
function setUserRole(userId, role) {
  if (!['owner', 'member', 'guest'].includes(role)) throw new Error('无效角色');
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, userId);
}
function updateUserPassword(userId, hash, salt) {
  db.prepare('UPDATE users SET pass_hash = ?, salt = ? WHERE id = ?').run(hash, salt, userId);
}
function ownerCount() {
  return Number(db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner'").get().n);
}
function deleteTrack(trackKey) {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM favorites WHERE track_key = ?').run(trackKey);
    db.prepare('DELETE FROM play_history WHERE track_key = ?').run(trackKey);
    db.prepare('DELETE FROM tracks WHERE track_key = ?').run(trackKey);
    db.exec('COMMIT');
    return true;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
function allSessions() {
  return db.prepare(`SELECT s.id, s.device_id, s.expires_at, s.revoked_at, u.account
                     FROM sessions s LEFT JOIN users u ON u.id = s.user_id
                     ORDER BY s.expires_at DESC LIMIT 200`).all();
}
function systemStats() {
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  return {
    dbSize: fsExistsSize(dbPath) || 0,
    tracks: one('SELECT COUNT(*) AS n FROM tracks').n,
    users: one('SELECT COUNT(*) AS n FROM users').n,
    activeSessions: one('SELECT COUNT(*) AS n FROM sessions WHERE revoked_at IS NULL AND expires_at > ?', now()).n,
    totalSessions: one('SELECT COUNT(*) AS n FROM sessions').n,
    credentials: one('SELECT COUNT(*) AS n FROM credentials').n,
    auditTotal: one('SELECT COUNT(*) AS n FROM audit').n,
    failures24h: one('SELECT COUNT(*) AS n FROM audit WHERE ok = 0 AND ts > ?', now() - 86400).n,
  };
}
function fsExistsSize(p) {
  try { return require('fs').statSync(p).size; } catch { return 0; }
}

function createSession(session) {
  db.prepare(`INSERT INTO sessions (id, user_id, device_id, refresh_hash, expires_at, revoked_at)
              VALUES (?, ?, ?, ?, ?, NULL)`)
    .run(session.id, session.userId, session.deviceId, session.refreshHash, session.expiresAt);
}

function getSession(id) {
  return db.prepare('SELECT * FROM sessions WHERE id = ?').get(String(id || '')) || null;
}

function updateSessionRefresh(id, refreshHash, expiresAt) {
  return db.prepare('UPDATE sessions SET refresh_hash = ?, expires_at = ? WHERE id = ?')
    .run(refreshHash, expiresAt, id);
}

function revokeSession(id) {
  return db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now(), id);
}

function revokeAllSessions(userId) {
  return db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now(), userId);
}

function listDevices(userId) {
  return db.prepare(`SELECT device_id AS id, expires_at, revoked_at FROM sessions
                     WHERE user_id = ? ORDER BY expires_at DESC`).all(userId);
}

function putCredential(userId, provider, blob) {
  db.prepare(`INSERT INTO credentials (user_id, provider, ciphertext, iv, tag, updated_at)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(user_id, provider) DO UPDATE SET
                ciphertext = excluded.ciphertext, iv = excluded.iv,
                tag = excluded.tag, updated_at = excluded.updated_at`)
    .run(userId, provider, blob.ciphertext, blob.iv, blob.tag, now());
}

function getCredential(userId, provider) {
  return db.prepare('SELECT * FROM credentials WHERE user_id = ? AND provider = ?')
    .get(userId, provider) || null;
}

function credentialStatus(userId, provider) {
  return !!db.prepare('SELECT 1 FROM credentials WHERE user_id = ? AND provider = ?').get(userId, provider);
}

function upsertTracks(rows) {
  const stmt = db.prepare(`INSERT INTO tracks
      (track_key, path, folder, name, ext, title, artist, album, duration, size, mtime, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(track_key) DO UPDATE SET
      path = excluded.path, folder = excluded.folder, name = excluded.name,
      ext = excluded.ext, title = excluded.title, artist = excluded.artist,
      album = excluded.album, duration = excluded.duration, size = excluded.size,
      mtime = excluded.mtime, updated_at = excluded.updated_at`);
  let count = 0;
  db.exec('BEGIN');
  try {
    for (const t of rows) {
      stmt.run(t.track_key, t.path, t.folder, t.name, t.ext, t.title, t.artist,
        t.album, t.duration || 0, t.size || 0, t.mtime || 0, now());
      count++;
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return count;
}

function trackCount() {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM tracks').get().n);
}

function publicTrack(row) {
  if (!row) return null;
  return {
    id: row.track_key,
    title: row.title || row.name || '',
    artist: row.artist || '',
    album: row.album || '',
    duration: row.duration || 0,
    ext: row.ext || '',
    size: row.size || 0,
  };
}

function listTracks({ limit = 100, cursor = '', q = '' } = {}) {
  const lim = Math.min(1000, Math.max(1, Number(limit) || 100));
  const rows = q
    ? db.prepare(`SELECT * FROM tracks WHERE title LIKE ? OR artist LIKE ? OR album LIKE ?
                  ORDER BY track_key LIMIT ?`).all(`%${q}%`, `%${q}%`, `%${q}%`, lim)
    : db.prepare(`SELECT * FROM tracks ORDER BY track_key LIMIT ?`).all(lim);
  return { tracks: rows.map(publicTrack), nextCursor: rows.length === lim ? rows[rows.length - 1].track_key : '' };
}

function getTrack(id) {
  return db.prepare('SELECT * FROM tracks WHERE track_key = ?').get(String(id || '')) || null;
}
function listRawTracks(limit = 100) {
  return db.prepare('SELECT * FROM tracks ORDER BY track_key LIMIT ?')
    .all(Math.min(500, Math.max(1, Number(limit) || 100)));
}

function addFavorite(userId, trackKey) {
  db.prepare(`INSERT OR IGNORE INTO favorites (user_id, track_key, created_at) VALUES (?, ?, ?)`)
    .run(userId, trackKey, now());
}

function removeFavorite(userId, trackKey) {
  db.prepare('DELETE FROM favorites WHERE user_id = ? AND track_key = ?').run(userId, trackKey);
}

function listFavorites(userId) {
  return db.prepare(`SELECT t.* FROM favorites f JOIN tracks t ON t.track_key = f.track_key
                     WHERE f.user_id = ? ORDER BY f.created_at DESC LIMIT 200`).all(userId).map(publicTrack);
}

function addHistory(userId, trackKey) {
  db.prepare('INSERT INTO play_history (user_id, track_key, played_at) VALUES (?, ?, ?)')
    .run(userId, trackKey, now());
}

function listHistory(userId) {
  return db.prepare(`SELECT t.* FROM play_history h JOIN tracks t ON t.track_key = h.track_key
                     WHERE h.user_id = ? ORDER BY h.played_at DESC LIMIT 200`).all(userId).map(publicTrack);
}

function writeAudit({ userId, action, ip, ua, ok }) {
  db.prepare('INSERT INTO audit (ts, user_id, action, ip, ua, ok) VALUES (?, ?, ?, ?, ?, ?)')
    .run(now(), userId || '', String(action).slice(0, 80), String(ip || '').slice(0, 64),
      String(ua || '').slice(0, 200), ok ? 1 : 0);
}

/** 只读查询（供 bin/audit.js 等运维工具使用；禁止外部传任意 SQL） */
function queryAudit(limit = 100) {
  return db.prepare('SELECT ts, user_id, action, ip, ua, ok FROM audit ORDER BY ts DESC LIMIT ?')
    .all(Math.max(1, Math.min(Number(limit) || 100, 1000)));
}

/** 管理后台概览：一次性汇总统计，避免多次往返 */
function overview() {
  const one = (sql, ...args) => db.prepare(sql).get(...args).n;
  return {
    users: one('SELECT COUNT(*) AS n FROM users'),
    tracks: one('SELECT COUNT(*) AS n FROM tracks'),
    sessions: one('SELECT COUNT(*) AS n FROM sessions WHERE revoked_at IS NULL AND expires_at > ?', now()),
    favorites: one('SELECT COUNT(*) AS n FROM favorites'),
    history: one('SELECT COUNT(*) AS n FROM play_history'),
    failedLogins24h: one("SELECT COUNT(*) AS n FROM audit WHERE action = 'login' AND ok = 0 AND ts > ?", now() - 86400),
    credentials: one('SELECT COUNT(*) AS n FROM credentials'),
  };
}

module.exports = {
  init, close, now, ownerExists, createUser, findUserByAccount, findUserById, listUsers, queryAudit, overview,
  getSetting, setSetting, listSettings, findUserByEmail, setUserEmail,
  getEmailCode, putEmailCode, bumpEmailCodeAttempts, deleteEmailCode, hasColumn, listRawTracks,
  deleteUser, setUserRole, updateUserPassword, ownerCount, deleteTrack, allSessions, systemStats,
  setUserBanned, isBanned, addLyricIndex, findLyricByTitle, findLyricByTrack, countLyrics, listLyricIndex,
  createSession, getSession, updateSessionRefresh, revokeSession, revokeAllSessions, listDevices,
  putCredential, getCredential, credentialStatus,
  upsertTracks, trackCount, listTracks, getTrack, publicTrack,
  allTracks: () => db.prepare('SELECT * FROM tracks').all(),
  pruneTracks: (keys) => keys.forEach(deleteTrack),
  migrateTrackRefs: (fromKey, toKey) => {
    try {
      db.prepare('UPDATE favorites SET track_key = ? WHERE track_key = ? AND song_id NOT IN (SELECT song_id FROM favorites WHERE track_key = ?)').run(toKey, fromKey, toKey);
      db.prepare('UPDATE play_history SET track_key = ? WHERE track_key = ?').run(toKey, fromKey);
    } catch { /* ignore */ }
  },
  setAlbum: (key, album) => { try { db.prepare('UPDATE tracks SET album = ? WHERE track_key = ?').run(album, key); } catch { /* ignore */ } },
  updateTrackPath: (key, p) => { try { db.prepare('UPDATE tracks SET path = ?, folder = ? WHERE track_key = ?').run(p, require('path').dirname(p), key); } catch { /* ignore */ } },
  updateDurations: (list) => {
    const st = db.prepare('UPDATE tracks SET duration = ? WHERE track_key = ?');
    for (const it of list) { try { st.run(Math.round(it.duration), it.track_key); } catch { /* ignore */ } }
  },
  addFavorite, removeFavorite, listFavorites, addHistory, listHistory, writeAudit,
};
