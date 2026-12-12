'use strict';

const http = require('http');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');
const auth = require('./auth');
const library = require('./library');
const stream = require('./stream');
const vault = require('./vault');
const providerBroker = require('./provider-broker');
const emailCode = require('./email-code');
const settings = require('./settings');
const scraper = require('./scraper');
const backupApi = require('./backup');
const lyricsLib = require('./lyrics');
const pathsApi = require('./paths');

function createGateway(cfg, secret) {
  const clients = new Set();
  const failures = new Map();
  const searchLimits = new Map();

  function sendJson(res, status, obj, extra = {}) {
    const body = Buffer.from(JSON.stringify(obj));
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      ...(cfg.allowOrigin ? { 'Access-Control-Allow-Origin': cfg.allowOrigin } : {}),
      ...(cfg.hsts ? { 'Strict-Transport-Security': `max-age=${cfg.hstsMaxAge}; includeSubDomains` } : {}),
      ...extra,
    });
    res.end(body);
  }

  function readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size <= 1024 * 1024) chunks.push(c);
      });
      req.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
        catch { resolve({}); }
      });
      req.on('error', () => resolve({}));
    });
  }

  function ip(req) {
    return String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  }

  function rateLimited(key) {
    const rec = failures.get(key);
    if (!rec) return false;
    if (rec.until && rec.until > Date.now()) return true;
    if (rec.until && rec.until <= Date.now()) failures.delete(key);
    return false;
  }

  function noteFailure(key) {
    const rec = failures.get(key) || { count: 0, until: 0 };
    rec.count += 1;
    if (rec.count >= 10) rec.until = Date.now() + 15 * 60 * 1000;
    failures.set(key, rec);
  }

  function frame(payload) {
    const data = Buffer.from(JSON.stringify(payload));
    const head = Buffer.alloc(data.length < 126 ? 2 : 4);
    head[0] = 0x81;
    if (data.length < 126) head[1] = data.length;
    else { head[1] = 126; head.writeUInt16BE(data.length, 2); }
    return Buffer.concat([head, data]);
  }

  function broadcast(event, data) {
    const buf = frame({ event, data, at: db.now() });
    for (const ws of clients) {
      try { ws.write(buf); } catch { clients.delete(ws); }
    }
  }

  function signedUrl(trackId, deviceId, ttl = 60, q = '') {
    const exp = db.now() + ttl;
    const sig = auth.sha256(crypto.createHmac('sha256', secret)
      .update(`${trackId}:${exp}:${deviceId}:${q}`).digest('hex'));
    const qs = `exp=${exp}&dev=${encodeURIComponent(deviceId)}&sig=${sig}` + (q ? `&q=${q}` : '');
    return `/api/v1/stream/${trackId}?${qs}`;
  }

  function validSigned(urlObj, trackId) {
    const exp = Number(urlObj.searchParams.get('exp'));
    const dev = urlObj.searchParams.get('dev') || '';
    const sig = urlObj.searchParams.get('sig') || '';
    const q = urlObj.searchParams.get('q') || '';
    if (!exp || exp < db.now()) return false;
    const expected = auth.sha256(crypto.createHmac('sha256', secret)
      .update(`${trackId}:${exp}:${dev}:${q}`).digest('hex'));
    return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  }

  async function handle(req, res) {
    const urlObj = new URL(req.url, 'http://localhost');
    const p = urlObj.pathname;
    const method = req.method;

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,Authorization',
        ...(cfg.allowOrigin ? { 'Access-Control-Allow-Origin': cfg.allowOrigin } : {}),
      });
      res.end();
      return;
    }

    // 管理后台静态页：仅两个固定路径，不做目录遍历
    if (p === '/admin' || p === '/admin/') {
      res.writeHead(302, { Location: '/admin/index.html' });
      res.end();
      return;
    }
    if ((p === '/admin/index.html' || p === '/admin/app.js') && method === 'GET') {
      try {
        const isJs = p.endsWith('.js');
        const buf = require('fs').readFileSync(require('path').join(__dirname, '..', 'admin', isJs ? 'app.js' : 'index.html'));
        res.writeHead(200, { 'Content-Type': isJs ? 'application/javascript; charset=utf-8' : 'text/html; charset=utf-8',
          'Content-Length': buf.length, 'Cache-Control': 'no-cache' });
        res.end(buf);
      } catch {
        return sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: '管理后台文件缺失' } });
      }
      return;
    }

    if (p === '/api/v1/health') return sendJson(res, 200, { ok: true, time: db.now() });
    if (p === '/api/v1/fingerprint') {
      // secret 是 64 字节对称密钥（非公钥），指纹取其 SHA256，仅用于带外核验
      const digest = crypto.createHash('sha256').update(secret).digest('hex').toUpperCase().match(/.{1,4}/g).join(':');
      return sendJson(res, 200, { publicUrl: cfg.publicUrl || '', fingerprint: digest, algorithm: 'SHA256-SECRET' });
    }
    if (p === '/api/v1/info') {
      return sendJson(res, 200, {
        name: 'MSP Music Server', apiVersion: 1, needsOwner: !db.ownerExists(),
        tracks: db.trackCount(), version: require('../package.json').version, time: db.now(),
      });
    }

    // ── 邮箱验证码（公开接口，无需 token）──
    if (p === '/api/v1/auth/email/send' && method === 'POST') {
      const s = settings.smtp(secret);
      if (!s.enabled || !s.host) return sendJson(res, 400, { error: { code: 'E_MAIL_DISABLED', message: '服务端未启用邮箱验证码' } });
      const body = await readBody(req);
      const purpose = body.purpose === 'bind' ? emailCode.PURPOSE.BIND : emailCode.PURPOSE.LOGIN;
      const email = String(body.email || '').trim().toLowerCase();
      if (purpose === emailCode.PURPOSE.LOGIN && !db.findUserByEmail(email)) {
        return sendJson(res, 200, { ok: true }); // 不暴露账号是否存在
      }
      try {
        const code = emailCode.issue(email, purpose, secret);
        await emailCode.send(email, purpose, secret, s, code);
        db.writeAudit({ action: 'email.send:' + purpose, ip: ip(req), ua: req.headers['user-agent'], ok: true });
        return sendJson(res, 200, { ok: true, expiresIn: emailCode.TTL });
      } catch (e) {
        db.writeAudit({ action: 'email.send:' + purpose, ip: ip(req), ua: req.headers['user-agent'], ok: false });
        const status = e.code === 'E_TOO_SOON' ? 429 : 400;
        return sendJson(res, status, { error: { code: e.code || 'E_MAIL_FAILED', message: e.message } });
      }
    }

    if (p === '/api/v1/auth/login/email' && method === 'POST') {
      const body = await readBody(req);
      const key = `${ip(req)}:email`;
      if (rateLimited(key)) return sendJson(res, 429, { error: { code: 'E_TOO_MANY', message: '尝试次数过多' } });
      const email = String(body.email || '').trim().toLowerCase();
      const user = db.findUserByEmail(email);
      const r = emailCode.verify(email, emailCode.PURPOSE.LOGIN, body.code, secret);
      if (!user || user.banned || !r.ok) {
        noteFailure(key);
        db.writeAudit({ action: 'login.email', ip: ip(req), ua: req.headers['user-agent'], ok: false });
        return sendJson(res, 401, { error: { code: 'E_INVALID_CODE', message: '邮箱或验证码错误' } });
      }
      failures.delete(key);
      const tokens = auth.issueSession(user, String(body.device || 'unknown').slice(0, 80), secret);
      db.writeAudit({ userId: user.id, action: 'login.email', ip: ip(req), ua: req.headers['user-agent'], ok: true });
      return sendJson(res, 200, { ...tokens, user: { id: user.id, account: user.account, role: user.role } });
    }

    if (p === '/api/v1/auth/setup' && method === 'POST') {
      if (db.ownerExists()) return sendJson(res, 409, { error: { code: 'E_ALREADY_SETUP', message: '服务器已初始化' } });
      const body = await readBody(req);
      const account = String(body.account || '').trim().toLowerCase();
      if (!/^[a-z0-9_.-]{3,64}$/.test(account)) {
        return sendJson(res, 400, { error: { code: 'E_BAD_ACCOUNT', message: '账号需 3-64 位字母数字或 _.-' } });
      }
      if (String(body.password || '').length < 8) {
        return sendJson(res, 400, { error: { code: 'E_WEAK_PASSWORD', message: '密码至少 8 位' } });
      }
      const { hash, salt } = auth.hashPassword(body.password);
      const user = db.createUser({
        id: crypto.randomBytes(12).toString('hex'), account,
        displayName: String(body.displayName || account).slice(0, 60),
        passHash: hash, salt, role: 'owner',
      });
      db.writeAudit({ action: 'setup', ip: ip(req), ua: req.headers['user-agent'], ok: true });
      return sendJson(res, 200, { ok: true, account: user.account });
    }

    if (p === '/api/v1/auth/login' && method === 'POST') {
      const body = await readBody(req);
      const key = `${ip(req)}:${String(body.account || '')}`;
      if (rateLimited(key)) {
        db.writeAudit({ action: 'login', ip: ip(req), ua: req.headers['user-agent'], ok: false });
        return sendJson(res, 429, { error: { code: 'E_TOO_MANY', message: '尝试次数过多，请 15 分钟后重试' } });
      }
      const tokens = auth.login(body.account, body.password, body.device, secret);
      if (!tokens) {
        noteFailure(key);
        db.writeAudit({ action: 'login', ip: ip(req), ua: req.headers['user-agent'], ok: false });
        return sendJson(res, 401, { error: { code: 'E_INVALID_CREDENTIALS', message: '账号或密码错误' } });
      }
      failures.delete(key);
      // auth.login 支持账号或邮箱登录，这里同步两种查找方式（否则邮箱登录时 user 为 null）
      let user = db.findUserByAccount(body.account);
      if (!user && String(body.account || '').includes('@')) {
        user = db.findUserByEmail(String(body.account).trim().toLowerCase());
      }
      db.writeAudit({ userId: user.id, action: 'login', ip: ip(req), ua: req.headers['user-agent'], ok: true });
      return sendJson(res, 200, { ...tokens, user: { id: user.id, account: user.account, role: user.role } });
    }

    if (p === '/api/v1/auth/refresh' && method === 'POST') {
      const body = await readBody(req);
      const tokens = auth.refresh(body.refresh_token, secret);
      if (!tokens) return sendJson(res, 401, { error: { code: 'E_INVALID_REFRESH', message: '登录已过期，请重新登录' } });
      return sendJson(res, 200, tokens);
    }

    const mStream = /^\/api\/v1\/stream\/([0-9a-f]{16})$/.exec(p);
    if (mStream && method === 'GET') {
      let ctx = auth.authenticate(req, secret);
      if (!ctx && !validSigned(urlObj, mStream[1])) {
        return sendJson(res, 401, { error: { code: 'E_UNAUTHORIZED', message: '需要登录' } });
      }
      const track = db.getTrack(mStream[1]);
      if (!track) return sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: '曲目不存在' } });
      if (ctx) db.addHistory(ctx.user.id, track.track_key);
      // 智能转码：q=auto + 远程来源 + ffmpeg 可用 → 优先提供 320k 转码缓存（未就绪时先播原文件并后台转码）
      const q = urlObj.searchParams.get('q') || '';
      let serveFile = track.path, serveDir = cfg.mediaDir, serveMime = null;
      if (q === 'auto' && stream.isRemoteSource(req) && stream.hasFfmpeg()) {
        if (stream.transcodeDone(cfg.dataDir, track.track_key)) {
          serveFile = stream.transcodeFile(cfg.dataDir, track.track_key);
          serveDir = cfg.dataDir; serveMime = 'audio/mpeg';
        } else {
          stream.startTranscode(track, cfg.dataDir, cfg.mediaDir);
        }
      }
      let status;
      if (serveMime) status = stream.sendFile(req, res, serveFile, { mime: serveMime, cache: true }) ? 200 : 404;
      else {
        status = stream.serveAudio(req, res, serveFile, serveDir);
        if (status === 403) return sendJson(res, 403, { error: { code: 'E_PATH', message: '路径越界' } });
      }
      if (status === 404) return sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: '文件不存在' } });
      return;
    }

    const ctx = auth.authenticate(req, secret);
    if (!ctx) return sendJson(res, 401, { error: { code: 'E_UNAUTHORIZED', message: '需要登录' } });
    const user = ctx.user;

    if (p === '/api/v1/auth/logout' && method === 'POST') {
      db.revokeSession(ctx.session.id);
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/v1/me') {
      return sendJson(res, 200, { id: user.id, account: user.account, role: user.role,
        email: user.email || '', email_verified: user.email_verified || 0 });
    }
    if (p === '/api/v1/devices') return sendJson(res, 200, { devices: db.listDevices(user.id) });

    // 绑定邮箱：先校验 bind 验证码，再写入用户
    if (p === '/api/v1/me/email' && method === 'POST') {
      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      if (!emailCode.validEmail(email)) return sendJson(res, 400, { error: { code: 'E_BAD_EMAIL', message: '邮箱格式不正确' } });
      const owner = db.findUserByEmail(email);
      if (owner && owner.id !== user.id) return sendJson(res, 409, { error: { code: 'E_EMAIL_USED', message: '邮箱已被占用' } });
      const r = emailCode.verify(email, emailCode.PURPOSE.BIND, body.code, secret);
      if (!r.ok) return sendJson(res, 400, { error: { code: 'E_INVALID_CODE', message: '验证码错误或已过期' } });
      db.setUserEmail(user.id, email, true);
      db.writeAudit({ userId: user.id, action: 'email.bind', ip: ip(req), ua: req.headers['user-agent'], ok: true });
      return sendJson(res, 200, { ok: true, email });
    }

    if (p === '/api/v1/library/tracks') {
      return sendJson(res, 200, db.listTracks({
        limit: urlObj.searchParams.get('limit'),
        cursor: urlObj.searchParams.get('cursor') || '',
        q: urlObj.searchParams.get('q') || '',
      }));
    }
    if (p === '/api/v1/library/scan' && method === 'POST') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const count = library.scan(cfg.mediaDir, cfg.dataDir);
      broadcast('library:scan-progress', { done: true, count });
      // 后台执行：扫描响应立即返回，刮削异步跑完广播结果
      let scrapeStarted = false;
      if (settings.scrape().autoOnScan) {
        if (!scraper.isRunning()) {
          scrapeStarted = true;
          scraper.run({ maxTotal: 300, dataDir: cfg.dataDir })
            .then((r) => broadcast('library:scrape-progress', r))
            .catch(() => {});
        }
      }
      return sendJson(res, 200, { ok: true, count, scrape: scrapeStarted ? { started: true } : null });
    }

    // 手动触发歌手照片刮削（owner）
    if (p === '/api/v1/library/artist-photos' && method === 'POST') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const r = await scraper.scrapeArtistPhotos(cfg.dataDir, 100);
      db.writeAudit({ userId: user.id, action: 'library.artistPhotos', ip: ip(req), ua: req.headers['user-agent'], ok: true });
      return sendJson(res, 200, r);
    }

    // 手动触发刮削（owner）
    if (p === '/api/v1/library/scrape' && method === 'POST') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const body = await readBody(req);
      if (body.trackKey) {
        // 单曲重刮保持同步
        const result = await scraper.run({ trackKey: body.trackKey, dataDir: cfg.dataDir });
        broadcast('library:scrape-progress', result);
        db.writeAudit({ userId: user.id, action: 'library.scrape', ip: ip(req), ua: req.headers['user-agent'], ok: !!result.ok });
        return sendJson(res, 200, result);
      }
      // 批量刮削后台化：一次触发刮到完（上限 500 首），管理台立即返回
      if (scraper.isRunning()) {
        return sendJson(res, 409, { error: { code: 'E_RUNNING', message: '刮削任务进行中，请稍候' } });
      }
      scraper.run({ maxTotal: Math.max(100, Math.min(Number(body.limit) || 500, 1000)), dataDir: cfg.dataDir })
        .then((r) => { broadcast('library:scrape-progress', r); db.writeAudit({ userId: user.id, action: 'library.scrape', ip: ip(req), ua: req.headers['user-agent'], ok: !!r.ok }); })
        .catch(() => {});
      db.writeAudit({ userId: user.id, action: 'library.scrape.start', ip: ip(req), ua: req.headers['user-agent'], ok: true });
      return sendJson(res, 200, { ok: true, started: true, message: '后台刮削已启动（每次最多 500 首，批间自动缓冲）' });
    }

    // 刮削进度查询（owner）
    if (p === '/api/v1/library/scrape/status' && method === 'GET') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      return sendJson(res, 200, scraper.getProgress());
    }

    const mCover = /^\/api\/v1\/library\/cover\/([0-9a-f]{16})$/.exec(p);
    if (mCover) {
      const file = library.coverFile(db.getTrack(mCover[1]), cfg.dataDir);
      if (!file || !stream.sendFile(req, res, file, { mime: stream.MIME[path.extname(file).toLowerCase()] || 'image/jpeg', cache: true })) {
        return sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: '没有封面' } });
      }
      return;
    }
    const mArtistPhoto = p === '/api/v1/library/artist-photo';
    if (mArtistPhoto) {
      const name = urlObj.searchParams.get('name') || '';
      if (!name.trim()) return sendJson(res, 400, { error: { code: 'E_PARAM', message: '缺少歌手名' } });
      const fsx = require('fs');
      const file = path.join(cfg.dataDir, 'artists', scraper.artistKeyOf(name) + '.jpg');
      if (!fsx.existsSync(file)) return sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: '没有歌手照片' } });
      stream.sendFile(req, res, file, { mime: 'image/jpeg', cache: true });
      return;
    }
    const mLrc = /^\/api\/v1\/library\/lrc\/([0-9a-f]{16})$/.exec(p);
    if (mLrc) {
      const file = library.lrcFile(db.getTrack(mLrc[1]), cfg.dataDir);
      if (!file || !stream.sendFile(req, res, file, { mime: 'text/plain; charset=utf-8' })) {
        return sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: '没有歌词' } });
      }
      return;
    }

    const mUrl = /^\/api\/v1\/stream\/([0-9a-f]{16})\/url$/.exec(p);
    if (mUrl && method === 'POST') {
      if (!db.getTrack(mUrl[1])) return sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: '曲目不存在' } });
      const urlBody = await readBody(req);
      // 桌面客户端一首歌几分钟 + seek 多次 Range 请求，60s 会中途断流；允许最长 24h
      const ttl = Math.min(Math.max(Number(urlBody && urlBody.ttl) || 60, 60), 86400);
      const quality = urlBody && urlBody.quality === 'auto' ? 'auto' : 'original';
      const track = db.getTrack(mUrl[1]);
      let transcoding = false;
      if (quality === 'auto' && stream.isRemoteSource(req) && stream.hasFfmpeg() && track) {
        if (stream.transcodeDone(cfg.dataDir, track.track_key)) transcoding = false;
        else { stream.startTranscode(track, cfg.dataDir, cfg.mediaDir); transcoding = true; }
      }
      // q=auto 时签名也带 q：GET 侧按「远程+转码缓存就绪与否」自动决定实际供给（转码未就绪则临时播原文件）
      const q = quality === 'auto' ? 'auto' : '';
      return sendJson(res, 200, { url: signedUrl(mUrl[1], ctx.session.device_id, ttl, q), expires_in: ttl, transcoding });
    }

    const mTs = /^\/api\/v1\/stream\/([0-9a-f]{16})\/transcode-status$/.exec(p);
    if (mTs && method === 'GET') {
      return sendJson(res, 200, { status: stream.transcodeStatus(mTs[1], cfg.dataDir) });
    }

    if (p === '/api/v1/favorites') {
      if (method === 'GET') return sendJson(res, 200, { tracks: db.listFavorites(user.id) });
      if (method === 'POST') {
        const body = await readBody(req);
        db.addFavorite(user.id, String(body.trackId || ''));
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'DELETE') {
        const body = await readBody(req);
        db.removeFavorite(user.id, String(body.trackId || ''));
        return sendJson(res, 200, { ok: true });
      }
    }
    if (p === '/api/v1/history' && method === 'GET') {
      return sendJson(res, 200, { tracks: db.listHistory(user.id) });
    }

    if (p === '/api/v1/providers') {
      return sendJson(res, 200, {
        providers: providerBroker.SUPPORTED.map((id) => ({
          id, connected: db.credentialStatus(user.id, id),
        })),
      });
    }

    // ── 服务端在线搜歌代理（Cookie 留在服务端，不回传客户端） ──
    const mProviderSearch = /^\/api\/v1\/providers\/([a-z0-9_.-]{1,40})\/search$/.exec(p);
    if (mProviderSearch && method === 'GET') {
      const provider = mProviderSearch[1];
      const bucket = `${user.id}:${provider}`;
      const rec = searchLimits.get(bucket) || { count: 0, reset: Date.now() + 60_000 };
      if (rec.reset <= Date.now()) { rec.count = 0; rec.reset = Date.now() + 60_000; }
      if (rec.count >= 30) return sendJson(res, 429, { error: { code: 'E_TOO_MANY', message: '搜索太频繁，请稍后再试' } });
      rec.count += 1;
      searchLimits.set(bucket, rec);
      try {
        const tracks = await providerBroker.search(
          provider,
          urlObj.searchParams.get('q') || '',
          urlObj.searchParams.get('limit') || 30,
          secret,
          user.id
        );
        return sendJson(res, 200, { provider, tracks });
      } catch (e) {
        return sendJson(res, e.code === 'E_BAD_PROVIDER' ? 404 : 502, {
          error: { code: e.code || 'E_PROVIDER', message: e.message || '音源请求失败' },
        });
      }
    }

    const mProviderResolve = /^\/api\/v1\/providers\/([a-z0-9_.-]{1,40})\/resolve$/.exec(p);
    if (mProviderResolve && method === 'POST') {
      const provider = mProviderResolve[1];
      const body = await readBody(req);
      try {
        const result = await providerBroker.resolve(provider, body.id, secret, user.id, body);
        db.writeAudit({ userId: user.id, action: `provider.resolve:${provider}`, ip: ip(req), ok: !!result.url });
        return sendJson(res, 200, result);
      } catch (e) {
        return sendJson(res, e.code === 'E_BAD_PROVIDER' ? 404 : 502, {
          error: { code: e.code || 'E_PROVIDER', message: e.message || '获取播放地址失败' },
        });
      }
    }

    const mProviderLyrics = /^\/api\/v1\/providers\/([a-z0-9_.-]{1,40})\/lyrics$/.exec(p);
    if (mProviderLyrics && method === 'GET') {
      const provider = mProviderLyrics[1];
      try {
        const result = await providerBroker.lyrics(provider, urlObj.searchParams.get('id') || '', secret, user.id);
        return sendJson(res, 200, result);
      } catch (e) {
        return sendJson(res, e.code === 'E_BAD_PROVIDER' ? 404 : 502, {
          error: { code: e.code || 'E_PROVIDER', message: e.message || '获取歌词失败' },
        });
      }
    }
    const mCred = /^\/api\/v1\/credentials\/([a-z0-9_.-]{1,40})(?:\/status)?$/.exec(p);
    if (mCred) {
      const provider = mCred[1];
      if (p.endsWith('/status')) {
        return sendJson(res, 200, { provider, connected: db.credentialStatus(user.id, provider) });
      }
      if (method === 'PUT') {
        if (user.role === 'guest') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '访客不能导入凭据' } });
        const body = await readBody(req);
        const cookie = String(body.cookie || '').trim();
        if (!cookie) return sendJson(res, 400, { error: { code: 'E_BAD_REQUEST', message: 'cookie 不能为空' } });
        vault.put(secret, user.id, provider, cookie);
        db.writeAudit({ userId: user.id, action: `credential.import:${provider}`, ip: ip(req), ua: req.headers['user-agent'], ok: true });
        return sendJson(res, 200, { ok: true });
      }
    }

    if (p === '/api/v1/admin/users' && method === 'GET') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      return sendJson(res, 200, { users: db.listUsers() });
    }

    // ── 用户与权限管理 ──
    if (p === '/api/v1/admin/users' && method === 'POST') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const body = await readBody(req);
      const account = String(body.account || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!/^[a-z0-9_.-]{3,64}$/.test(account)) return sendJson(res, 400, { error: { code: 'E_BAD_ACCOUNT', message: '账号需 3-64 位字母数字或 _.-' } });
      if (password.length < 8) return sendJson(res, 400, { error: { code: 'E_WEAK_PASSWORD', message: '密码至少 8 位' } });
      if (db.findUserByAccount(account)) return sendJson(res, 409, { error: { code: 'E_EXISTS', message: '账号已存在' } });
      const role = ['owner', 'member', 'guest'].includes(body.role) ? body.role : 'member';
      // 邮箱（可选）：格式校验 + 全局唯一，创建后用户可直接用邮箱走验证码登录
      const email = String(body.email || '').trim().toLowerCase();
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJson(res, 400, { error: { code: 'E_BAD_EMAIL', message: '邮箱格式不正确' } });
      if (email && db.findUserByEmail(email)) return sendJson(res, 409, { error: { code: 'E_EMAIL_EXISTS', message: '邮箱已被其他用户绑定' } });
      const { hash, salt } = auth.hashPassword(password);
      const created = db.createUser({ id: crypto.randomBytes(12).toString('hex'), account,
        displayName: String(body.displayName || account).slice(0, 60), passHash: hash, salt, role, email });
      db.writeAudit({ userId: user.id, action: 'user.create:' + account, ip: ip(req), ua: req.headers['user-agent'], ok: true });
      return sendJson(res, 200, { ok: true, user: { id: created.id, account: created.account, role: created.role } });
    }

    const mUser = /^\/api\/v1\/admin\/users\/([0-9a-f]{24})$/.exec(p);
    if (mUser) {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const target = db.findUserById(mUser[1]);
      if (!target) return sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: '用户不存在' } });
      if (method === 'DELETE') {
        if (target.role === 'owner' && db.ownerCount() <= 1) return sendJson(res, 400, { error: { code: 'E_LAST_OWNER', message: '不能删除最后一个管理员' } });
        if (target.id === user.id) return sendJson(res, 400, { error: { code: 'E_SELF', message: '不能删除自己' } });
        db.deleteUser(target.id);
        db.writeAudit({ userId: user.id, action: 'user.delete:' + target.account, ip: ip(req), ua: req.headers['user-agent'], ok: true });
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'PATCH') {
        const body = await readBody(req);
        if (body.role) {
          if (target.role === 'owner' && body.role !== 'owner' && db.ownerCount() <= 1) return sendJson(res, 400, { error: { code: 'E_LAST_OWNER', message: '不能降级最后一个管理员' } });
          db.setUserRole(target.id, body.role);
        }
        if (body.password) {
          if (String(body.password).length < 8) return sendJson(res, 400, { error: { code: 'E_WEAK_PASSWORD', message: '密码至少 8 位' } });
          const { hash, salt } = auth.hashPassword(body.password);
          db.updateUserPassword(target.id, hash, salt);
          db.revokeAllSessions(target.id);
        }
        if (Object.prototype.hasOwnProperty.call(body, 'banned')) {
          if (target.id === user.id) return sendJson(res, 400, { error: { code: 'E_SELF', message: '不能封禁自己' } });
          if (target.role === 'owner' && body.banned) return sendJson(res, 400, { error: { code: 'E_BAN_OWNER', message: '不能封禁管理员' } });
          db.setUserBanned(target.id, !!body.banned);
          db.revokeAllSessions(target.id);
        }
        db.writeAudit({ userId: user.id, action: 'user.update:' + target.account, ip: ip(req), ua: req.headers['user-agent'], ok: true });
        return sendJson(res, 200, { ok: true });
      }
    }

    // ── 系统监控 ──
    if (p === '/api/v1/admin/system' && method === 'GET') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const os = require('os');
      const total = os.totalmem(), free = os.freemem();
      let disk = { total: 0, free: 0 };
      try {
        const { statfsSync } = require('fs');
        const st = statfsSync(cfg.mediaDir);
        disk = { total: st.blocks * st.bsize, free: st.bavail * st.bsize };
      } catch {}
      return sendJson(res, 200, {
        ...db.systemStats(),
        memory: { total, free, used: total - free },
        disk,
        uptime: process.uptime(),
        node: process.version,
        clients: clients.size,
        time: db.now(),
      });
    }

    // ── 运行日志（owner）：读 RUNDIR/msp-server.log 或 fnOS 应用日志 ──
    if (p === '/api/v1/admin/logs' && method === 'GET') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const fs = require('fs');
      const candidates = [
        path.join(path.dirname(cfg.dataDir), 'msp-server.log'),
        '/var/log/apps/mspmusic.log',
      ];
      const logPath = candidates.find((c) => fs.existsSync(c)) || '';
      let lines = [];
      if (logPath) {
        try {
          const raw = fs.readFileSync(logPath, 'utf8');
          const lim = Math.min(Math.max(Number(urlObj.searchParams.get('limit')) || 300, 10), 5000);
          lines = raw.split(/\r?\n/).filter(Boolean).slice(-lim);
        } catch (e) { lines = ['读取日志失败: ' + e.message]; }
      } else {
        lines = ['未找到日志文件（候选: ' + candidates.join(', ') + '）'];
      }
      return sendJson(res, 200, { path: logPath, lines });
    }
    if (p === '/api/v1/admin/logs/download' && method === 'GET') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const fs = require('fs');
      const candidates = [
        path.join(path.dirname(cfg.dataDir), 'msp-server.log'),
        '/var/log/apps/mspmusic.log',
      ];
      const logPath = candidates.find((c) => fs.existsSync(c)) || '';
      if (!logPath) return sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: '没有日志文件' } });
      const buf = fs.readFileSync(logPath);
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="msp-server.log"',
        'Content-Length': buf.length,
      });
      return res.end(buf);
    }

    if (p === '/api/v1/admin/sessions' && method === 'GET') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      return sendJson(res, 200, { items: db.allSessions() });
    }

    if (p === '/api/v1/admin/sessions' && method === 'DELETE') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      db.revokeAllSessions(user.id); // 仅撤销自己的会话，全量撤销需逐用户调用
      for (const u of db.listUsers()) db.revokeAllSessions(u.id);
      db.writeAudit({ userId: user.id, action: 'sessions.revokeAll', ip: ip(req), ua: req.headers['user-agent'], ok: true });
      return sendJson(res, 200, { ok: true });
    }

    // ── 曲库与存储管理 ──
    if (p === '/api/v1/admin/tracks' && method === 'GET') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const limit = Math.min(Number(urlObj.searchParams.get('limit')) || 100, 200);
      return sendJson(res, 200, { tracks: db.listRawTracks(limit), mediaDir: cfg.mediaDir });
    }

    if (p === '/api/v1/admin/tracks' && method === 'DELETE') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const body = await readBody(req);
      const ok = db.deleteTrack(String(body.trackKey || ''));
      db.writeAudit({ userId: user.id, action: 'track.delete', ip: ip(req), ua: req.headers['user-agent'], ok });
      return sendJson(res, ok ? 200 : 404, { ok });
    }

    // ── 备份与恢复 ──
    if (p === '/api/v1/admin/backups' && method === 'GET') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      return sendJson(res, 200, { items: backupApi.list(cfg) });
    }

    if (p === '/api/v1/admin/backups' && method === 'POST') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      return sendJson(res, 200, backupApi.create(cfg));
    }

    const mBackup = /^\/api\/v1\/admin\/backups\/([A-Za-z0-9.\-]+)$/.exec(p);
    if (mBackup && method === 'GET') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const buf = backupApi.read(cfg, mBackup[1]);
      res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="${mBackup[1]}"`, 'Content-Length': buf.length });
      res.end(buf);
      return;
    }

    if (p === '/api/v1/admin/restore' && method === 'POST') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 200 * 1024 * 1024) return sendJson(res, 413, { error: { code: 'E_TOO_LARGE', message: '备份文件过大' } });
        chunks.push(chunk);
      }
      try {
        const r = backupApi.restore(cfg, Buffer.concat(chunks));
        db.writeAudit({ userId: user.id, action: 'backup.restore', ip: ip(req), ua: req.headers['user-agent'], ok: true });
        return sendJson(res, 200, r);
      } catch (e) { return sendJson(res, 400, { error: { code: 'E_RESTORE', message: e.message } }); }
    }

    if (p === '/api/v1/admin/overview' && method === 'GET') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      return sendJson(res, 200, db.overview());
    }

    if (p === '/api/v1/admin/settings' && method === 'GET') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      return sendJson(res, 200, settings.publicSettings(secret));
    }

    if (p === '/api/v1/admin/settings' && method === 'POST') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const body = await readBody(req);
      if (body.smtp) settings.setSmtp(secret, body.smtp);
      if (body.scrape) settings.setScrape(body.scrape);
      db.writeAudit({ userId: user.id, action: 'settings.update', ip: ip(req), ua: req.headers['user-agent'], ok: true });
      return sendJson(res, 200, settings.publicSettings(secret));
    }

    // ── 本地歌词库 ──
    if (p === '/api/v1/admin/lyrics' && method === 'GET') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const dir = lyricsLib.lyricDir() || settings.get('lyricDir') || '';
      return sendJson(res, 200, { dir, count: db.countLyrics(), valid: dir ? pathsApi.validateDir(dir) : null });
    }

    if (p === '/api/v1/admin/lyrics/scan' && method === 'POST') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const body = await readBody(req);
      const dir = String(body.dir || lyricsLib.lyricDir() || '').trim();
      try {
        if (body.dir) settings.setLyricDir(dir);
        const r = lyricsLib.scan(dir);
        db.writeAudit({ userId: user.id, action: 'lyrics.scan', ip: ip(req), ua: req.headers['user-agent'], ok: true });
        return sendJson(res, 200, r);
      } catch (e) { return sendJson(res, 400, { error: { code: 'E_LYRICS', message: e.message } }); }
    }

    if (p === '/api/v1/admin/lyrics/apply' && method === 'POST') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const body = await readBody(req);
      try {
        const r = body.dir ? lyricsLib.importDir(body.dir) : lyricsLib.applyAll(Number(body.limit) || 200);
        db.writeAudit({ userId: user.id, action: 'lyrics.apply', ip: ip(req), ua: req.headers['user-agent'], ok: true });
        return sendJson(res, 200, r);
      } catch (e) { return sendJson(res, 400, { error: { code: 'E_LYRICS', message: e.message } }); }
    }

    // ── 存储路径 ──
    if (p === '/api/v1/admin/paths' && method === 'GET') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      return sendJson(res, 200, pathsApi.effective(cfg));
    }

    if (p === '/api/v1/admin/paths' && method === 'POST') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const body = await readBody(req);
      try {
        const r = pathsApi.update(cfg, body);
        db.writeAudit({ userId: user.id, action: 'paths.update', ip: ip(req), ua: req.headers['user-agent'], ok: true });
        return sendJson(res, 200, r);
      } catch (e) { return sendJson(res, 400, { error: { code: 'E_PATHS', message: e.message } }); }
    }

    if (p === '/api/v1/admin/paths/validate' && method === 'POST') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const body = await readBody(req);
      return sendJson(res, 200, pathsApi.validateDir(String(body.dir || '')));
    }

    // ── 域名绑定向导 ──
    if (p === '/api/v1/admin/domain-guide' && method === 'GET') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      return sendJson(res, 200, {
        host: cfg.host,
        port: cfg.port,
        listen: `${cfg.host}:${cfg.port}`,
        publicUrl: cfg.publicUrl,
        lanHint: '在同一局域网内，客户端直接填 http://<NAS的局域网IP>:' + cfg.port,
        caddy: `${cfg.publicUrl || 'music.example.com'} {\n    reverse_proxy 127.0.0.1:${cfg.port}\n}`,
        nginx: `server {\n    listen 443 ssl http2;\n    server_name ${cfg.publicUrl ? cfg.publicUrl.replace(/^https?:\/\//, '') : 'music.example.com'};\n    # ssl_certificate /path/to/fullchain.pem;\n    # ssl_certificate_key /path/to/privkey.pem;\n    location / {\n        proxy_pass http://127.0.0.1:${cfg.port};\n        proxy_set_header Host $host;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_set_header X-Forwarded-Proto $scheme;\n    }\n}`,
        steps: [
          '1. DNS：把域名 A 记录指向 NAS 公网 IP（或 CNAME 到你的 DDNS 域名）',
          '2. 端口：路由器把 80/443 转发到 NAS；服务器本身只监听 ' + cfg.host + ':' + cfg.port,
          '3. 反代：在 NAS 上装 Caddy 或 nginx，用上面的配置把域名反代到 127.0.0.1:' + cfg.port,
          '4. 证书：Caddy 自动申请 Let’s Encrypt；nginx 可用 certbot 申请',
          '5. 回到本页设置页填 publicUrl，或在 server.yaml 写 publicUrl 并重启',
          '6. 客户端服务器地址填 https://<你的域名>，首次登录确认服务器指纹',
        ],
      });
    }

    if (p === '/api/v1/admin/mail/test' && method === 'POST') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const body = await readBody(req);
      const s = settings.smtp(secret);
      const to = String(body.to || user.email || '').trim();
      if (!emailCode.validEmail(to)) return sendJson(res, 400, { error: { code: 'E_BAD_EMAIL', message: '请填写收件邮箱' } });
      try {
        await require('./mailer').send(s, to, 'MSP Music 测试邮件', '这是一封来自 MSP Music 服务器的测试邮件。');
        return sendJson(res, 200, { ok: true });
      } catch (e) { return sendJson(res, 400, { error: { code: 'E_MAIL_FAILED', message: e.message } }); }
    }

    if (p === '/api/v1/admin/audit' && method === 'GET') {
      if (user.role !== 'owner') return sendJson(res, 403, { error: { code: 'E_FORBIDDEN', message: '需要管理员权限' } });
      const limit = Math.max(1, Math.min(Number(urlObj.searchParams.get('limit')) || 50, 200));
      return sendJson(res, 200, { items: db.queryAudit(limit) });
    }

    return sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: '接口不存在' } });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error('[gateway]', e && e.message);
      try { sendJson(res, 500, { error: { code: 'E_INTERNAL', message: '服务器内部错误' } }); } catch {}
    });
  });

  const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  server.on('upgrade', (req, socket) => {
    const urlObj = new URL(req.url, 'http://localhost');
    // 支持 ?token= 查询参数认证（浏览器 WebSocket 无法自定义 Authorization 头）
    const qToken = urlObj.searchParams.get('token') || '';
    const authReq = qToken && !req.headers.authorization
      ? { headers: { ...req.headers, authorization: 'Bearer ' + qToken } }
      : req;
    if (urlObj.pathname !== '/api/v1/ws' || !auth.authenticate(authReq, secret)) {
      socket.destroy();
      return;
    }
    const key = String(req.headers['sec-websocket-key'] || '');
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    clients.add(socket);
    broadcast('server:connected', { user: auth.authenticate(authReq, secret).user.account });
    socket.on('data', (buf) => {
      if (buf.length >= 2 && (buf[0] & 0x0f) === 0x08) { clients.delete(socket); socket.end(); }
    });
    socket.on('close', () => clients.delete(socket));
    socket.on('error', () => clients.delete(socket));
  });

  return { server, broadcast, clients };
}

module.exports = { createGateway };
