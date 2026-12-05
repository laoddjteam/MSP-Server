'use strict';

// 存储路径管理：路径写在 dataDir/paths.json（独立于数据库，启动时读取）。
// 修改路径时会迁移数据库与密钥文件；重启后生效。

const fs = require('fs');
const path = require('path');

function readPaths(cfg) {
  try { return JSON.parse(fs.readFileSync(cfg.pathsFile, 'utf8')); }
  catch { return {}; }
}

function effective(cfg) {
  const p = readPaths(cfg);
  return {
    dbPath: cfg.dbPath,
    secretPath: cfg.secretPath,
    mediaDir: cfg.mediaDir,
    lyricDir: cfg.lyricDir || p.lyricDir || '',
    backupDir: cfg.backupDir,
    pathsFile: cfg.pathsFile,
    configFile: cfg.configFile,
  };
}

function absolute(value, base) {
  if (!value) return '';
  return path.isAbsolute(value) ? value : path.resolve(base, value);
}

function update(cfg, body) {
  const cur = effective(cfg);
  const next = { ...readPaths(cfg) };
  const base = process.cwd();
  const moved = [];

  // 迁移数据库
  if (body.dbPath && String(body.dbPath).trim()) {
    const target = absolute(String(body.dbPath).trim(), base);
    if (target !== cfg.dbPath) {
      const dir = path.dirname(target);
      fs.mkdirSync(dir, { recursive: true });
      if (fs.existsSync(cfg.dbPath)) {
        // WAL 模式下先 checkpoint：复制主库 + 日志
        for (const suffix of ['', '-wal', '-shm']) {
          const src = cfg.dbPath + suffix;
          if (fs.existsSync(src)) fs.copyFileSync(src, target + suffix);
        }
      }
      next.dbPath = target;
      moved.push('数据库');
    }
  }

  // 迁移主密钥
  if (body.secretPath && String(body.secretPath).trim()) {
    const target = absolute(String(body.secretPath).trim(), base);
    if (target !== cfg.secretPath) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (fs.existsSync(cfg.secretPath)) {
        fs.copyFileSync(cfg.secretPath, target, fs.constants.COPYFILE_FICLONE);
        try { fs.chmodSync(target, 0o600); } catch {}
      }
      next.secretPath = target;
      moved.push('主密钥');
    }
  }

  if (body.mediaDir && String(body.mediaDir).trim()) {
    next.mediaDir = String(body.mediaDir).trim();
    moved.push('媒体目录');
  }
  if (Object.prototype.hasOwnProperty.call(body, 'lyricDir')) {
    next.lyricDir = String(body.lyricDir || '').trim();
    moved.push('歌词库目录');
  }
  if (body.backupDir && String(body.backupDir).trim()) {
    next.backupDir = String(body.backupDir).trim();
    fs.mkdirSync(absolute(next.backupDir, base), { recursive: true });
    moved.push('备份目录');
  }

  fs.writeFileSync(cfg.pathsFile, JSON.stringify(next, null, 2), { mode: 0o600 });
  return { ok: true, moved, needsRestart: moved.length > 0, effective: effective(cfg) };
}

function validateDir(dir) {
  if (!dir) return { ok: false, message: '目录为空' };
  try {
    const abs = path.resolve(String(dir));
    if (!fs.existsSync(abs)) return { ok: false, message: '目录不存在: ' + abs };
    if (!fs.statSync(abs).isDirectory()) return { ok: false, message: '不是目录: ' + abs };
    return { ok: true, path: abs };
  } catch (e) { return { ok: false, message: e.message }; }
}

module.exports = { readPaths, effective, update, validateDir };
