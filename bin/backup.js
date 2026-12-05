#!/usr/bin/env node
'use strict';

// S4 备份：DB 与密钥分开输出，密钥文件 0600。用法：
//   node bin/backup.js --dir /var/backups/msp
//   node bin/restore.js --from /var/backups/msp/<时间戳>

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../src/config');

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

function main() {
  const cfg = config.load();
  const dir = path.resolve(arg('dir', path.join(cfg.dataDir, 'backups')));
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(dir, stamp);
  fs.mkdirSync(target, { recursive: false, mode: 0o700 });

  const files = [
    ['music-library.db', cfg.dbPath],
    ['server.key', cfg.secretPath],
    ['server.yaml', cfg.configFile],
  ];
  const manifest = { createdAt: new Date().toISOString(), files: [] };
  for (const [name, src] of files) {
    if (!src || !fs.existsSync(src)) continue;
    const data = fs.readFileSync(src);
    const dest = path.join(target, name);
    fs.writeFileSync(dest, data, { mode: name === 'server.key' ? 0o600 : 0o644 });
    manifest.files.push({ name, bytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') });
  }
  fs.writeFileSync(path.join(target, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`[backup] 已备份 ${manifest.files.length} 个文件到 ${target}`);
  console.log('[backup] 请离线加密保存 server.key，切勿与数据库放在同一处。');
}

if (require.main === module) main();
module.exports = { main };
