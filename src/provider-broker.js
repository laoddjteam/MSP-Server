'use strict';

// 服务端音源代理：统一搜索 / 播放地址 / 歌词接口
// 平台 Cookie 只从保险箱按 userId 读取，绝不写日志、绝不返回给客户端

const vault = require('./vault');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const SUPPORTED = ['netease', 'qq', 'kugou', 'bilibili'];

function assertProvider(provider) {
  if (!SUPPORTED.includes(provider)) {
    const e = new Error(`不支持的音源: ${provider}`);
    e.code = 'E_BAD_PROVIDER';
    throw e;
  }
}

function cookieFor(secret, userId, provider) {
  try { return vault.get(secret, userId, provider) || ''; }
  catch { return ''; }
}

async function request(url, options = {}) {
  const { headers = {}, method = 'GET', body, timeout = 12000 } = options;
  const resp = await fetch(url, {
    method,
    headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', ...headers },
    body,
    signal: AbortSignal.timeout(timeout),
  });
  if (!resp.ok) throw new Error(`上游 HTTP ${resp.status}`);
  const text = await resp.text();
  try { return JSON.parse(text); }
  catch { return text; }
}

function clean(str) {
  return String(str == null ? '' : str)
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
}

function https(url) {
  if (!url) return null;
  if (url.startsWith('//')) return 'https:' + url;
  return String(url).replace(/^http:/, 'https:');
}

function decodeBase64(value) {
  if (!value) return null;
  try { return Buffer.from(String(value), 'base64').toString('utf8'); }
  catch { return null; }
}

// ── 网易云 ──
async function neteaseSearch(keyword, limit) {
  const cookie = 'os=pc; appver=2.9.7';
  const url = `https://music.163.com/api/search/get?s=${encodeURIComponent(keyword)}&type=1&limit=${limit}&offset=0`;
  const data = await request(url, { headers: { Referer: 'https://music.163.com/', Cookie: cookie } });
  const songs = data && data.result && data.result.songs;
  if (!Array.isArray(songs)) return [];
  return songs.map((s) => ({
    provider: 'netease',
    id: String(s.id),
    name: s.name,
    artist: (s.artists || s.ar || []).map((a) => a.name).join('/'),
    album: (s.album || s.al) && (s.album || s.al).name,
    duration: s.duration || s.dt ? Math.round((s.duration || s.dt) / 1000) : null,
    cover: s.album && s.album.picUrl ? https(s.album.picUrl) + '?param=800y800' : null,
    fee: s.fee || 0,
    playable: !(s.privilege && s.privilege.plLevel === 'none'),
  }));
}

async function neteaseResolve(id, cookie) {
  const url = `https://music.163.com/api/song/enhance/player/url?ids=${encodeURIComponent(`[${id}]`)}&br=320000`;
  const data = await request(url, {
    headers: { Referer: 'https://music.163.com/', Cookie: `${cookie || ''}; os=pc; appver=2.9.7`.trim().replace(/^;/, '') },
  });
  const item = data && data.data && data.data[0];
  return item && item.url ? { url: https(item.url), br: item.br, size: item.size } : { url: null, message: '可能需要登录或 VIP' };
}

async function neteaseLyrics(id, cookie) {
  const url = `https://music.163.com/api/song/lyric?id=${encodeURIComponent(id)}&lv=-1&tv=-1&kv=-1`;
  const data = await request(url, { headers: { Referer: 'https://music.163.com/', Cookie: `${cookie||''}; os=pc`.trim().replace(/^;/, '') } });
  return {
    source: 'netease',
    syncedLyrics: (data.lrc && data.lrc.lyric) || null,
    translationLyrics: (data.tlyric && data.tlyric.lyric) || null,
    plainLyrics: (!data.lrc && data.txt && data.txt.lyric) || null,
  };
}

