#!/usr/bin/env node
'use strict';

// S4 权限复核：输出账号角色、凭据导入情况与近期失败登录。
// 用法: node bin/audit.js [--json]

const config = require('../src/config');
const db = require('../src/db');

function main() {
  const cfg = config.load();
  db.init(cfg);
  const users = db.listUsers();
  const out = {
    checkedAt: new Date().toISOString(),
    users: users.map((u) => ({
      account: u.account,
      role: u.role,
      createdAt: u.created_at,
      privileged: u.role === 'owner',
    })),
    warnings: [],
  };
  const owners = out.users.filter((u) => u.privileged);
  if (!owners.length) out.warnings.push('没有 owner 账号，服务器可能无法管理');
  if (owners.length > 1) out.warnings.push(`存在 ${owners.length} 个 owner，建议复核`);

  const audit = db.queryAudit(100) || [];
  const failed = audit.filter((a) => a.action === 'login' && !a.ok);
  out.recentFailedLogins = failed.length;
  if (failed.length >= 5) out.warnings.push(`近期有 ${failed.length} 次失败登录，请检查是否需要封禁来源 IP`);

  if (process.argv.includes('--json')) console.log(JSON.stringify(out, null, 2));
  else {
    console.log('=== MSP 服务器权限复核 ===');
    for (const u of out.users) console.log(`  ${u.account.padEnd(20)} ${u.role}${u.privileged ? '  <- 管理员' : ''}`);
    console.log(`近期失败登录: ${out.recentFailedLogins}`);
    for (const w of out.warnings) console.log(`  警告: ${w}`);
    if (!out.warnings.length) console.log('  未发现问题');
  }
  db.close();
}

if (require.main === module) main();
module.exports = { main };
