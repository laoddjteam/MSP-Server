'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const auth = require('../src/auth');

test('scrypt 哈希可验证，错误密码被拒绝', () => {
  const { hash, salt } = auth.hashPassword('correct horse battery staple');
  const user = { pass_hash: hash, salt };
  assert.equal(auth.verifyPassword('correct horse battery staple', user), true);
  assert.equal(auth.verifyPassword('wrong password', user), false);
});

test('token 签名与过期校验', () => {
  const secret = crypto.randomBytes(64);
  const token = auth.sign(secret, { sub: 'u1', sid: 's1', dev: 'd1' }, 60, 'a');
  const body = auth.verify(secret, token, 'a');
  assert.equal(body.sub, 'u1');
  assert.equal(auth.verify(secret, token, 'r'), null);

  const expired = auth.sign(secret, { sub: 'u1', sid: 's1' }, -1, 'a');
  assert.equal(auth.verify(secret, expired, 'a'), null);

  const tampered = token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a');
  assert.equal(auth.verify(secret, tampered, 'a'), null);
});
