'use strict';

// 备份与恢复：把数据库与主密钥打包成 tar.gz，密钥文件用 0600。
// 零第三方依赖，tar 头部手写（标准 ustar）。

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const db = require('./db');

function backupsDir(cfg) {
  return path.join(cfg.dataDir, 'backups');
}

function tarHeader(name, size, mode = 0o644) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'utf8');
  h.write('0'.padStart(7, '0') + '\0', 108, 8, 'utf8');
  h.write('0'.padStart(7, '0') + '\0', 116, 8, 'utf8');
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'utf8');
  h.write((Math.floor(Date.now() / 1000)).toString(8).padStart(11, '0') + '\0', 136, 12, 'utf8');
  h.fill(0x20, 148, 156); // checksum 占位为空格
  h.write('0', 156, 1, 'utf8');
  h.write('ustar\0', 257, 6, 'utf8');
  h.write('00', 263, 2, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf8');
  return h;
}

function pack(files) {
  const chunks = [];
  for (const { name, data, mode } of files) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
    chunks.push(tarHeader(name, buf.length, mode));
    chunks.push(buf);
    const pad = (512 - (buf.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(chunks));
}

function unpack(buf) {
  const raw = zlib.gunzipSync(buf);
  const out = [];
  let off = 0;
  while (off + 512 <= raw.length) {
    const h = raw.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const name = h.subarray(0, 100).toString('utf8').split('\0')[0];
    if (!name) break;
    const size = parseInt(h.subarray(124, 136).toString('utf8').split('\0')[0], 8) || 0;
    off += 512;
    out.push({ name, data: raw.subarray(off, off + size) });
    off += size;
    const pad = (512 - (size % 512)) % 512;
    off += pad;
  }
  return out;
}

function create(cfg) {
  const dir = backupsDir(cfg);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const files = [];
  const manifest = { createdAt: new Date().toISOString(), files: [] };
  for (const [name, src] of [
    ['music-library.db', cfg.dbPath],
    ['server.key', cfg.secretPath],
    ['server.yaml', cfg.configFile],
  ]) {
    if (!src || !fs.existsSync(src)) continue;
    const data = fs.readFileSync(src);
    files.push({ name, data, mode: name === 'server.key' ? 0o600 : 0o644 });
    manifest.files.push({ name, bytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') });
  }
  files.push({ name: 'manifest.json', data: JSON.stringify(manifest, null, 2), mode: 0o644 });
  const target = path.join(dir, `backup-${stamp}.tar.gz`);
  fs.writeFileSync(target, pack(files), { mode: 0o600 });
  db.writeAudit({ action: 'backup.create', ok: true });
  return { ok: true, name: path.basename(target), bytes: fs.statSync(target).size, files: manifest.files };
}

function list(cfg) {
  const dir = backupsDir(cfg);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.tar.gz')).sort().reverse().map((f) => {
    const st = fs.statSync(path.join(dir, f));
    return { name: f, bytes: st.size, createdAt: st.mtime.toISOString() };
  });
}

function read(cfg, name) {
  const safe = path.basename(String(name || ''));
  if (!safe.endsWith('.tar.gz')) throw new Error('无效备份名');
  const file = path.join(backupsDir(cfg), safe);
  if (!fs.existsSync(file)) throw new Error('备份不存在');
  return fs.readFileSync(file);
}

function restore(cfg, buf) {
  const files = unpack(buf);
  const map = new Map(files.map((f) => [f.name, f.data]));
  const mf = map.get('manifest.json');
  const manifest = mf ? JSON.parse(mf.toString('utf8')) : null;
  if (!manifest || !Array.isArray(manifest.files)) throw new Error('备份格式无效');
  for (const entry of manifest.files) {
    const data = map.get(entry.name);
    if (!data) throw new Error(`备份缺少文件: ${entry.name}`);
    const sha = crypto.createHash('sha256').update(data).digest('hex');
    if (sha !== entry.sha256) throw new Error(`校验失败: ${entry.name}`);
  }
  // 校验通过后再写盘
  const targets = {
    'music-library.db': cfg.dbPath,
    'server.key': cfg.secretPath,
    'server.yaml': cfg.configFile,
  };
  for (const [name, target] of Object.entries(targets)) {
    const data = map.get(name);
    if (data && target) fs.writeFileSync(target, data, { mode: name === 'server.key' ? 0o600 : 0o644 });
  }
  db.writeAudit({ action: 'backup.restore', ok: true });
  return { ok: true, files: manifest.files.map((f) => f.name) };
}

module.exports = { create, list, read, restore, backupsDir };
