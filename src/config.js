'use strict';

const fs = require('fs');
const path = require('path');

function parseSimpleYaml(text) {
  const out = {};
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf(':');
    if (i < 0) continue;
    const key = line.slice(0, i).trim();
    let value = line.slice(i + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function resolveDir(value, base) {
  if (!value) return path.resolve(base);
  return path.isAbsolute(value) ? value : path.resolve(base, value);
}

function load() {
  const explicit = process.env.MSP_CONFIG;
  const candidates = [
    explicit,
    path.join(process.cwd(), 'server.yaml'),
    '/etc/msp-server/server.yaml',
  ].filter(Boolean);
  const file = candidates.find((p) => fs.existsSync(p)) || '';
  const raw = file ? parseSimpleYaml(fs.readFileSync(file, 'utf8')) : {};
  const base = file ? path.dirname(file) : process.cwd();

  const env = (name, fallback) => {
    const v = process.env[name];
    if (v === undefined || v === '') return fallback;
    if (/^\d+$/.test(v)) return Number(v);
    return v;
  };

  const dataDir = resolveDir(env('MSP_DATA_DIR', raw.dataDir || './data'), base);

  // 路径覆盖文件：由管理后台写入，config 加载时读取（独立于数据库，避免鸡生蛋）
  const pathsFile = path.join(dataDir, 'paths.json');
  let paths = {};
  try { paths = JSON.parse(fs.readFileSync(pathsFile, 'utf8')); } catch {}

  const config = {
    configFile: file,
    pathsFile,
    host: String(env('MSP_HOST', raw.host || '127.0.0.1')),
    port: Number(env('MSP_PORT', raw.port || 18753)),
    dataDir,
    mediaDir: paths.mediaDir ? resolveDir(paths.mediaDir, process.cwd()) : resolveDir(env('MSP_MEDIA_DIR', raw.mediaDir || './music'), base),
    lyricDir: paths.lyricDir ? resolveDir(paths.lyricDir, process.cwd()) : '',
    backupDir: paths.backupDir ? resolveDir(paths.backupDir, process.cwd()) : path.join(dataDir, 'backups'),
    allowOrigin: String(env('MSP_ALLOW_ORIGIN', raw.allowOrigin || '')),
    // S4：公网部署时由 Caddy/nginx 终止 TLS；这里只声明期望值并输出 HSTS 头
    publicUrl: String(env('MSP_PUBLIC_URL', raw.publicUrl || '')),
    hsts: env('MSP_HSTS', raw.hsts || 'disabled') !== 'disabled',
    hstsMaxAge: Number(env('MSP_HSTS_MAX_AGE', raw.hstsMaxAge || 31536000)),
    // 登录失败锁定策略（审计与权限复核用）
    lockThreshold: Number(env('MSP_LOCK_THRESHOLD', raw.lockThreshold || 10)),
    lockMinutes: Number(env('MSP_LOCK_MINUTES', raw.lockMinutes || 15)),
    dbPath: paths.dbPath ? resolveDir(paths.dbPath, process.cwd()) : path.join(dataDir, 'music-library.db'),
    secretPath: paths.secretPath ? resolveDir(paths.secretPath, process.cwd()) : path.join(dataDir, 'server.key'),
  };
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.mediaDir, { recursive: true });
  return config;
}

module.exports = { load };