// ── QQ 音乐 ──
async function qqSearch(keyword, limit) {
  const url = `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=${encodeURIComponent(keyword)}&format=json&p=1&n=${limit}`;
  const data = await request(url, { headers: { Referer: 'https://y.qq.com/' } });
  const list = data && data.data && data.data.song && data.data.song.list;
  if (!Array.isArray(list)) return [];
  return list.map((s) => ({
    provider: 'qq',
    id: s.songmid,
    songmid: s.songmid,
    songid: s.songid,
    name: s.songname,
    artist: (s.singer || []).map((x) => x.name).join('/'),
    album: s.albumname,
    duration: s.interval,
    cover: s.albummid ? `https://y.qq.com/music/photo_new/T002R800x800M000${s.albummid}.jpg` : null,
    vip: (s.pay && s.pay.payplay === 1) || s.isonly === 1,
  }));
}

async function qqResolve(id, cookie) {
  const guid = String(Math.floor(Math.random() * 1e10));
  const uinMatch = cookie && cookie.match(/p_uin=o?(\d+)/);
  const uin = uinMatch ? uinMatch[1] : '0';
  for (const prefix of ['M500', 'M800', 'C400']) {
    const filename = `${prefix}${id}.${prefix === 'C400' ? 'm4a' : 'mp3'}`;
    const data = {
      req: { module: 'CDN.SrfCdnDispatchServer', method: 'GetCdnDispatch', param: { guid, calltype: 0, userip: '' } },
      req_0: {
        module: 'vkey.GetVkeyServer', method: 'CgiGetVkey',
        param: { filename: [filename], guid, songmid: [id], songtype: [0], uin, loginflag: 1, platform: '20' },
      },
    };
    const url = `https://u.y.qq.com/cgi-bin/musicu.fcg?data=${encodeURIComponent(JSON.stringify(data))}`;
    const resp = await request(url, { headers: { Referer: 'https://y.qq.com/', Cookie: cookie || '' } });
    const part = resp && resp.req_0 && resp.req_0.data;
    const info = part && part.midurlinfo && part.midurlinfo[0];
    if (info && info.purl) {
      const cdn = https((part.sip && part.sip[0]) || 'https://dl.stream.qqmusic.qq.com/');
      return { url: cdn.replace(/\/$/, '') + '/' + String(info.purl).replace(/^\//, ''), quality: prefix };
    }
  }
  return { url: null, message: '歌曲需要 VIP 或登录' };
}

async function qqLyrics(id) {
  const url = `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(id)}&g_tk=5381&format=json&nobase64=1`;
  const data = await request(url, { headers: { Referer: 'https://y.qq.com/' } });
  return {
    source: 'qq',
    lyric: String(data.lyric || ''),
    trans: String(data.trans || ''),
    // nobase64=1 时上游返回明文；旧版 base64 解码会误伤纯英文歌词，直接用明文
    syncedLyrics: data.lyric || null,
    translationLyrics: data.trans || null,
  };
}

// ── 酷狗 ──
async function kugouSearch(keyword, limit) {
  const url = `https://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=${encodeURIComponent(keyword)}&page=1&pagesize=${limit}&showtype=1`;
  const data = await request(url, { headers: { Referer: 'https://www.kugou.com/' } });
  const list = data && data.data && data.data.info;
  if (!Array.isArray(list)) return [];
  return list.filter((s) => s && s.hash).slice(0, limit).map((s) => {
    const privilege = Number(s.privilege ?? 0);
    const payType = Number(s.pay_type || 0);
    const paid = privilege === 10;
    const cover = (s.trans_param && s.trans_param.union_cover) || s.imgurl || '';
    return {
      provider: 'kugou',
      id: s.hash,
      hash: s.hash,
      albumId: s.album_id || '',
      name: clean(s.songname_original || s.songname),
      artist: clean(s.singername),
      album: clean(s.album_name),
      duration: s.duration || null,
      cover: cover ? https(cover.replace('{size}', '800')) : null,
      vip: !paid && (privilege > 0 || payType > 0),
      paid,
    };
  });
}

async function kugouResolve(id, cookie, extra) {
  if (!/^[a-f0-9]{32}$/i.test(String(id))) return { url: null, message: '无效的酷狗歌曲 hash' };
  const albumId = String((extra && extra.albumId) || '');
  const url = `https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=${encodeURIComponent(id)}&album_id=${encodeURIComponent(albumId)}`;
  const data = await request(url, { headers: { Referer: 'https://m.kugou.com/', Cookie: cookie || '' } });
  const direct = data.url || (Array.isArray(data.backup_url) && data.backup_url.find(Boolean));
  return direct
    ? { url: https(direct), br: data.bitRate || null }
    : { url: null, message: data.error || '歌曲暂不可播放，可能需要 VIP 或登录' };
}

// ── B 站 ──
async function bilibiliSearch(keyword, limit) {
  const url = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(keyword)}&page_size=${limit}&page=1`;
  const data = await request(url, { headers: { Referer: 'https://www.bilibili.com/' } });
  const list = data && data.data && data.data.result;
  if (!Array.isArray(list)) return [];
  return list.slice(0, limit).map((v) => ({
    provider: 'bilibili',
    id: v.bvid,
    bvid: v.bvid,
    aid: v.aid || v.id,
    name: clean(v.title),
    title: clean(v.title),
    artist: clean(v.author),
    cover: https(v.pic),
    duration: v.duration,
    play: v.play,
  }));
}

async function bilibiliResolve(id, cookie) {
  const view = await request(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(id)}`, {
    headers: { Referer: 'https://www.bilibili.com/', Cookie: cookie || '' },
  });
  const cid = view && view.data && view.data.cid;
  if (!cid) return { url: null, message: '无法获取视频 cid' };
  const play = await request(`https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(id)}&cid=${cid}&qn=64&fnval=0&fourk=0`, {
    headers: { Referer: 'https://www.bilibili.com/', Cookie: cookie || '' },
  });
  const durl = play && play.data && play.data.durl && play.data.durl[0];
  return durl && durl.url ? { url: https(durl.url), cid } : { url: null, message: '无法获取播放地址' };
}

