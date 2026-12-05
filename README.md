<div align="center">

# 🖥️ MSP Server

**MSP Music 的自建音乐服务端 · 曲库扫描刮削 · 账号与云同步 · 零运行时依赖**

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](https://www.gnu.org/licenses/gpl-3.0)
[![Node](https://img.shields.io/badge/Node-%3E%3D22.5-339933?logo=node.js&logoColor=white)]()
[![Platform](https://img.shields.io/badge/Platform-Linux%20%7C%20fnOS%20%7C%20Windows-success.svg)]()

[功能](#-功能) • [快速开始](#-快速开始) • [配置](#-配置) • [管理台](#-管理台) • [API 一览](#-api-一览) • [安全](#-安全)

</div>

---

> 📌 服务端为 MSP Music 桌面客户端（[laoddjteam/MSP-Music-Beta](https://github.com/laoddjteam/MSP-Music-Beta)）的可选配套组件：客户端**不连接服务器也能完整使用**，连接后获得云曲库、账号体系与收藏/播放记录同步。
> 飞牛 fnOS 用户可直接安装 fpk 应用包（见 `fnos/` 打包工程）。

## ✨ 功能

- **曲库扫描**：递归扫描媒体目录，支持 FLAC / MP3 / CUE 分轨，SQLite 持久化
- **刮削**：封面（专辑图）、歌词（本地 .lrc 目录优先 → 在线）、**歌手照片**（网易云，`dataDir/artists/`）
- **账号**：注册 / 登录（PBKDF2）、邮箱绑定与验证码（SMTP）、登录限速与封禁、设备会话管理
- **同步**：收藏、播放记录、播放事件（时长/完播率）
- **流播放**：限时签名地址（HMAC，最长 24h），支持 Range 断点续传
- **管理台**（`/admin`）：曲库扫描与刮削、用户管理、**运行日志**（实时/下载）、备份恢复、SMTP 配置
- **本地歌词库**：.lrc 目录索引 → 双向模糊匹配 + 文件名兜底 → 自动关联曲目

## 🚀 快速开始

```bash
# 要求：Node.js ≥ 22.5（零运行时 npm 依赖）
cd msp-server
npm start
# 默认 http://127.0.0.1:18753，数据在 ./data，媒体目录 ./music
```

创建管理员：

```bash
npm run setup    # 交互式创建 owner 账号
```

### systemd 示例

```ini
[Unit]
Description=MSP Music Server
After=network.target

[Service]
WorkingDirectory=/opt/msp-server
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning src/index.js
Environment=MSP_HOST=0.0.0.0 MSP_PORT=18753 MSP_DATA_DIR=/var/lib/msp-server MSP_MEDIA_DIR=/mnt/music
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

## ⚙️ 配置

优先级：环境变量 > `server.yaml` > 内置默认。`server.yaml` 为极简 YAML（`key: value`），示例：

```yaml
host: 0.0.0.0
port: 18753
dataDir: ./data
mediaDir: /mnt/music
allowOrigin: ""            # 跨域来源，默认同源
publicUrl: ""              # 公网地址（输出 HSTS）
hsts: disabled
```

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `MSP_HOST` / `MSP_PORT` | 127.0.0.1 / 18753 | 监听地址 |
| `MSP_DATA_DIR` | ./data | 数据库、日志、备份、歌手照片 |
| `MSP_MEDIA_DIR` | ./music | 音乐媒体目录 |
| `MSP_ALLOW_ORIGIN` | 空 | CORS 允许来源 |
| `MSP_PUBLIC_URL` / `MSP_HSTS` | 空 / disabled | 公网部署与 HSTS |
| `MSP_LOCK_THRESHOLD` / `MSP_LOCK_MINUTES` | 10 / 15 | 登录失败锁定策略 |

媒体目录、歌词目录、数据库路径也可在**管理台 → 设置**中在线调整（写入 `dataDir/paths.json`）。

## 🖥️ 管理台

浏览器打开 `http://<主机>:18753/admin`，使用 owner 账号登录：

| 模块 | 功能 |
|---|---|
| 概览 / 系统监控 | 内存磁盘、运行信息、**运行日志**（手动刷新 / 4s 自动刷新 / 下载完整日志） |
| 曲库 | 扫描媒体目录、手动刮削（封面 / 歌词 / 歌手照片）、曲目列表 |
| 歌词 | 本地 .lrc 目录导入、按曲目匹配（双向模糊 + 文件名兜底 + 回填索引） |
| 用户 | 增删、封禁、邮箱绑定 |
| 设置 | SMTP 邮箱验证码、刮削源与开关、媒体 / 歌词目录 |
| 备份 | 数据库与配置备份、恢复、下载 |

## 🔌 API 一览

所有 `/api/v1/*` 均需 `Authorization: Bearer <token>`（登录 / 注册除外）：

| 分组 | 端点 |
|---|---|
| 认证 | `POST /auth/login` · `POST /auth/register` · `POST /auth/refresh` · 邮箱验证码收发 |
| 曲库 | `GET /library/tracks`（分页/搜索）· `GET /library/cover/:key` · `GET /library/lrc/:key` · `GET /library/artist-photo?name=` |
| 流播放 | `POST /stream/:key/url`（签发限时地址）· `GET /stream/:key`（音频，签名校验） |
| 同步 | `GET/POST/DELETE /favorites` · `GET /history` · `POST /events` |
| 管理（owner） | `POST /library/scan` · `POST /library/scrape` · `POST /library/artist-photos` · `GET /admin/system` · `GET /admin/logs`（`/download`）· 用户与备份管理 |

## 🔒 安全

- 密码 PBKDF2 存储；refresh token 30 天；登录失败按阈值锁定
- 音频流不暴露原始路径：客户端凭会话换取 HMAC 签名的限时地址（设备绑定）
- 服务器指纹 TOFU：客户端首次连接记住指纹，变更即拒绝（防中间人）
- 公网部署建议由 Caddy / nginx 终止 TLS，服务端输出 HSTS

## 📁 数据目录

```
data/
├── music-library.db      # 曲库/用户/收藏/记录（SQLite）
├── server.key            # 签名密钥
├── paths.json            # 管理台写入的路径覆盖
├── artists/              # 歌手照片（<md5>.jpg）
├── backups/              # 备份
└── logs / msp-server.log # 运行日志
```

## 🤝 配合客户端

客户端「设置 → 账号 → MSP Music 服务器」填入 `主机:端口` 登录即可：服务器曲库 / 封面 / 歌词 / 收藏与播放记录自动同步。客户端 API 代理层自动携带令牌并在过期时刷新。

## 📄 License

[GPL-3.0](./LICENSE)
