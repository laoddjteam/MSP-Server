'use strict';

const crypto = require('crypto');
const db = require('./db');

const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 32, maxmem: 64 * 1024 * 1024 };
const ACCESS_TTL = 15 * 60;
const REFRESH_TTL = 30 * 24 * 60 * 60;

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function unb64url(str) {
  return Buffer.from(String(str).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function loadSecret(path) {
  const buf = require('fs').readFileSync(path);
  if (buf.length < 32) throw new Error('server.key 太短，至少需要 32 字节');
  return buf.subarray(0, 64);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, SCRYPT.keylen, SCRYPT);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

function verifyPassword(password, user) {
  try {
    const expected = Buffer.from(user.pass_hash, 'hex');
    const actual = crypto.scryptSync(String(password), Buffer.from(user.salt, 'hex'), expected.length, SCRYPT);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch { return false; }
}

function sign(secret, payload, ttlSec, typ) {
  const body = { ...payload, typ, exp: db.now() + ttlSec, iat: db.now() };
  const encoded = b64url(JSON.stringify(body));
  const sig = b64url(crypto.createHmac('sha256', secret).update(encoded).digest());
  return `${encoded}.${sig}`;
}

function verify(secret, token, typ) {
  try {
    const [encoded, signature] = String(token || '').split('.');
    if (!encoded || !signature) return null;
    const expected = b64url(crypto.createHmac('sha256', secret).update(encoded).digest());
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const body = JSON.parse(unb64url(encoded).toString('utf8'));
    if (body.typ !== typ || !body.exp || body.exp < db.now()) return null;
    return body;
  } catch { return null; }
}

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function issueSession(user, deviceId, secret) {
  const sid = crypto.randomBytes(16).toString('hex');
  const base = { sub: user.id, sid, dev: deviceId, role: user.role };
  const refresh = sign(secret, base, REFRESH_TTL, 'r');
  db.createSession({
    id: sid,
    userId: user.id,
    deviceId,
    refreshHash: sha256(refresh),
    expiresAt: db.now() + REFRESH_TTL,
  });
  return {
    access_token: sign(secret, base, ACCESS_TTL, 'a'),
    refresh_token: refresh,
    expires_in: ACCESS_TTL,
    token_type: 'Bearer',
  };
}

function login(account, password, deviceId, secret) {
  let user = db.findUserByAccount(account);
  if (!user) {
    // 支持用绑定邮箱作为登录名
    const em = String(account || '').trim().toLowerCase();
    if (em.includes('@')) user = db.findUserByEmail(em);
  }
  if (!user || user.banned || !verifyPassword(password, user)) return null;
  return issueSession(user, String(deviceId || 'unknown').slice(0, 80), secret);
}

function refresh(refreshToken, secret) {
  const body = verify(secret, refreshToken, 'r');
  if (!body) return null;
  const session = db.getSession(body.sid);
  if (!session || session.revoked_at || session.expires_at < db.now()) {
    if (session && session.revoked_at) db.revokeAllSessions(body.sub);
    return null;
  }
  if (session.refresh_hash !== sha256(refreshToken)) {
    db.revokeSession(session.id);
    db.revokeAllSessions(body.sub);
    return null;
  }
  const user = db.findUserById(body.sub);
  if (!user || user.banned) return null;
  const base = { sub: user.id, sid: session.id, dev: session.device_id, role: user.role };
  const nextRefresh = sign(secret, base, REFRESH_TTL, 'r');
  db.updateSessionRefresh(session.id, sha256(nextRefresh), db.now() + REFRESH_TTL);
  return {
    access_token: sign(secret, base, ACCESS_TTL, 'a'),
    refresh_token: nextRefresh,
    expires_in: ACCESS_TTL,
    token_type: 'Bearer',
  };
}

function bearer(req) {
  const h = String(req.headers.authorization || '');
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1] : '';
}

function authenticate(req, secret) {
  const body = verify(secret, bearer(req), 'a');
  if (!body) return null;
  const session = db.getSession(body.sid);
  if (!session || session.revoked_at || session.expires_at < db.now()) return null;
  const user = db.findUserById(body.sub);
  if (!user) return null;
  return { user, session, claims: body };
}

module.exports = {
  loadSecret, hashPassword, verifyPassword, sign, verify, issueSession,
  login, refresh, bearer, authenticate, sha256, ACCESS_TTL, REFRESH_TTL,
};