const SEARCH = { netease: neteaseSearch, qq: qqSearch, kugou: kugouSearch, bilibili: bilibiliSearch };
const RESOLVE = { netease: neteaseResolve, qq: qqResolve, kugou: kugouResolve, bilibili: bilibiliResolve };
const LYRICS = { netease: neteaseLyrics, qq: qqLyrics };

// 每源全局节流：并发 worker 也按源串行化，防止打爆上游 API 被风控
const lastReqAt = {};
const SRC_GAP_MS = 350;
async function throttle(provider) {
  const prev = lastReqAt[provider] || 0;
  const gap = Date.now() - prev;
  if (gap < SRC_GAP_MS) await new Promise((r) => setTimeout(r, SRC_GAP_MS - gap));
  lastReqAt[provider] = Date.now();
}

async function search(provider, keyword, limit = 30, secret = '', userId = '') {
  await throttle(provider);
  assertProvider(provider);
  const q = String(keyword || '').trim();
  if (!q) return [];
  const cookie = cookieFor(secret, userId, provider);
  const fn = SEARCH[provider];
  const n = Math.max(1, Math.min(Number(limit) || 30, 50));
  const rows = await fn(q, n, cookie);
  return rows.slice(0, n).map((r) => ({ ...r, _viaServer: true }));
}

async function resolve(provider, id, secret = '', userId = '', extra = {}) {
  await throttle(provider);
  assertProvider(provider);
  if (!id) throw new Error('缺少歌曲 id');
  const cookie = cookieFor(secret, userId, provider);
  return RESOLVE[provider](String(id), cookie, extra);
}

async function lyrics(provider, id, secret = '', userId = '') {
  await throttle(provider);
  assertProvider(provider);
  if (!LYRICS[provider]) return { source: provider, available: false };
  const cookie = cookieFor(secret, userId, provider);
  return LYRICS[provider](String(id), cookie);
}

module.exports = { SUPPORTED, search, resolve, lyrics, assertProvider };
