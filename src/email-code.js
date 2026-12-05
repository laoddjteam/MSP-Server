'use strict';

// 邮箱验证码：发送、校验。配置与凭据由网关从保险箱/设置中读取后传入。
// 验证码本身只存哈希，不明文落库。

const crypto = require('crypto');
const db = require('./db');
const mailer = require('./mailer');

const PURPOSE = { LOGIN: 'login', BIND: 'bind' };
const TTL = 5 * 60;          // 5 分钟
const RESEND_GAP = 60;       // 60 秒重发间隔
const MAX_ATTEMPTS = 5;

function normalize(email) { return String(email || '').trim().toLowerCase(); }

function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

function hash(code, email, purpose, secret) {
  return crypto.createHmac('sha256', secret).update(`${purpose}:${email}:${code}`).digest('hex');
}

function issue(email, purpose, secret) {
  const e = normalize(email);
  if (!validEmail(e)) throw Object.assign(new Error('邮箱格式不正确'), { code: 'E_BAD_EMAIL' });

  const now = db.now();
  const prev = db.getEmailCode(e, purpose);
  if (prev && prev.expires_at > now && now - (prev.expires_at - TTL) < RESEND_GAP) {
    throw Object.assign(new Error('请 60 秒后再发送'), { code: 'E_TOO_SOON' });
  }

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  db.putEmailCode(e, purpose, hash(code, e, purpose, secret), now + TTL);
  return code;
}

async function send(email, purpose, secret, smtp, code) {
  const e = normalize(email);
  const subject = purpose === PURPOSE.LOGIN ? 'MSP Music 登录验证码' : 'MSP Music 邮箱绑定验证码';
  const text = `您的验证码是 ${code}，${TTL / 60} 分钟内有效。如非本人操作请忽略。`;
  await mailer.send(smtp, e, subject, text);
}

function verify(email, purpose, code, secret) {
  const e = normalize(email);
  const rec = db.getEmailCode(e, purpose);
  if (!rec) return { ok: false, reason: 'no_code' };
  const now = db.now();
  if (rec.expires_at < now) {
    db.deleteEmailCode(e, purpose);
    return { ok: false, reason: 'expired' };
  }
  if (rec.attempts >= MAX_ATTEMPTS) {
    db.deleteEmailCode(e, purpose);
    return { ok: false, reason: 'too_many' };
  }
  const expected = hash(String(code || '').trim(), e, purpose, secret);
  const a = Buffer.from(expected), b = Buffer.from(rec.code_hash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    db.bumpEmailCodeAttempts(e, purpose);
    return { ok: false, reason: 'wrong' };
  }
  db.deleteEmailCode(e, purpose);
  return { ok: true };
}

module.exports = { PURPOSE, TTL, validEmail, issue, send, verify };
