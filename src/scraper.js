'use strict';

// 服务端全自动刮削：从文件名解析查询词 → 在线源匹配 → 写回 SQLite + 封面/歌词侧车文件。
// 完全复用 provider-broker，不引入新依赖。

const fs = require('fs');
const path = require('path');
const db = require('./db');
const broker = require('./provider-broker');
const settings = require('./settings');

function parseName(name) {
  let s = String(name || '').replace(/[_]+/g, ' ').trim();
  // 顺序很关键：先剥扩展名，才能让结尾的 [专辑]/（专辑） 被剥掉
  s = s.replace(/\.(mp3|flac|wav|ogg|m4a|aac|wma|ape|aiff)$/i, '')
       .replace(/\s*\(\s*(?:19|20)\d{2}\s*\)\s*$/, '')
       .replace(/\s*[\[（][^\]）]*[～~][^\]）]*[\]）]\s*$/, '')   // [A ～ B] 专辑双名
       .replace(/\s*\[[^\]]*\]\s*$/, '')
       .replace(/\s*（[^）]*）\s*$/, '')
       .trim();
  const parts = s.split(/\s+[-–—]\s+/);
  if (parts.length >= 2) {
    const a = parts[0].trim(), t = parts.slice(1).join(' - ').trim();
    // 文件名两种流派都存在："歌手 - 标题" 与 "标题 - 歌手[专辑]"——返回主解释 + 备用解释
    return { artist: a, title: t, alt: { artist: t, title: a } };
  }
  return { artist: '', title: s, alt: null };
}

