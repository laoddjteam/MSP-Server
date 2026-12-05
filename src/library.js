'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');

const AUDIO_EXT = new Set(['.mp3', '.flac', '.wav', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.wma', '.ape', '.aiff', '.aif']);

function trackIdOf(p) {
  return crypto.createHash('md5').update(String(p)).digest('hex').slice(0, 16);
}

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.isFile() && AUDIO_EXT.has(path.extname(e.name).toLowerCase())) out.push(full);
  }
  return out;
}

function scan(mediaDir) {
  const files = walk(mediaDir);
  // 读取已有元数据，按「路径」匹配：文件被整理进专属文件夹后路径变了，
  // 但仍复用旧 track_key，保证元数据/收藏/播放记录不丢失。
  const byPath = new Map(), byKey = new Map();
  try {
    for (const t of (db.allTracks ? db.allTracks() : [])) { byPath.set(t.path, t); byKey.set(t.track_key, t); }
  } catch {}
  const rows = files.map((p) => {
    let size = 0, mtime = 0;
    try { const st = fs.statSync(p); size = st.size; mtime = st.mtimeMs; } catch {}
    const ext = path.extname(p).toLowerCase();
    const name = path.basename(p, ext);
    const old = byPath.get(p) || byKey.get(trackIdOf(p));
    const track_key = old ? old.track_key : trackIdOf(p); // ID 稳定
    return {
      track_key, path: p, folder: path.dirname(p), name, ext,
      // 已刮削（artist 有值）保留元数据；否则用文件名初始化
      title: old && old.artist ? old.title : name.replace(/[_]+/g, ' ').trim(),
      artist: old && old.artist ? old.artist : '',
      album: old && old.artist ? old.album : '',
      duration: old && old.artist ? (old.duration || 0) : 0,
      size, mtime,
    };
  });
  db.upsertTracks(rows);
  // 清理幽灵记录：文件已不存在的 track（含收藏/历史），避免越积越多
  try {
    var alive = new Set(rows.map(function (r) { return r.track_key; }));
    var gone = [];
    byKey.forEach(function (t, k) { if (!alive.has(k) && !fs.existsSync(t.path)) gone.push(k); });
    if (gone.length && db.pruneTracks) {
      db.pruneTracks(gone);
      console.log('[library] 清理失效曲目记录 ' + gone.length + ' 条');
    }
  } catch {}
  return rows.length;
}

// 把一首歌整理进专属文件夹：<所在目录>/<歌曲全名>/<歌曲全名>.<ext>
// 音频 + 已有侧车文件（封面/歌词）一起搬进去；track_key 保持不变（按 path 匹配复用）。
function organize(track) {
  if (!track || !track.path) return track;
  const dir = path.dirname(track.path);
  const ext = path.extname(track.path);
  const name = track.name || path.basename(track.path, ext);
  const targetDir = path.join(dir, name);
  const target = path.join(targetDir, name + ext);
  // 已经在同名专属文件夹里（含重复刮削产生的嵌套）——直接归位，不再新建
  if (path.basename(dir) === name) {
    const here = path.join(dir, name + ext);
    if (fs.existsSync(here)) {
      const updated = { ...track, path: here, folder: dir };
      if (path.resolve(track.path) !== path.resolve(here)) db.upsertTracks([updated]);
      return updated;
    }
  }
  if (path.resolve(track.path) === path.resolve(target)) {
    return { ...track, path: target, folder: targetDir };
  }
  try {
    if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
    // 移动已有侧车文件（封面/歌词）
    const base = track.path.slice(0, track.path.length - ext.length);
    for (const e of ['.jpg', '.jpeg', '.png', '.webp', '.lrc']) {
      const src = base + e;
      if (fs.existsSync(src) && !fs.existsSync(path.join(targetDir, name + e))) {
        try { fs.renameSync(src, path.join(targetDir, name + e)); } catch {}
      }
    }
    // 移动音频（跨设备时复制后删除）
    if (!fs.existsSync(target)) {
      try { fs.renameSync(track.path, target); }
      catch { fs.copyFileSync(track.path, target); fs.unlinkSync(track.path); }
    }
    const updated = { ...track, path: target, folder: targetDir };
    db.upsertTracks([updated]); // track_key 不变，只更新 path/folder
    return updated;
  } catch (e) {
    console.error('[organize]', e.message);
    return track;
  }
}

function sidecar(track, exts) {
  if (!track || !track.path) return '';
  const base = track.path.slice(0, track.path.length - path.extname(track.path).length);
  for (const ext of exts) {
    const p = base + ext;
    if (fs.existsSync(p)) return p;
  }
  return '';
}

function coverFile(track) { return sidecar(track, ['.jpg', '.jpeg', '.png', '.webp']); }
function lrcFile(track) { return sidecar(track, ['.lrc']); }

module.exports = { scan, organize, trackIdOf, coverFile, lrcFile, AUDIO_EXT };
