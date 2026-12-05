'use strict';

const fs = require('fs');
const config = require('./config');
const db = require('./db');
const auth = require('./auth');
const library = require('./library');
const { createGateway } = require('./gateway');

function main() {
  const cfg = config.load();
  if (!fs.existsSync(cfg.secretPath)) {
    console.error('[msp-server] 未找到 server.key，请先运行：npm run setup -- --account <账号> --password <密码>');
    process.exit(1);
  }
  const secret = auth.loadSecret(cfg.secretPath);
  db.init(cfg);
  if (!db.ownerExists()) {
    console.error('[msp-server] 尚未创建 owner 账号，请先运行 setup。');
    process.exit(1);
  }
  const count = library.scan(cfg.mediaDir);
  console.log(`[msp-server] 曲库 ${count} 首，媒体目录 ${cfg.mediaDir}`);

  const { server } = createGateway(cfg, secret);
  // 端口被占用时明确报错并干净退出，不抛未捕获异常（避免应用中心报"异常退出"堆栈）
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.error(`[msp-server] 端口 ${cfg.host}:${cfg.port} 已被占用，请先停止旧实例。`);
    } else {
      console.error('[msp-server] 服务错误:', e.message);
    }
    try { db.close(); } catch {}
    process.exit(1);
  });
  server.listen(cfg.port, cfg.host, () => {
    console.log(`[msp-server] 监听 http://${cfg.host}:${cfg.port}（外部请经 TLS 反向代理）`);
  });

  const shutdown = () => {
    server.close(() => { db.close(); process.exit(0); });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
