'use strict';

const fs = require('fs');
const crypto = require('crypto');
const config = require('../src/config');
const db = require('../src/db');
const auth = require('../src/auth');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : '';
}

function main() {
  const cfg = config.load();
  db.init(cfg);

  if (!fs.existsSync(cfg.secretPath)) {
    fs.writeFileSync(cfg.secretPath, crypto.randomBytes(64), { mode: 0o600 });
    console.log(`[setup] 已生成主密钥 ${cfg.secretPath}（请离线备份，不要提交仓库）`);
  }

  if (db.ownerExists()) {
    // --reset-password <账号> [--password 新密码]：忘记密码时重置指定账号
    if (process.argv.includes('--reset-password')) {
      const target = String(arg('reset-password') || '').trim().toLowerCase();
      const newPassword = String(arg('password') || '');
      const user = db.findUserByAccount(target);
      if (!user) { console.error(`[setup] 账号不存在：${target}`); process.exit(1); }
      if (newPassword.length < 8) { console.error('[setup] 请提供 --password（至少 8 位）'); process.exit(1); }
      const { hash, salt } = auth.hashPassword(newPassword);
      db.updateUserPassword(user.id, hash, salt);
      db.revokeAllSessions(user.id);
      console.log(`[setup] 已重置 ${target} 的密码，所有登录会话已撤销。`);
      db.close();
      return;
    }
    console.log('[setup] owner 已存在，跳过账号创建。（忘记密码可用 --reset-password <账号> --password <新密码> 重置）');
    db.close();
    return;
  }

  const account = String(arg('account') || '').trim().toLowerCase();
  const password = String(arg('password') || '');
  if (!/^[a-z0-9_.-]{3,64}$/.test(account)) {
    console.error('[setup] 请提供 --account（3-64 位字母数字或 _.-）');
    process.exit(1);
  }
  if (password.length < 8) {
    console.error('[setup] 请提供 --password（至少 8 位）');
    process.exit(1);
  }

  const { hash, salt } = auth.hashPassword(password);
  const user = db.createUser({
    id: crypto.randomBytes(12).toString('hex'),
    account,
    displayName: arg('name') || account,
    passHash: hash,
    salt,
    role: 'owner',
  });
  console.log(`[setup] 已创建 owner：${user.account}`);
  db.close();
}

main();
