#!/usr/bin/env node
'use strict';

// S4 恢复：先校验 manifest 中的 sha256，再覆盖现有文件。用法：
//   node bin/restore.js --from /var/backups/msp/<时间戳> [--yes]

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../src/config');

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

function main() {
  const from = path.resolve(arg('from'));
  const manifestPath = path.join(from, 'manifest.json');
  if (!fs.existsSync(manifestPath)) throw new Error(`备份清单不存在: ${manifestPath}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  for (const item of manifest.files) {
    const file = path.join(from, item.name);
    if (!fs.existsSync(file)) throw new Error(`备份文件缺失: ${item.name}`);
    const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (hash !== item.sha256) throw new Error(`备份校验失败: ${item.name}`);
  }
  if (!process.argv.includes('--yes')) {
    console.log('[restore] 校验通过。确认覆盖请加 --yes');
    console.log(`[restore] 备份时间: ${manifest.createdAt}`);
    return;
  }
  const cfg = config.load();
  const targets = {
    'music-library.db': cfg.dbPath,
    'server.key': cfg.secretPath,
    'server.yaml': cfg.configFile,
  };
  for (const item of manifest.files) {
    const dest = targets[item.name];
    if (!dest) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(from, item.name), dest);
    if (item.name === 'server.key') fs.chmodSync(dest, 0o600);
    console.log(`[restore] 已恢复 ${item.name} -> ${dest}`);
  }
  console.log('[restore] 完成。请重启服务并调用 /api/v1/health 验收。');
}

if (require.main === module) main();
module.exports = { main };
