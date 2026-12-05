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

module.exports = { assertInside, sendFile, serveAudio, MIME };
