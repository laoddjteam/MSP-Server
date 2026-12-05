'use strict';

// 极简 SMTP 客户端：支持 SSL(465) 与 STARTTLS(587)，零第三方依赖。
// 配置由调用方传入：{ host, port, secure, user, password, from }

const net = require('net');
const tls = require('tls');

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
// RFC 2047：主题含非 ASCII（中文）时按 B 编码，避免部分客户端乱码
const encSubject = (s) => /[^\x00-\x7F]/.test(String(s)) ? `=?utf-8?B?${b64(s)}?=` : String(s);

function send(cfg, to, subject, text) {
  return new Promise((resolve, reject) => {
    const host = String(cfg.host || '').trim();
    if (!host) return reject(new Error('SMTP 主机未配置'));
    const secure = !!cfg.secure;
    const port = Number(cfg.port) || (secure ? 465 : 587);

    let socket = null;
    let phase = 'greeting';
    let buffer = '';
    let finished = false;

    const finish = (err) => {
      if (finished) return;
      finished = true;
      try { socket && socket.destroy(); } catch {}
      err ? reject(err) : resolve();
    };

    function onData(chunk) {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const m = /^(\d{3})([ -])/.exec(line);
        if (!m || m[2] === '-') continue; // 多行响应等最后一行
        const code = Number(m[1]);
        try { step(code, line); } catch (e) { finish(e); }
      }
    }

    function write(line) { socket.write(line + '\r\n'); }

    function step(code, line) {
      switch (phase) {
        case 'greeting':
          if (code !== 220) throw new Error('SMTP 未就绪: ' + line);
          write('EHLO localhost'); phase = 'ehlo'; break;

        case 'ehlo':
          if (code >= 400) throw new Error('EHLO 失败: ' + line);
          if (secure || cfg.allowPlain) { write('AUTH LOGIN'); phase = 'auth'; }
          else { write('STARTTLS'); phase = 'starttls'; }
          break;

        case 'starttls':
          if (code !== 220) throw new Error('STARTTLS 不可用: ' + line);
          upgradeTls();
          break;

        case 'ehlo2':
          if (code >= 400) throw new Error('EHLO(TLS) 失败: ' + line);
          write('AUTH LOGIN'); phase = 'auth'; break;

        case 'auth':
          if (code >= 400) throw new Error('认证被拒绝: ' + line);
          write(b64(cfg.user || '')); phase = 'user'; break;

        case 'user':
          if (code !== 334) throw new Error('用户名被拒绝: ' + line);
          write(b64(cfg.password || '')); phase = 'pass'; break;

        case 'pass':
          if (code >= 400) throw new Error('密码错误: ' + line);
          write('MAIL FROM:<' + (cfg.from || cfg.user) + '>'); phase = 'mailfrom'; break;

        case 'mailfrom':
          if (code >= 400) throw new Error('MAIL FROM 失败: ' + line);
          write('RCPT TO:<' + to + '>'); phase = 'rcpt'; break;

        case 'rcpt':
          if (code >= 400) throw new Error('收件人被拒绝: ' + line);
          write('DATA'); phase = 'data'; break;

        case 'data':
          if (code !== 354) throw new Error('DATA 失败: ' + line);
          socket.write([
            'From: MSP Music <' + (cfg.from || cfg.user) + '>',
            'To: ' + to,
            'Subject: ' + encSubject(subject),
            'MIME-Version: 1.0',
            'Content-Type: text/plain; charset=utf-8',
            'Content-Transfer-Encoding: base64',
            '',
            b64(text),
            '.',
          ].join('\r\n') + '\r\n');
          phase = 'sent'; break;

        case 'sent':
          if (code >= 400) throw new Error('发送失败: ' + line);
          write('QUIT'); finish(); break;
      }
    }

    function upgradeTls() {
      // 把现有明文 socket 升级为 TLS；后续数据从 tlsSocket 来
      const raw = socket;
      raw.removeListener('data', onData);
      buffer = '';
      const tlsSocket = new tls.TLSSocket(raw, {
        isServer: false,
        rejectUnauthorized: true,
        servername: host,
      });
      tlsSocket.setEncoding('utf8');
      tlsSocket.setTimeout(15000, () => finish(new Error('TLS 超时')));
      tlsSocket.on('error', (e) => finish(e));
      tlsSocket.on('data', onData);
      socket = tlsSocket;
      write('EHLO localhost');
      phase = 'ehlo2';
    }

    socket = secure
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: true })
      : net.connect({ host, port });
    socket.setTimeout(15000, () => finish(new Error('SMTP 连接超时')));
    socket.on('error', (e) => finish(e));
    socket.on('data', onData);
  });
}

module.exports = { send };
