'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const broker = require('../src/provider-broker');

function mockFetch(handler) {
  const original = global.fetch;
  global.fetch = async (url, options) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(handler(String(url), options || {})),
  });
  return () => { global.fetch = original; };
}

test('网易搜索结果规范化且不回传 Cookie', async () => {
  const restore = mockFetch((url) => {
    assert.match(url, /music\.163\.com/);
    return { result: { songs: [{ id: 42, name: '歌', artists: [{ name: '甲' }], album: { name: '专', picUrl: 'http://p' }, dt: 125000 }] } };
  });
  try {
    const rows = await broker.search('netease', '关键词', 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, '42');
    assert.equal(rows[0].artist, '甲');
    assert.equal(rows[0].duration, 125);
    assert.equal(rows[0]._viaServer, true);
    assert.ok(!JSON.stringify(rows).includes('os=pc'));
  } finally { restore(); }
});

test('QQ 搜索把 songmid 映射为统一 id', async () => {
  const restore = mockFetch(() => ({
    data: { song: { list: [{ songmid: 'mid1', songname: '曲', singer: [{ name: '乙' }], interval: 200 }] } },
  }));
  try {
    const rows = await broker.search('qq', '曲', 10);
    assert.equal(rows[0].id, 'mid1');
    assert.equal(rows[0].provider, 'qq');
  } finally { restore(); }
});

test('不支持的音源被拒绝', async () => {
  await assert.rejects(() => broker.search('unknown', 'x'), /不支持的音源/);
});

test('网易播放地址从服务端代理返回', async () => {
  const restore = mockFetch(() => ({ data: [{ url: 'http://cdn.example/a.mp3', br: 320000 }] }));
  try {
    const res = await broker.resolve('netease', '42');
    assert.equal(res.url, 'https://cdn.example/a.mp3');
  } finally { restore(); }
});
