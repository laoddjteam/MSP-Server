'use strict';

// 本地歌词库：扫描 .lrc 目录 → 解析文件名建索引 → 匹配曲目 → 复制歌词到媒体同目录。
// 搜刮时优先用本地歌词，找不到才走在线源，保证数据留在本地。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');
const settings = require('./settings');

function lyricDir() {
  return String(settings.get('lyricDir') || '');
}

function parseLrcName(file) {
  let s = path.basename(file, path.extname(file)).trim();
  // 常见格式：歌手 - 标题.lrc / 标题.lrc / [歌手]标题.lrc
  s = s.replace(/^\[([^\]]+)\]\s*/, ($0, g) => g + ' - ');
  const parts = s.split(/\s+[-–—]\s+/);
  if (parts.length >= 2) return { artist: parts[0].trim(), title: parts.slice(1).join(' - ').trim() };
  return { artist: '', title: s };
}

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.isFile() && /\.lrc$/i.test(e.name)) out.push(full);
  }
  return out;
}

function keyOf(file) {
  return crypto.createHash('md5').update(path.resolve(file)).digest('hex').slice(0, 16);
}

function scan(dir) {
  dir = String(dir || lyricDir()).trim();
  if (!dir || !fs.existsSync(dir)) throw new Error('歌词目录不存在: ' + dir);
  const files = walk(dir);
  for (const f of files) {
    const { title, artist } = parseLrcName(f);
    db.addLyricIndex(keyOf(f), f, title, artist);
  }
  return { dir, files: files.length, total: db.countLyrics() };
}

// 为曲目匹配本地歌词并写入 sidecar
function apply(track, dataDir) {
  const base = String(track.path || '').replace(/\.[^.]+$/, '');
  // 歌词归档到服务器数据区（dataDir/lyrics/{track_key}.lrc），不污染用户音乐目录
  let dest;
  try {
    const library = require('./library');
    dest = library.storePath(track, dataDir, 'lyrics', '.lrc');
  } catch { dest = base + '.lrc'; }
  if (fs.existsSync(dest)) return true; // 已有歌词，不覆盖
  const tBase = path.basename(String(track.path || '')).replace(/\.[^.]+$/, '').toLowerCase();
  let r = db.findLyricByTitle(track.title || track.name, track.artist || '') ||
          db.findLyricByTrack(track.track_key);
  if (!r) {
    // 文件名兜底：lrc 文件名与音频文件名双向包含比对
    const all = db.listLyricIndex(3000);
    r = all.find((row) => {
      const lb = path.basename(row.lrc_path, path.extname(row.lrc_path)).toLowerCase();
      return lb && (lb === tBase || lb.includes(tBase) || tBase.includes(lb));
    }) || null;
  }
  if (!r || !fs.existsSync(r.lrc_path)) return false;
  // 回填索引：把这条歌词关联到曲目 key，下次直接命中
  if (track.track_key) db.addLyricIndex(track.track_key, r.lrc_path, track.title || track.name, track.artist || '');
  fs.copyFileSync(r.lrc_path, dest);
  return true;
}

function applyAll(limit = 200) {
  const tracks = db.listRawTracks(limit);
  let applied = 0;
  const unmatched = [];
  for (const t of tracks) {
    if (apply(t)) applied++;
    else unmatched.push((t.title || t.name || t.path || '').slice(0, 60));
  }
  return { total: tracks.length, applied, unmatched: unmatched.slice(0, 10) };
}

function importIntoMedia(dir, mediaDir) {
  dir = String(dir || lyricDir()).trim();
  if (!dir || !fs.existsSync(dir)) throw new Error('歌词目录不存在: ' + dir);
  let copied = 0;
  const files = walk(dir);
  const tracks = db.listRawTracks(500);
  for (const f of files) {
    const { title, artist } = parseLrcName(f);
    const base = path.basename(f, path.extname(f));
    for (const track of tracks) {
      const tBase = path.basename(String(track.path || '')).replace(/\.[^.]+$/, '');
      if (tBase === base || tBase.toLowerCase() === title.toLowerCase()) {
        const dest = String(track.path).replace(/\.[^.]+$/, '') + '.lrc';
        if (!fs.existsSync(dest)) { fs.copyFileSync(f, dest); copied++; }
        db.addLyricIndex(track.track_key, f, title, artist);
        break;
      }
    }
  }
  return { scanned: files.length, copied };
}

function importDir(dir) {
  dir = String(dir || '').trim();
  if (!dir || !fs.existsSync(dir)) throw new Error('目录不存在: ' + dir);
  const files = walk(dir);
  for (const f of files) {
    const { title, artist } = parseLrcName(f);
    db.addLyricIndex(keyOf(f), f, title, artist);
  }
  return { dir, files: files.length, total: db.countLyrics() };
}

module.exports = { lyricDir, parseLrcName, scan, apply, applyAll, importDir, importIntoMedia };
