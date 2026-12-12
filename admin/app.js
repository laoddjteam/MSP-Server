'use strict';
const $ = id => document.getElementById(id);
let token = sessionStorage.getItem('msp_admin_token') || '';
let timer = null, currentPane = 'overview';

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { ...(opts.headers || {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) } });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json().catch(() => ({})) : await r.text();
  if (r.status === 401) { logout(); throw new Error('登录已过期'); }
  if (!r.ok) throw new Error(data.error?.message || '请求失败 ' + r.status);
  return data;
}
function logout() {
  token = ''; sessionStorage.removeItem('msp_admin_token'); clearInterval(timer);
  $('app').style.display = 'none'; $('loginWrap').style.display = '';
}
function fmt(ts) { return new Date(ts * 1000).toLocaleString('zh-CN', { hour12: false }); }
function size(n) { n = Number(n) || 0; return n > 1073741824 ? (n/1073741824).toFixed(2)+' GB' : n > 1048576 ? (n/1048576).toFixed(1)+' MB' : n > 1024 ? (n/1024).toFixed(1)+' KB' : n+' B'; }
function msg(el, text, ok = true) { el.textContent = text; el.style.color = ok ? 'var(--ok)' : 'var(--danger)'; }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

async function doLogin() {
  $('loginErr').textContent = '';
  try {
    const r = await fetch('/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: $('account').value.trim(), password: $('password').value, device: 'admin-web' }) });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error?.message || '登录失败');
    token = d.access_token; sessionStorage.setItem('msp_admin_token', token);
    $('password').value = ''; await enter();
  } catch (e) { $('loginErr').textContent = e.message; }
}
async function loadOverview() {
  // 容错：单个接口失败不影响其它面板加载
  const [ov, audit, info, fp] = await Promise.all([
    api('/api/v1/admin/overview').catch(() => null),
    api('/api/v1/admin/audit?limit=12').catch(() => ({ items: [] })),
    api('/api/v1/info').catch(() => null),
    api('/api/v1/fingerprint').catch(() => null),
  ]);
  const items = [['曲目', ov?.tracks], ['账号', ov?.users], ['在线会话', ov?.sessions], ['收藏', ov?.favorites],
    ['播放记录', ov?.history], ['已存凭据', ov?.credentials], ['24h 失败登录', ov?.failedLogins24h]];
  $('metrics').innerHTML = items.map(([k, v]) => `<div class="metric"><span>${k}</span><b class="${String(k).includes('失败') && v > 0 ? 'bad' : ''}">${v ?? '-'}</b></div>`).join('');
  $('audit').innerHTML = (audit.items || []).map(a => `<tr><td>${fmt(a.ts)}</td><td>${esc(a.action)}</td><td>${esc(a.ip || '-')}</td><td class="${a.ok ? 'ok' : 'bad'}">${a.ok ? '成功' : '失败'}</td></tr>`).join('');
  $('serverInfo').textContent = `版本 ${info?.version || '-'} · API v${info?.apiVersion ?? '-'} · ${info ? fmt(info.time) : '-'}`;
  $('fp').innerHTML = `<code>${esc(fp?.fingerprint || '-')}</code>`;
}
async function loadLibrary(q) {
  try { pollScrape(); } catch { /* ignore */ }
  const [d, sys] = await Promise.all([api('/api/v1/admin/tracks?limit=1000' + (q ? '&q=' + encodeURIComponent(q) : '')), api('/api/v1/admin/system')]);
  $('mediaInfo').textContent = '媒体目录：' + d.mediaDir + ' · 目录占用：' + size(sys.disk.total - sys.disk.free);
  $('tracks').innerHTML = d.tracks.map(t => `<tr><td>${esc(t.title || '-')}</td><td>${t.artist ? esc(t.artist) : '<span class="warn">未刮削</span>'}</td><td>${esc(t.album || '-')}</td><td>${Math.round(t.duration || 0)}s</td><td><button class="danger sm" onclick="delTrack('${t.track_key}')">删除</button></td></tr>`).join('') || '<tr><td colspan="5" class="sub">暂无曲目</td></tr>';
  $('trackCount').textContent = `显示 ${d.tracks.length} 首（最多 100）`;
}
async function delTrack(k) {
  if (!confirm('从曲库移除这首歌？（不删除磁盘文件）')) return;
  try { await api('/api/v1/admin/tracks', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trackKey: k }) }); loadLibrary(); }
  catch (e) { alert(e.message); }
}
async function loadUsers() {
  const [d, s] = await Promise.all([api('/api/v1/admin/users'), api('/api/v1/admin/sessions')]);
  $('users').innerHTML = d.users.map(u => `<tr><td>${esc(u.account)}</td><td>${esc(u.display_name || '-')}</td><td>${esc(u.email || '-')}</td><td>${u.role}</td><td>${fmt(u.created_at)}</td><td class="row">
    <select onchange="setRole('${u.id}',this.value)" style="width:auto;padding:3px;margin:0"><option ${u.role==='owner'?'selected':''}>owner</option><option ${u.role==='member'?'selected':''}>member</option><option ${u.role==='guest'?'selected':''}>guest</option></select>
    <button class="${u.banned ? 'ghost' : 'danger'} sm" onclick="banUser('${u.id}',${u.banned ? 'false' : 'true'},'${esc(u.account)}')">${u.banned ? '解封' : '封禁'}</button>
    <button class="danger sm" onclick="delUser('${u.id}','${esc(u.account)}')">删除</button></td></tr>`).join('');
  $('sessions').innerHTML = (s.items || []).map(x => {
    const expired = x.revoked_at || x.expires_at < Date.now()/1000;
    return `<tr><td>${esc(x.account || '-')}</td><td>${esc(x.device_id)}</td><td>${fmt(x.expires_at)}</td><td class="${expired ? 'warn' : 'ok'}">${x.revoked_at ? '已撤销' : expired ? '已过期' : '有效'}</td></tr>`;
  }).join('');
}
async function delUser(id, account) { if (!confirm('删除用户 ' + account + '？')) return; try { await api('/api/v1/admin/users/' + id, { method: 'DELETE' }); loadUsers(); } catch (e) { msg($('userMsg'), e.message, false); } }
async function setRole(id, role) { try { await api('/api/v1/admin/users/' + id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role }) }); } catch (e) { alert(e.message); loadUsers(); } }
async function loadSystem() {
  const s = await api('/api/v1/admin/system');
  $('sysMetrics').innerHTML = [['曲目', s.tracks], ['账号', s.users], ['在线会话', s.activeSessions],
    ['WebSocket 客户端', s.clients], ['数据库', size(s.dbSize)], ['运行时间', Math.round(s.uptime/3600)+'h']].map(([k,v]) => `<div class="metric"><span>${k}</span><b>${v}</b></div>`).join('');
  const mp = Math.round((s.memory.total - s.memory.free) / s.memory.total * 100);
  $('memBar').style.width = mp + '%'; $('memText').textContent = `${size(s.memory.total - s.memory.free)} / ${size(s.memory.total)} (${mp}%)`;
  const dp = s.disk.total ? Math.round((s.disk.total - s.disk.free) / s.disk.total * 100) : 0;
  $('diskBar').style.width = dp + '%'; $('diskText').textContent = s.disk.total ? `${size(s.disk.total - s.disk.free)} / ${size(s.disk.total)} (${dp}%)` : '不可用';
  $('runtime').innerHTML = `<tr><td>Node.js</td><td>${esc(s.node)}</td></tr><tr><td>服务时间</td><td>${fmt(s.time)}</td></tr><tr><td>审计记录</td><td>${s.auditTotal}（24h 失败 ${s.failures24h}）</td></tr><tr><td>登录方式</td><td>密码 / 邮箱验证码</td></tr>`;
}
async function loadBackups() {
  const d = await api('/api/v1/admin/backups');
  $('backups').innerHTML = (d.items || []).map(b => `<tr><td><code>${esc(b.name)}</code></td><td>${size(b.bytes)}</td><td>${new Date(b.createdAt).toLocaleString('zh-CN')}</td><td><a href="/api/v1/admin/backups/${encodeURIComponent(b.name)}" download>下载</a></td></tr>`).join('') || '<tr><td colspan="4" class="sub">暂无备份</td></tr>';
}
async function loadSettings() {
  const cfg = await api('/api/v1/admin/settings');
  const sm = cfg.smtp;
  $('smtpEnabled').checked = sm.enabled; $('smtpHost').value = sm.host || ''; $('smtpPort').value = sm.port || 587;
  $('smtpUser').value = sm.user || ''; $('smtpSecure').checked = sm.secure; $('smtpAllowPlain').checked = !!sm.allowPlain;
  const sc = cfg.scrape;
  $('scrapeEnabled').checked = sc.enabled; $('scrapeSources').value = sc.sources || ''; $('scrapeConcurrency').value = sc.concurrency;
  $('scrapeCover').checked = sc.cover; $('scrapeLyrics').checked = sc.lyrics; $('scrapeAutoOnScan').checked = sc.autoOnScan;
}
async function loadLyrics() {
  const d = await api('/api/v1/admin/lyrics');
  $('lyricDir').value = d.dir || '';
  $('lyricInfo').textContent = `索引歌词 ${d.count} 条` + (d.valid ? (d.valid.ok ? ` · 目录有效：${d.valid.path}` : ` · ${d.valid.message}`) : ' · 尚未设置歌词目录');
}
async function loadDomain() {
  const d = await api('/api/v1/admin/domain-guide');
  $('listenInfo').textContent = `服务监听 ${d.listen}${d.host === '0.0.0.0' ? '（局域网可直接访问）' : '（仅本机）'} · 公网地址 ${d.publicUrl || '尚未设置'} · 局域网可用 ${d.lanHint}`;
  $('domainSteps').innerHTML = d.steps.map(s => `<li>${esc(s)}</li>`).join('');
  $('caddyConf').textContent = d.caddy;
  $('nginxConf').textContent = d.nginx;
}
async function loadData() {
  const d = await api('/api/v1/admin/paths');
  $('dataPaths').innerHTML = [
    ['曲库数据库', d.dbPath], ['主密钥', d.secretPath], ['媒体目录', d.mediaDir],
    ['歌词库目录', d.lyricDir || '（未设置）'], ['备份目录', d.backupDir], ['配置文件', d.pathsFile],
  ].map(([k, v]) => `<tr><td style="width:140px;color:var(--muted)">${k}</td><td><code>${esc(v)}</code></td></tr>`).join('');
  $('pathDb').value = d.dbPath; $('pathSecret').value = d.secretPath;
  $('pathMedia').value = d.mediaDir; $('pathLyric').value = d.lyricDir || '';
  $('pathBackup').value = d.backupDir;
}
async function loadAll() {
  try {
    await loadOverview();
    if (currentPane === 'library') await loadLibrary();
    if (currentPane === 'users') await loadUsers();
    if (currentPane === 'system') { await loadSystem(); loadLogs(); }
    if (currentPane === 'backup') await loadBackups();
    if (currentPane === 'lyrics') await loadLyrics();
    if (currentPane === 'domain') await loadDomain();
    if (currentPane === 'data') await loadData();
    if (currentPane === 'settings') await loadSettings();
  } catch (e) { console.error(e); }
}
let logTimer = null;
async function loadLogs() {
  try {
    const d = await api('/api/v1/admin/logs?limit=400');
    const el = $('log-view');
    el.textContent = (d.path ? '来源: ' + d.path + '\n\n' : '') + (d.lines || []).join('\n');
    el.scrollTop = el.scrollHeight;
  } catch (e) { const el = $('log-view'); if (el) el.textContent = '读取失败: ' + e.message; }
}
document.addEventListener('DOMContentLoaded', () => {});
$('logRefreshBtn').onclick = loadLogs;
$('logAutoBtn').onclick = () => {
  if (logTimer) { clearInterval(logTimer); logTimer = null; $('logAutoBtn').textContent = '自动刷新：关'; }
  else { logTimer = setInterval(() => { if (currentPane === 'system') loadLogs(); }, 4000); $('logAutoBtn').textContent = '自动刷新：开'; }
};
$('logDownloadBtn').onclick = async () => {
  try {
    const r = await fetch('/api/v1/admin/logs/download', { headers: { Authorization: 'Bearer ' + token } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const blob = await r.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'msp-server.log'; a.click();
  } catch (e) { alert('下载失败: ' + e.message); }
};
async function enter() {
  $('loginWrap').style.display = 'none'; $('app').style.display = '';
  await loadAll(); clearInterval(timer); timer = setInterval(() => loadAll(), 30000);
}


document.querySelectorAll('.tab').forEach(t => t.onclick = () => {
  currentPane = t.dataset.pane;
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x === t));
  document.querySelectorAll('.pane').forEach(x => x.classList.toggle('active', x.id === 'pane-' + currentPane));
  loadAll();
});
$('loginBtn').onclick = doLogin;
$('logoutBtn').onclick = logout;
$('refreshBtn').onclick = () => loadAll().catch(e => alert(e.message));
$('password').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });

