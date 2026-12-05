'use strict';

const crypto = require('crypto');
const db = require('./db');

function userKey(secret, userId) {
  return crypto.createHmac('sha256', secret).update(`vault:${userId}`).digest();
}

function encrypt(secret, userId, plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', userKey(secret, userId), iv);
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return { ciphertext: ciphertext.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}

function decrypt(secret, userId, blob) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', userKey(secret, userId), Buffer.from(blob.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(blob.ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

function put(secret, userId, provider, plaintext) {
  const blob = encrypt(secret, userId, plaintext);
  db.putCredential(userId, provider, blob);
  return true;
}

function get(secret, userId, provider) {
  const blob = db.getCredential(userId, provider);
  return blob ? decrypt(secret, userId, blob) : '';
}

module.exports = { encrypt, decrypt, put, get };
