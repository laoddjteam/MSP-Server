'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');

const AUDIO_EXT = new Set(['.mp3', '.flac', '.wav', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.wma', '.ape', '.aiff', '.aif', '.dsf', '.dff']);

function trackIdOf(p) {
  return crypto.createHash('md5').update(String(p)).digest('hex').slice(0, 16);
}

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const en = e.name.toUpperCase();
    if (en === '$RECYCLE.BIN' || en === 'SYSTEM VOLUME INFORMATION') continue; // 回收站/系统目录
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.isFile() && AUDIO_EXT.has(path.extname(e.name).toLowerCase())) out.push(full);
  }
  return out;
}

function scan(mediaDir, dataDir) {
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
  // 无 ID3 标签的文件拿不到时长（列表显示 --:--）：后台用 ffprobe 逐个补齐，不阻塞扫描响应
  backfillDurations(rows);
  // 内嵌封面/歌词提取：用户 Mp3tag 精修的内容优先落为 sidecar（后台串行）
  try {
    const { backfillEmbedded } = require('./embedded');
    backfillEmbedded(rows, dataDir).catch((e) => console.warn('[embedded] 后台提取失败:', e.message));
  } catch { /* music-metadata 未安装时静默跳过 */ }
  return rows.length;
}

// ── ffprobe 后台补时长 ──
const { spawn, spawnSync } = require('child_process');
const ffprobeFail = new Set();
let ffprobePathCache = null;
function ffprobePath() {
  if (ffprobePathCache !== null) return ffprobePathCache;
  for (const c of ['/usr/bin/ffprobe', '/usr/local/bin/ffprobe']) {
    try { if (fs.existsSync(c)) { ffprobePathCache = c; return c; } } catch { /* ignore */ }
  }
  try { if (spawnSync('ffprobe', ['-version'], { timeout: 5000 }).status === 0) { ffprobePathCache = 'ffprobe'; return 'ffprobe'; } } catch { /* ignore */ }
  ffprobePathCache = '';
  return '';
}
function probeDuration(file) {
  return new Promise((resolve) => {
    const ff = ffprobePath();
    if (!ff) return resolve(null);
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; try { child.kill(); } catch {} resolve(null); } }, 15000);
    const child = spawn(ff, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nk=1:nw=1', file], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c.toString(); });
    child.on('close', () => {
      if (done) return;
      done = true; clearTimeout(timer);
      const v = parseFloat(out.trim());
      resolve(Number.isFinite(v) && v > 0 ? v : null);
    });
    child.on('error', () => { if (!done) { done = true; clearTimeout(timer); resolve(null); } });
  });
}
async function backfillDurations(rows) {
  if (!ffprobePath()) return;
  const todo = rows.filter((r) => !r.duration && r.path && fs.existsSync(r.path) && !ffprobeFail.has(r.path)).slice(0, 500);
  if (!todo.length) return;
  console.log('[library] ffprobe 后台补时长：' + todo.length + ' 首');
  const updates = [];
  for (const r of todo) {
    const d = await probeDuration(r.path);
    if (d) updates.push({ track_key: r.track_key, duration: d });
    else ffprobeFail.add(r.path);
  }
  if (updates.length) {
    try { db.updateDurations(updates); console.log('[library] 已补时长 ' + updates.length + ' 首'); } catch (e) { console.warn('[library] 补时长失败:', e.message); }
  }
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

function sidecar(track, exts, dataDir) {
  // 新位置优先：{dataDir}/covers|lyrics/{track_key}{ext}（服务器存储区，不污染用户音乐目录）
  if (dataDir && track && track.track_key) {
    const sub = exts[0] === '.lrc' ? 'lyrics' : 'covers';
    for (const ext of exts) {
      const p = path.join(dataDir, sub, track.track_key + ext);
      if (fs.existsSync(p)) return p;
    }
  }
  // 兼容旧位置：音频同目录 sidecar（历史刮削产物/用户手放的）
  if (!track || !track.path) return '';
  const base = track.path.slice(0, track.path.length - path.extname(track.path).length);
  for (const ext of exts) {
    const p = base + ext;
    if (fs.existsSync(p)) return p;
  }
  return '';
}

// 写入路径：dataDir 有值时归档到服务器存储区（covers/lyrics 子目录，按 track_key 命名），否则退回音频同目录
function storePath(track, dataDir, kind, ext) {
  if (dataDir && track && track.track_key) {
    const dir = path.join(dataDir, kind === 'lyrics' ? 'lyrics' : 'covers');
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
    return path.join(dir, track.track_key + ext);
  }
  const base = String(track.path || '').replace(/\.[^.]+$/, '');
  return base + ext;
}

function coverFile(track, dataDir) { return sidecar(track, ['.jpg', '.jpeg', '.png', '.webp'], dataDir); }
function lrcFile(track, dataDir) { return sidecar(track, ['.lrc'], dataDir); }

module.exports = { scan, organize, trackIdOf, coverFile, lrcFile, storePath, AUDIO_EXT };