$('createUserBtn').onclick = async () => {
  const body = { account: $('newAccount').value.trim(), displayName: $('newDisplay').value.trim(), email: $('newEmail').value.trim(), password: $('newPassword').value, role: $('newRole').value };
  try {
    await api('/api/v1/admin/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    msg($('userMsg'), '用户已创建'); $('newAccount').value = ''; $('newPassword').value = ''; $('newEmail').value = ''; loadUsers();
  } catch (e) { msg($('userMsg'), e.message, false); }
};
$('revokeAllBtn').onclick = async () => {
  if (!confirm('撤销所有用户的登录会话？')) return;
  try { await api('/api/v1/admin/sessions', { method: 'DELETE' }); loadUsers(); } catch (e) { alert(e.message); }
};
$('scanBtn').onclick = async () => {
  msg($('libMsg'), '扫描中…');
  try { const r = await api('/api/v1/library/scan', { method: 'POST' }); msg($('libMsg'), `扫描完成：${r.count} 首`); loadLibrary(); }
  catch (e) { msg($('libMsg'), e.message, false); }
};
let scrapePollTimer = null;
function startScrapePoll() {
  if (scrapePollTimer) return;
  $('scrapeProgress').style.display = '';
  $('scrapeProgress').dataset.wasRunning = '1';
  scrapePollTimer = setInterval(pollScrape, 2000);
  pollScrape();
}
async function pollScrape() {
  try {
    const p = await api('/api/v1/library/scrape/status');
    $('scrapeProgress').style.display = '';
    if (p.running) {
      const pct = p.total ? Math.round(p.done / p.total * 100) : (p.done ? 5 : 0);
      $('scrapeProgressFill').style.width = pct + '%';
      const secs = p.startedAt ? Math.round((Date.now() - p.startedAt) / 1000) : 0;
      $('scrapeProgressText').textContent = `已刮 ${p.done}/${p.total}（成功 ${p.success} · 失败 ${p.failed}）· ${secs}s · 当前: ${p.current || '…'}`;
      $('scrapeProgress').dataset.wasRunning = '1';
      return;
    }
    clearInterval(scrapePollTimer); scrapePollTimer = null;
    if ($('scrapeProgress').dataset.wasRunning === '1') {
      const s = p.lastSummary || p;
      $('scrapeProgressFill').style.width = '100%';
      const secs = s.elapsedSec || (p.startedAt && p.finishedAt ? Math.round((p.finishedAt - p.startedAt) / 1000) : 0);
      let text = `刮削完成：成功 ${s.success} / 失败 ${s.failed}（${secs}s）`;
      if (s.failures && s.failures.length) text += '\n失败明细：\n' + s.failures.map((f) => `· 《${f.title}》${f.reason}`).join('\n');
      $('scrapeProgressText').textContent = text;
      loadLibrary();
    } else if (p.lastSummary) {
      let text = `上次刮削：成功 ${p.lastSummary.success} / 失败 ${p.lastSummary.failed}（${p.lastSummary.elapsedSec || 0}s）`;
      if (p.lastSummary.failures && p.lastSummary.failures.length) text += '\n失败明细：\n' + p.lastSummary.failures.map((f) => `· 《${f.title}》${f.reason}`).join('\n');
      $('scrapeProgressText').textContent = text;
    } else {
      $('scrapeProgress').style.display = 'none';
    }
    $('scrapeProgress').dataset.wasRunning = '';
  } catch { /* 网络抖动忽略 */ }
}
$('scrapeNowBtn').onclick = async () => {
  msg($('libMsg'), '');
  try {
    const r = await api('/api/v1/library/scrape', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"limit":500}' });
    if (r.started) { msg($('libMsg'), '后台刮削已启动，实时进度见下方'); startScrapePoll(); }
    else { msg($('libMsg'), `完成：成功 ${r.success} / 失败 ${r.failed}`); loadLibrary(); }
  }
  catch (e) { msg($('libMsg'), e.message, false); }
};
$('trackSearchBtn').onclick = () => loadLibrary($('trackSearch').value.trim());
$('createBackupBtn').onclick = async () => {
  msg($('backupMsg'), '备份中…');
  try { const r = await api('/api/v1/admin/backups', { method: 'POST' }); msg($('backupMsg'), `已生成 ${r.name}`); loadBackups(); }
  catch (e) { msg($('backupMsg'), e.message, false); }
};
$('restoreBtn').onclick = async () => {
  const f = $('restoreFile').files[0];
  if (!f) return alert('请选择备份文件');
  if (!confirm('恢复会覆盖当前数据库与密钥，确定继续？')) return;
  msg($('restoreMsg'), '恢复中…');
  try {
    const buf = await f.arrayBuffer();
    const r = await fetch('/api/v1/admin/restore', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Authorization: 'Bearer ' + token }, body: buf });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error?.message || '恢复失败');
    msg($('restoreMsg'), '恢复成功，建议重启服务'); loadAll();
  } catch (e) { msg($('restoreMsg'), e.message, false); }
};
$('saveMailBtn').onclick = async () => {
  const body = { smtp: { enabled: $('smtpEnabled').checked, host: $('smtpHost').value.trim(), port: $('smtpPort').value.trim(), user: $('smtpUser').value.trim(), secure: $('smtpSecure').checked, allowPlain: $('smtpAllowPlain').checked, from: $('smtpUser').value.trim() } };
  if ($('smtpPassword').value) body.smtp.password = $('smtpPassword').value;
  try { await api('/api/v1/admin/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); $('smtpPassword').value = ''; msg($('mailMsg'), '已保存'); }
  catch (e) { msg($('mailMsg'), e.message, false); }
};
$('testMailBtn').onclick = async () => {
  try { await api('/api/v1/admin/mail/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: $('testMailTo').value.trim() }) }); msg($('mailMsg'), '测试邮件已发送'); }
  catch (e) { msg($('mailMsg'), e.message, false); }
};
$('saveScrapeBtn').onclick = async () => {
  const body = { scrape: { enabled: $('scrapeEnabled').checked, sources: $('scrapeSources').value.trim(), concurrency: $('scrapeConcurrency').value.trim(), cover: $('scrapeCover').checked, lyrics: $('scrapeLyrics').checked, autoOnScan: $('scrapeAutoOnScan').checked } };
  try { await api('/api/v1/admin/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); msg($('scrapeMsg'), '已保存'); }
  catch (e) { msg($('scrapeMsg'), e.message, false); }
};


async function banUser(id, banned, account) {
  if (!confirm((banned ? '封禁' : '解封') + '用户 ' + account + '？')) return;
  try { await api('/api/v1/admin/users/' + id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ banned }) }); loadUsers(); }
  catch (e) { alert(e.message); }
}
$('scanLyricsBtn').onclick = async () => {
  msg($('lyricMsg'), '扫描中…');
  try { const r = await api('/api/v1/admin/lyrics/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dir: $('lyricDir').value.trim() }) }); msg($('lyricMsg'), `索引完成：${r.files} 个文件，共 ${r.total} 条`); loadLyrics(); }
  catch (e) { msg($('lyricMsg'), e.message, false); }
};
$('applyLyricsBtn').onclick = async () => {
  msg($('lyricMsg'), '导入中…');
  try { const r = await api('/api/v1/admin/lyrics/apply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"limit":200}' }); msg($('lyricMsg'), `匹配 ${r.applied} / ${r.total} 首${r.unmatched && r.unmatched.length ? '；未匹配: ' + r.unmatched.join('、') : ''}`); loadLyrics(); }
  catch (e) { msg($('lyricMsg'), e.message, false); }
};
$('importLyricsBtn').onclick = async () => {
  msg($('importLyricMsg'), '导入中…');
  try { const r = await api('/api/v1/admin/lyrics/apply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dir: $('importLyricDir').value.trim() }) }); msg($('importLyricMsg'), `导入 ${r.files} 个文件，共 ${r.total} 条`); loadLyrics(); }
  catch (e) { msg($('importLyricMsg'), e.message, false); }
};
$('savePathsBtn').onclick = async () => {
  const body = { dbPath: $('pathDb').value.trim(), secretPath: $('pathSecret').value.trim(), mediaDir: $('pathMedia').value.trim(), lyricDir: $('pathLyric').value.trim(), backupDir: $('pathBackup').value.trim() };
  if (!confirm('修改路径会迁移数据库和密钥，需重启服务生效。确定继续？')) return;
  try { const r = await api('/api/v1/admin/paths', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); msg($('pathsMsg'), `已迁移：${r.moved.join('、') || '无变更'}。请重启服务。`); loadData(); }
  catch (e) { msg($('pathsMsg'), e.message, false); }
};

if (token) enter();