// 关键词清洗：去曲号前缀（"005-"）、去括号/方括号注释段——提高日文/特殊命名命中率
function cleanKeyword(kw) {
  return String(kw || '')
    .replace(/^\s*\d{1,4}\s*[-_.．]\s*/, '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/【[^】]*】/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// ── 匹配算法：从客户端 main.js 移植（归一化 + Dice 二元组相似度）──
function normalizeText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\(\s*[^)]*(?:feat|ft|version|remix|live|cover|acoustic)[^)]*\)/g, '')
    .replace(/【[^】]*】/g, '')
    .replace(/\[[^\]]*(?:ver|live|remix)[^\]]*\]/g, '')
    .replace(/[\s~！!？?，,。.·\-—_:：;；'’"“”`()（）&/\\|]+/g, '');
}

function diceSimilarity(a, b) {
  a = normalizeText(a); b = normalizeText(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = new Map();
  for (let i = 0; i < a.length - 1; i++) { const g = a.slice(i, i + 2); grams.set(g, (grams.get(g) || 0) + 1); }
  let hit = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const g = b.slice(i, i + 2), c = grams.get(g) || 0;
    if (c > 0) { hit++; grams.set(g, c - 1); }
  }
  return (2 * hit) / ((a.length - 1) + (b.length - 1));
}

// 返回结果 0~100（客户端 0~1 × 100），标题权重 0.6 + 歌手 0.4
function orientScore(q, row) {
  // broker 搜索结果字段是 name（不是 title）——兼容两种
  const rt = row.title || row.name || '';
  const t = diceSimilarity(q.title, rt);
  const a = q.artist ? diceSimilarity(q.artist, row.artist || '') : 0.5;
  let score = (t * 0.6 + a * 0.4) * 100;
  // 完全包含关系直接给高分（处理日文名/中文名互译等情况）
  const nt = normalizeText(q.title), nr = normalizeText(rt);
  if (nt && nr && (nt === nr || nt.includes(nr) || nr.includes(nt))) score = Math.max(score, 90);
  return score;
}
function scoreMatch(track, row) {
  let best = orientScore({ artist: track.artist, title: track.title }, row);
  if (track.alt) best = Math.max(best, orientScore({ artist: track.alt.artist, title: track.alt.title }, row));
  return best;
}

// 本地封面优先：歌曲所在目录与上级（专辑根）里的专辑图片（用户自放 Cover.jpg 等）
function findLocalCover(trackPath) {
  try {
    const dir = path.dirname(trackPath);
    const re = /^(cover|folder|front|album|poster)\.(jpe?g|png|webp)$/i;
    for (const d of [dir, path.dirname(dir)]) {
      let names = [];
      try { names = fs.readdirSync(d); } catch { continue; }
      const hit = names.find((n) => re.test(n) && !n.startsWith('.'));
      if (hit) return path.join(d, hit);
    }
  } catch { /* ignore */ }
  return null;
}

// 内嵌标签读取（客户端逻辑第 1 步：Mp3tag 等打的标签优先于文件名）
let mmCache = null;
async function loadMM() {
  if (mmCache !== null) return mmCache;
  try {
    const raw = require('music-metadata');
    mmCache = raw.loadMusicMetadata ? await raw.loadMusicMetadata() : raw;
  } catch { mmCache = false; }
  return mmCache;
}
async function readTrackTags(track) {
  try {
    const mm = await loadMM();
    if (!mm || !mm.parseFile || !track.path || !fs.existsSync(track.path)) return {};
    const meta = await mm.parseFile(track.path, { duration: false });
    const c = meta.common || {};
    const artist = (Array.isArray(c.artistspec) && c.artistspec[0]) || c.artist || (Array.isArray(c.artist) && c.artist[0]) || '';
    return { title: String(c.title || '').trim(), artist: String(artist || '').trim(), album: String(c.album || '').trim() };
  } catch { return {}; }
}

async function scrapeOne(track, cfg, dataDir) {
  // 完全套用客户端 getFullSongInfo 的关键词逻辑：标签优先，文件名解析兜底并作为备选关键词
  const fn = parseName(track.name || track.title || path.basename(track.path || ''));
  const tags = await readTrackTags(track);
  const q = {
    title: tags.title || fn.title || '',
    artist: tags.artist || fn.artist || '',
    album: tags.album || fn.album || '',
    alt: (tags.title || tags.artist) ? fn.alt : null,
  };
  const keyword = [q.artist, q.title].filter(Boolean).join(' ');
  if (!keyword) return { ok: false, reason: 'no_keyword' };

  const sources = String(cfg.sources || 'qq,netease').split(',').map((s) => s.trim()).filter(Boolean)
    .map((s) => ({ musicbrainz: 'netease', lrclib: 'netease' }[s] || s)); // 过滤不支持的源名
  // 全源并行搜索：单首耗时 = 最慢源而非各源之和（提速 3-4 倍）
  const valid = sources.filter((provider) => broker.SUPPORTED.includes(provider));
  async function searchAll(kw) {
    const settled = await Promise.allSettled(valid.map((provider) => broker.search(provider, kw, 8)));
    let best = null;
    settled.forEach((r, i) => {
      if (r.status !== 'fulfilled' || !Array.isArray(r.value)) return;
      for (const row of r.value) {
        const sc = scoreMatch(q, row);
        if (!best || sc > best.score) best = { row, score: sc, provider: valid[i] };
      }
    });
    return best;
  }
  let best = await searchAll(keyword);
  // 首搜失败：用清洗后的简化关键词重试（去曲号/括号注释）
  if ((!best || best.score < 40)) {
    const cleanTitle = cleanKeyword(q.title || '');
    const altKw = [q.artist, cleanTitle].filter(Boolean).join(' ').trim();
    if (altKw && altKw !== keyword) {
      best = await searchAll(altKw);
      if (best) best.cleaned = true;
    }
  }
  if (!best || best.score < 40) return { ok: false, reason: 'no_match' };

  const row = best.row;
  // 整理进专属文件夹：默认关闭（绝不移动用户的音乐文件），管理台可开启
  const library = require('./library');
  if (cfg.organize) track = library.organize(track);
  // 内嵌元数据最高优先级：用户 Mp3tag 精修的内嵌封面/歌词先落 sidecar
  let embedded = { cover: false, lyrics: false };
  try {
    const embeddedMod = require('./embedded');
    embedded = await embeddedMod.extractEmbedded(track, dataDir);
  } catch { /* music-metadata 未安装时跳过 */ }
  const update = {
    track_key: track.track_key,
    path: track.path, folder: track.folder, name: track.name, ext: track.ext,
    // 用户标签优先：标签里已有的 title/artist/album 不被网络结果覆盖（刮取只为缺失字段补信息）
    title: tags.title || String(row.title || row.name || q.title).slice(0, 300),
    artist: tags.artist || String(row.artist || q.artist).slice(0, 300),
    album: tags.album || String(row.album || '').slice(0, 300),
    duration: Number(row.duration || track.duration || 0),
    size: track.size || 0, mtime: track.mtime || 0,
  };
  db.upsertTracks([update]);

  // 侧车文件：统一归档到服务器存储区（dataDir/covers|lyrics），不污染用户音乐目录
  let cover = false, lyric = false;
  const libraryMod = require('./library');
  const coverSidecar = libraryMod.coverFile(track, dataDir);
  const lrcSidecar = libraryMod.lrcFile(track, dataDir);
  // 已有侧车（内嵌提取的/之前刮的/用户手放的）一律视为最终结果，绝不覆盖
  const hasCoverSidecar = !!coverSidecar;
  const hasLrcSidecar = !!lrcSidecar;
  if (cfg.cover) {
    // 封面优先级：已有侧车 → 内嵌 → 本地图片文件（Cover.jpg 等）→ 网络下载
    if (hasCoverSidecar) cover = true;
    if (!cover && embedded.cover) cover = true;
    if (!cover) {
      const localCover = findLocalCover(track.path);
      if (localCover && !hasCoverSidecar) {
        try { fs.copyFileSync(localCover, libraryMod.storePath(track, dataDir, 'cover', '.jpg')); cover = true; } catch { /* ignore */ }
      }
    }
  }
  if (cfg.cover && !cover && row.cover) {
    try {
      if (hasCoverSidecar || fs.existsSync(libraryMod.storePath(track, dataDir, 'cover', '.jpg'))) { cover = true; } // 双保险：并发窗口内已被其他来源写好则不覆盖
      else {
        const resp = await fetch(String(row.cover).replace(/^http:/, 'https:'), { signal: AbortSignal.timeout(8000) });
        if (resp.ok) {
          const buf = Buffer.from(await resp.arrayBuffer());
          if (buf.length < 5 * 1024 * 1024) { fs.writeFileSync(libraryMod.storePath(track, dataDir, 'cover', '.jpg'), buf); cover = true; }
        }
      }
    } catch { /* ignore */ }
  }
  if (cfg.lyrics) {
    // 歌词优先级：已有侧车（绝不覆盖）→ 内嵌 → 本地歌词文件 → 网络下载
    if (hasLrcSidecar) lyric = true;
    if (!lyric && embedded.lyrics) lyric = true;
    if (!lyric) {
      const local = require('./lyrics');
      lyric = local.apply(track, dataDir);
    }
    if (!lyric) {
      try {
        const lr = await broker.lyrics(best.provider, String(row.id || ''));
        const text = lr && (lr.syncedLyrics || lr.lyrics || lr.plainLyrics);
        if (text) { fs.writeFileSync(libraryMod.storePath(track, dataDir, 'lyrics', '.lrc'), String(text), 'utf8'); lyric = true; }
      } catch { /* ignore */ }
    }
  }
  return { ok: true, provider: best.provider, score: best.score, cover, lyric, title: update.title, artist: update.artist };
}

// ── 歌手照片：网易云歌手搜索（type=100，无需登录）→ 下载 img1v1Url ──
const crypto = require('crypto');
function artistKeyOf(name) {
  return crypto.createHash('md5').update(String(name || '').trim().toLowerCase()).digest('hex').slice(0, 16);
}
async function scrapeArtistPhoto(name, dataDir) {
  const key = artistKeyOf(name);
  const dir = path.join(dataDir, 'artists');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, key + '.jpg');
  if (fs.existsSync(dest)) return { ok: true, cached: true };
  const url = 'https://music.163.com/api/search/get/web?s=' + encodeURIComponent(name) + '&type=100&limit=5';
  const resp = await fetch(url, { headers: { Referer: 'https://music.163.com', 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
  if (!resp.ok) throw new Error('search HTTP ' + resp.status);
  const d = await resp.json();
  const arts = (d.result && d.result.artists) || [];
  const pick = arts.find((a) => String(a.name || '').toLowerCase() === String(name).toLowerCase()) || arts[0];
  const pic = pick && (pick.img1v1Url || pick.picUrl);
  if (!pic) throw new Error('no_photo');
  const r2 = await fetch(String(pic).replace(/^http:/, 'https:'), { headers: { Referer: 'https://music.163.com' }, signal: AbortSignal.timeout(8000) });
  if (!r2.ok) throw new Error('photo HTTP ' + r2.status);
  const buf = Buffer.from(await r2.arrayBuffer());
  if (buf.length >= 5 * 1024 * 1024 || buf.length < 1024) throw new Error('bad_image');
  fs.writeFileSync(dest, buf);
  return { ok: true };
}
async function scrapeArtistPhotos(dataDir, limit = 80) {
  const tracks = db.listRawTracks(1000);
  const names = [...new Set(tracks.map((t) => (t.artist || '').trim()).filter(Boolean))].slice(0, limit);
  let scraped = 0, cached = 0;
  const failed = [];
  for (const n of names) {
    try {
      const r = await scrapeArtistPhoto(n, dataDir);
      if (r.cached) cached++; else scraped++;
    } catch (e) { failed.push(n + '（' + e.message + '）'); }
  }
  return { total: names.length, scraped, cached, failed: failed.slice(0, 10) };
}

function listUnscraped(limit = 100) {
  // 取全量再过滤：避免前 N 条被已刮曲目占满导致「待刮 0」假象
  return db.listRawTracks(2000).filter((t) => !t.artist || !t.album || t.title === t.name).slice(0, limit);
}

let running = false;
let progress = { running: false, total: 0, done: 0, success: 0, failed: 0, current: '', startedAt: null, finishedAt: null, lastSummary: null };
function getProgress() { return Object.assign({}, progress); }
function isRunning() { return running; }

async function run(options = {}) {
  const cfg = settings.scrape();
  const dataDir = String(options.dataDir || '');
  if (!cfg.enabled) return { ok: false, reason: 'disabled' };
  if (running) return { ok: false, reason: 'already_running' };
  running = true;
  const results = [];
  try {
    if (options.trackKey) {
      const t = db.getTrack(options.trackKey);
      if (!t) return { ok: false, reason: 'not_found' };
      progress = { running: true, total: 1, done: 0, success: 0, failed: 0, current: t.title || t.name || '', startedAt: Date.now(), finishedAt: null, lastSummary: progress.lastSummary };
      const r0 = await scrapeOne(t, cfg, dataDir);
      results.push({ track: t.track_key, ...r0 });
      progress.done = 1; if (r0.ok) progress.success = 1; else progress.failed = 1;
    } else {
      progress = { running: true, total: 0, done: 0, success: 0, failed: 0, current: '', startedAt: Date.now(), finishedAt: null, lastSummary: progress.lastSummary };
      try { progress.total = db.allTracks().filter((t) => !t.artist).length; } catch { progress.total = 0; }
      // 批次循环：一直刮到曲库里没有待刮曲目（或达到单次上限），批间缓冲防上游限流
      const batch = 50;
      const maxTotal = Math.max(1, Math.min(Number(options.maxTotal) || 500, 2000));
      let total = 0;
      for (;;) {
        const only = listUnscraped(batch);
        if (!only.length) break;
        const concurrency = cfg.concurrency;
        let cursor = 0;
        async function worker() {
          while (cursor < only.length) {
            const t = only[cursor++];
            progress.current = (t.title || t.name || '').slice(0, 40);
            try {
              const r = await scrapeOne(t, cfg, dataDir);
              results.push({ track: t.track_key, ...r });
              progress.done++; if (r.ok) progress.success++; else progress.failed++;
            } catch (e) {
              results.push({ track: t.track_key, ok: false, error: e.message });
              progress.done++; progress.failed++;
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(concurrency, only.length) }, worker));
        total += only.length;
        progress.total = Math.max(progress.total, progress.done);
        if (total >= maxTotal || only.length < batch) break;
        await new Promise((r) => setTimeout(r, 2500));
      }
    }
    // 曲目刮削完成后：为新歌手抓取头像（网易云歌手搜索，存 dataDir/artists/）
    let artistPhotos = null;
    if (dataDir) {
      try { artistPhotos = await scrapeArtistPhotos(dataDir, 60); } catch { artistPhotos = null; }
    }
    return {
      ok: true,
      total: results.length,
      success: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      artistPhotos,
      results: results.slice(0, 50),
    };
  } finally {
    running = false;
    progress.running = false;
    progress.finishedAt = Date.now();
    progress.current = '';
    progress.lastSummary = {
      total: progress.total, done: progress.done, success: progress.success, failed: progress.failed,
      elapsedSec: progress.startedAt ? Math.round((progress.finishedAt - progress.startedAt) / 1000) : 0,
      failures: results.filter((r) => !r.ok).slice(-30).map((r) => {
        const t = db.getTrack(r.track) || {};
        return { title: String(t.title || t.name || '').slice(0, 50), reason: String(r.reason || r.error || '未知').slice(0, 80) };
      }),
    };
  }
}


module.exports = { parseName, scrapeOne, listUnscraped, run, isRunning, getProgress, artistKeyOf, scrapeArtistPhoto, scrapeArtistPhotos };
