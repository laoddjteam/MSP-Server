'use strict';

const fs = require('fs');
const path = require('path');

const MIME = {
  '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.wav': 'audio/wav',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wma': 'audio/x-ms-wma',
  '.ape': 'audio/x-ape', '.aiff': 'audio/aiff', '.aif': 'audio/aiff',
};

function assertInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('path escape');
  return path.resolve(target);
}

function statSafe(file) {
  try { return fs.statSync(file); } catch { return null; }
}

function sendFile(req, res, file, { mime = 'application/octet-stream', cache = false } = {}) {
  const st = statSafe(file);
  if (!st || !st.isFile()) return false;
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': st.size,
    ...(cache ? { 'Cache-Control': 'public, max-age=3600' } : {}),
  });
  fs.createReadStream(file).pipe(res);
  return true;
}

function serveAudio(req, res, file, mediaDir) {
  let safe;
  try { safe = assertInside(mediaDir, file); } catch { return 403; }
  const st = statSafe(safe);
  if (!st || !st.isFile()) return 404;
  const total = st.size;
  const mime = MIME[path.extname(safe).toLowerCase()] || 'application/octet-stream';
  const base = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
  if (!m || (m[1] === '' && m[2] === '')) {
    res.writeHead(200, { ...base, 'Content-Length': total });
    fs.createReadStream(safe).pipe(res);
    return 200;
  }
  let start, end;
  if (m[1] === '') {
    start = Math.max(0, total - parseInt(m[2], 10));
    end = total - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === '' ? total - 1 : Math.min(total - 1, parseInt(m[2], 10));
  }
  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
    res.writeHead(416, { ...base, 'Content-Range': `bytes */${total}` });
    res.end();
    return 416;
  }
  res.writeHead(206, {
    ...base,
    'Content-Range': `bytes ${start}-${end}/${total}`,
    'Content-Length': end - start + 1,
  });
  fs.createReadStream(safe, { start, end }).pipe(res);
  return 206;
}

// ── 远程流式转码：远程客户端（隧道/公网）听 Hi-Res 大文件时，转 320k MP3 缓存流式 ──
const { spawn, spawnSync } = require('child_process');

let ffmpegBin = null;
function ffmpegPath() {
  if (ffmpegBin !== null) return ffmpegBin;
  for (const c of ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/snap/bin/ffmpeg', '/opt/bin/ffmpeg']) {
    try { if (fs.existsSync(c)) { ffmpegBin = c; return c; } } catch { /* ignore */ }
  }
  try { if (spawnSync('ffmpeg', ['-version'], { timeout: 5000 }).status === 0) { ffmpegBin = 'ffmpeg'; return 'ffmpeg'; } } catch { /* ignore */ }
  ffmpegBin = '';
  return '';
}
function hasFfmpeg() { return !!ffmpegPath(); }

const transcodeJobs = new Map(); // trackKey -> { status: 'running'|'done'|'error' }

function transcodeFile(dataDir, key) {
  return path.join(dataDir, 'transcode', key + '.mp3');
}

function transcodeDone(dataDir, key) {
  try { const st = fs.statSync(transcodeFile(dataDir, key)); return st.isFile() && st.size > 64 * 1024; }
  catch { return false; }
}

// 启动后台转码（幂等：已在跑 / 已完成则跳过）
function startTranscode(track, dataDir, mediaDir) {
  const key = track.track_key;
  if (transcodeDone(dataDir, key)) return 'done';
  const job = transcodeJobs.get(key);
  if (job && job.status === 'running') return 'running';
  let src;
  try { src = assertInside(mediaDir, track.path); } catch { return 'error'; }
  if (!statSafe(src)) return 'error';
  fs.mkdirSync(path.dirname(transcodeFile(dataDir, key)), { recursive: true });
  try {
    const ff = ffmpegPath();
    if (!ff) return 'error';
    const child = spawn(ff, ['-y', '-i', src, '-vn', '-map_metadata', '-1',
      '-c:a', 'libmp3lame', '-b:a', '320k', '-f', 'mp3', transcodeFile(dataDir, key)],
      { stdio: ['ignore', 'ignore', 'ignore'] });
    transcodeJobs.set(key, { status: 'running', startedAt: Date.now() });
    child.on('close', (code) => transcodeJobs.set(key, { status: code === 0 && transcodeDone(dataDir, key) ? 'done' : 'error' }));
    child.on('error', () => transcodeJobs.set(key, { status: 'error' }));
    return 'running';
  } catch { return 'error'; }
}

function transcodeStatus(trackKey, dataDir) {
  if (transcodeDone(dataDir, trackKey)) return 'done';
  const job = transcodeJobs.get(trackKey);
  return job ? job.status : 'idle';
}

// 判定是否远程来源：cloudflared 在 NAS 本机 → 来源 127.0.0.1；内网直连 → 私网 IP；其余视为公网远程
function isRemoteSource(req) {
  let ra = (req.socket && req.socket.remoteAddress) || '';
  ra = ra.replace(/^::ffff:/, '');
  if (ra === '::1' || ra.startsWith('127.')) return true;   // 隧道（cloudflared 与服务同机）
  if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ra)) return false; // 内网直连
  return true;
}

module.exports = { assertInside, sendFile, serveAudio, MIME, hasFfmpeg, ffmpegPath, startTranscode, transcodeStatus, transcodeFile, transcodeDone, isRemoteSource };
