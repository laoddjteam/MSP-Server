'use strict';

// embedded.js — 音频文件内嵌元数据提取（封面 + 歌词）
// 用户用 Mp3tag 等工具精修过的内嵌封面/歌词优先于网络刮削。
// 依赖 music-metadata（服务器 app 目录 npm install music-metadata），纯 JS 无外部二进制。

const fs = require('fs');
const path = require('path');

// CJS 入口加载 ESM 包（v10），失败时置 null（本地开发环境未装依赖也能跑扫描）
let mmPromise = null;
try {
  const mmRaw = require('music-metadata');
  mmPromise = (async () => {
    if (mmRaw && typeof mmRaw.loadMusicMetadata === 'function') {
      const mod = await mmRaw.loadMusicMetadata();
      return mod.parseFile ? mod : (mod.default && mod.default.parseFile ? mod.default : mod);
    }
    if (mmRaw && typeof mmRaw.parseFile === 'function') return mmRaw;
    return mmRaw;
  })();
} catch { mmPromise = null; }

// 提取失败/无内嵌记忆：避免每次扫描重复全量解析
const skip = new Set();

function sidecarBase(track) {
  return String(track.path || '').replace(/\.[^.]+$/, '');
}

// 产物归档路径：dataDir 有值 → {dataDir}/covers|lyrics/{track_key}{ext}（服务器存储区，不污染音乐目录）；否则退回音频同目录
function storeFile(track, dataDir, kind, ext) {
  if (dataDir && track && track.track_key) {
    const dir = path.join(dataDir, kind === 'lyrics' ? 'lyrics' : 'covers');
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
    return path.join(dir, track.track_key + ext);
  }
  return sidecarBase(track) + ext;
}
function existsStored(track, dataDir, kind) {
  const exts = kind === 'lyrics' ? ['.lrc'] : ['.jpg', '.png'];
  for (const ext of exts) {
    const p = storeFile(track, dataDir, kind, ext);
    if (fs.existsSync(p)) return true;
  }
  return false;
}

/**
 * 提取内嵌封面/歌词写为 sidecar（base.jpg / base.lrc）。
 * 只在 sidecar 缺失时提取；无内嵌或解析失败的路径记入 skip。
 * @returns {Promise<{cover:boolean, lyrics:boolean}>}
 */
async function extractEmbedded(track, dataDir) {
  const result = { cover: false, lyrics: false };
  if (!track || !track.path || !fs.existsSync(track.path)) return result;
  if (!mmPromise) return result;
  const needCover = !existsStored(track, dataDir, 'cover');
  const needLyrics = !existsStored(track, dataDir, 'lyrics');
  if (!needCover && !needLyrics) return result;
  if (skip.has(track.path)) return result;
  try {
    const mm = await mmPromise;
    const meta = await mm.parseFile(track.path, { duration: false });
    const common = meta.common || {};
    // 内嵌封面：优先 Front Cover
    if (needCover && Array.isArray(common.picture) && common.picture.length) {
      const pic = common.picture.find((p) => /front/i.test(String(p.type || ''))) || common.picture[0];
      const buf = pic && pic.data ? Buffer.from(pic.data) : null;
      const fmt = /png/i.test(String((pic && pic.format) || '')) ? '.png' : '.jpg';
      if (buf && buf.length > 1024 && buf.length < 8 * 1024 * 1024) {
        fs.writeFileSync(storeFile(track, dataDir, 'cover', fmt), buf);
        result.cover = true;
      }
    }
    // 内嵌歌词：USLT/SYLT → common.lyrics（LRC 时间轴文本原样保留）
    if (needLyrics && Array.isArray(common.lyrics) && common.lyrics.length) {
      // music-metadata v10 的 lyrics 元素是对象 {text, syncText?, descriptor?}——取 text 字段
      const text = common.lyrics
        .map((l) => (l && typeof l === 'object') ? String(l.text || '') : String(l))
        .filter(Boolean).join('\n').trim();
      if (text.length > 8 && !text.includes('[object Object]')) {
        fs.writeFileSync(storeFile(track, dataDir, 'lyrics', '.lrc'), text, 'utf8');
        result.lyrics = true;
      }
    }
    if (!result.cover && !result.lyrics) skip.add(track.path);
  } catch {
    skip.add(track.path);
  }
  return result;
}

/** 扫描后台流水线：对缺 sidecar 的曲目批量提取（串行，避免 IO 风暴） */
async function backfillEmbedded(rows, dataDir) {
  const todo = (rows || []).filter((r) => {
    if (!r.path || !fs.existsSync(r.path) || skip.has(r.path)) return false;
    return !existsStored(r, dataDir, 'cover') || !existsStored(r, dataDir, 'lyrics');
  });
  if (!todo.length || !mmPromise) return;
  console.log('[embedded] 后台提取内嵌封面/歌词：' + todo.length + ' 首');
  let ok = 0;
  for (const r of todo) {
    const res = await extractEmbedded(r, dataDir);
    if (res.cover || res.lyrics) ok++;
  }
  console.log('[embedded] 内嵌提取完成：' + ok + ' 首有收获');
}

module.exports = { extractEmbedded, backfillEmbedded, sidecarBase };
