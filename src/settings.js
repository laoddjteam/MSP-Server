'use strict';

// 服务端设置：普通配置明文存 app_settings，敏感项（SMTP 密码）经 AES-256-GCM 加密。
const db = require('./db');
const vault = require('./vault');

const SMTP_MAP = {
  enabled: 'smtpEnabled', host: 'smtpHost', port: 'smtpPort',
  secure: 'smtpSecure', user: 'smtpUser', from: 'smtpFrom', allowPlain: 'smtpAllowPlain',
};

function smtp(secret) {
  const get = (k) => db.getSetting(k);
  const passBlob = db.getSetting('smtpPasswordEnc');
  let password = '';
  if (passBlob) {
    try { password = vault.decrypt(secret, '__server__', JSON.parse(passBlob)); }
    catch { password = ''; }
  }
  return {
    enabled: get('smtpEnabled') === 'true',
    host: get('smtpHost'),
    port: Number(get('smtpPort')) || 587,
    secure: get('smtpSecure') === 'true',
    user: get('smtpUser'),
    password,
    allowPlain: get('smtpAllowPlain') === 'true',
    from: get('smtpFrom') || get('smtpUser'),
  };
}

function setSmtp(secret, body) {
  for (const [field, key] of Object.entries(SMTP_MAP)) {
    if (Object.prototype.hasOwnProperty.call(body, field)) db.setSetting(key, String(body[field]));
  }
  if (Object.prototype.hasOwnProperty.call(body, 'password')) {
    const blob = vault.encrypt(secret, '__server__', String(body.password));
    db.setSetting('smtpPasswordEnc', JSON.stringify(blob));
  }
  return smtp(secret);
}

function scrape() {
  const num = (k, d) => Number(db.getSetting(k) || d);
  const bool = (k, d) => {
    const v = db.getSetting(k);
    return v === '' ? d : v === 'true';
  };
  return {
    enabled: bool('scrapeEnabled', true),
    sources: String(db.getSetting('scrapeSources') || 'qq,netease,kugou,bilibili'),
    cover: bool('scrapeCover', true),
    lyrics: bool('scrapeLyrics', true),
    concurrency: Math.max(1, Math.min(num('scrapeConcurrency', 4), 16)),
    autoOnScan: bool('scrapeAutoOnScan', false),
    organize: bool('scrapeOrganize', false),
  };
}

function setScrape(body) {
  // 外部用短字段名（enabled/sources/...），内部存带 scrape 前缀的键
  const map = {
    enabled: 'scrapeEnabled', sources: 'scrapeSources', cover: 'scrapeCover',
    lyrics: 'scrapeLyrics', concurrency: 'scrapeConcurrency', autoOnScan: 'scrapeAutoOnScan', organize: 'scrapeOrganize',
  };
  for (const [field, key] of Object.entries(map)) {
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      const v = body[field];
      db.setSetting(key, typeof v === 'boolean' ? String(v) : String(v));
    }
  }
  return scrape();
}

function setLyricDir(dir) {
  db.setSetting('lyricDir', String(dir || '').trim());
  return get('lyricDir');
}
function get(key) { return db.getSetting(key); }

function publicSettings(secret) {
  const s = smtp(secret);
  return {
    smtp: { enabled: s.enabled, host: s.host, port: s.port, secure: s.secure, allowPlain: s.allowPlain, user: s.user, from: s.from, hasPassword: !!s.password },
    scrape: scrape(),
    lyricDir: get('lyricDir'),
    lyricCount: require('./db').countLyrics(),
  };
}

module.exports = { smtp, setSmtp, scrape, setScrape, publicSettings, setLyricDir, get };
