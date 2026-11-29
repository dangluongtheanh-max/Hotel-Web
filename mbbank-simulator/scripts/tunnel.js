/**
 * Khởi chạy MBBank Simulator + Cloudflare Quick Tunnel (trycloudflare.com)
 * Giúp mở port công khai HTTPS để bất kỳ mạng nào (4G/5G/Wi-Fi khác) đều truy cập được,
 * đồng thời in log debug + đường link + mã QR quét trực tiếp trên terminal.
 *
 * Cách dùng:
 *   npm run tunnel                 -> Mở port 4000 (MBBank Simulator)
 *   npm run tunnel:all             -> Mở cả port 4000 (MBBank) + port 8000 (Web SKY HOTEL)
 *   node scripts/tunnel.js --port 8000       -> Mở bất kỳ port nào qua Cloudflare
 *   node scripts/tunnel.js --port 80 --path /HotelWeb-final/Frontend/
 */
const { execFileSync, spawn, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const QRCode = require('qrcode');

const ROOT_DIR = path.resolve(__dirname, '..');
const TRY_CF_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/gi;

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.PORT || 4000),
    webPort: Number(process.env.WEB_PORT || 8000),
    all: false,
    customPort: false,
    urlPath: '/mbbank',
    verbose: process.env.DEBUG_TUNNEL === '1',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--all') {
      opts.all = true;
    } else if (a === '--verbose' || a === '-v') {
      opts.verbose = true;
    } else if (a === '--port' && argv[i + 1]) {
      opts.port = Number(argv[i + 1]);
      opts.customPort = true;
      i += 1;
    } else if (a.startsWith('--port=')) {
      opts.port = Number(a.slice('--port='.length));
      opts.customPort = true;
    } else if (a === '--web-port' && argv[i + 1]) {
      opts.webPort = Number(argv[i + 1]);
      i += 1;
    } else if (a.startsWith('--web-port=')) {
      opts.webPort = Number(a.slice('--web-port='.length));
    } else if (a === '--path' && argv[i + 1]) {
      opts.urlPath = argv[i + 1];
      i += 1;
    } else if (a.startsWith('--path=')) {
      opts.urlPath = a.slice('--path='.length);
    }
  }

  if (opts.customPort && opts.port !== 4000 && opts.urlPath === '/mbbank') {
    opts.urlPath = opts.port === 8000 ? '/Frontend/' : '/';
  }
  if (!opts.urlPath.startsWith('/')) {
    opts.urlPath = '/' + opts.urlPath;
  }
  return opts;
}

function findCloudflared() {
  const candidates = [
    process.env.CLOUDFLARED_PATH,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'cloudflared', 'cloudflared.exe'),
    process.env.USERPROFILE && path.join(process.env.USERPROFILE, 'AppData', 'Local', 'cloudflared', 'cloudflared.exe'),
    'C:\\Program Files\\cloudflared\\cloudflared.exe',
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    'cloudflared',
  ].filter(Boolean);

  for (const bin of candidates) {
    if (bin !== 'cloudflared' && !fs.existsSync(bin)) continue;
    const probe = spawnSync(bin, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (probe.status === 0) {
      return { bin, version: (probe.stdout || probe.stderr || '').trim() };
    }
  }
  return null;
}

function canConnect(host, port, timeoutMs = 450) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => finish(true));
    socket.on('timeout', () => finish(false));
    socket.on('error', () => finish(false));
  });
}

async function resolveOriginUrl(port) {
  // Kiểm tra IPv4 trước, sau đó IPv6 (trường hợp `php -S localhost:8000` chỉ lắng nghe ::1 trên Windows)
  if (await canConnect('127.0.0.1', port)) return `http://127.0.0.1:${port}`;
  if (await canConnect('::1', port)) return `http://[::1]:${port}`;
  return null;
}

async function waitForPort(port, retries = 30) {
  for (let i = 0; i < retries; i += 1) {
    const origin = await resolveOriginUrl(port);
    if (origin) return origin;
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

function getLanBaseUrls(port) {
  const nets = os.networkInterfaces();
  const res = [];
  for (const name of Object.keys(nets)) {
    if (/vethernet|wsl|virtualbox|vbox|vmware|hyper-v|docker/i.test(name)) continue;
    for (const netInfo of nets[name] || []) {
      if (netInfo.family === 'IPv4' && !netInfo.internal) {
        res.push(`http://${netInfo.address}:${port}`);
      }
    }
  }
  return res;
}

async function printTunnelBanner(label, baseUrl, targets, qrTarget) {
  const qrText = await QRCode.toString(qrTarget, { type: 'terminal', small: true });
  console.log('\n======================================================================');
  console.log(`  ${label} ĐÃ ONLINE QUA CLOUDFLARE (MỌI MẠNG ĐỀU VÀO ĐƯỢC)`);
  console.log('======================================================================');
  for (const [k, v] of targets) {
    console.log(`  - ${k.padEnd(28)}: ${v}`);
  }
  console.log(`  - Base URL (dán vào nút ⚙️)   : ${baseUrl}`);
  console.log('----------------------------------------------------------------------');
  console.log(`  Quét mã QR bằng điện thoại để mở ngay: ${qrTarget}`);
  console.log('----------------------------------------------------------------------\n');
  console.log(qrText);
  console.log('======================================================================\n');
}

function startCloudflaredTunnel({ cfBin, originUrl, label, verbose, onReady }) {
  console.log(`[debug][${label}] Đang mở Cloudflare Tunnel -> ${originUrl} ...`);
  const args = ['tunnel', '--no-autoupdate', '--url', originUrl];
  const proc = spawn(cfBin, args, {
    cwd: ROOT_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let announcedBase = '';
  let printedBanner = false;
  let registered = false;
  let buffer = '';

  const maybeNotifyReady = () => {
    if (!announcedBase || !registered || printedBanner) return;
    printedBanner = true;
    setTimeout(() => onReady(announcedBase), 1500);
  };

  // Phòng trường hợp cloudflared đổi format log và không in dòng Registered tunnel connection
  let fallbackTimer = null;

  const handleChunk = (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.trim()) continue;
      if (verbose) {
        console.log(`[cloudflared][${label}] ${line}`);
      } else if (/\bERR\b|error|failed|unable to/i.test(line)) {
        console.log(`[debug][${label}] ${line}`);
      }

      if (!announcedBase) {
        const match = line.match(TRY_CF_RE);
        if (match && match[0]) {
          announcedBase = match[0].replace(/\/+$/, '');
          fallbackTimer = setTimeout(() => {
            if (!printedBanner) {
              printedBanner = true;
              onReady(announcedBase);
            }
          }, 4000);
          maybeNotifyReady();
        }
      }

      if (!registered && /Registered tunnel connection/i.test(line)) {
        registered = true;
        if (fallbackTimer) clearTimeout(fallbackTimer);
        if (!verbose) {
          const info = line.match(/location=(\S+).*?protocol=(\S+)/i);
          if (info) {
            console.log(`[debug][${label}] Đã nối Cloudflare Edge (location=${info[1]}, protocol=${info[2]})`);
          }
        }
        maybeNotifyReady();
      }
    }
  };

  proc.stdout.on('data', handleChunk);
  proc.stderr.on('data', handleChunk);
  proc.on('exit', (code, signal) => {
    if (!shuttingDown) {
      console.error(`[debug][${label}] cloudflared đã dừng (code=${code}, signal=${signal}).`);
    }
  });

  return proc;
}

async function verifyPublicReachable(url, label, attempts = 12) {
  console.log(`[debug][${label}] Đang xác minh kết nối công khai từ Cloudflare Edge (${url})...`);
  for (let i = 0; i < attempts; i += 1) {
    if (shuttingDown) return false;
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (resp.status >= 200 && resp.status < 500) {
        console.log(`[debug][${label}] KẾT NỐI INTERNET OK (HTTP ${resp.status}) -> Bất kỳ mạng nào cũng đã vào được!`);
        return true;
      }
    } catch (_) {
      // DNS hoặc QUIC tunnel thường mất 2-5 giây để kích hoạt xong
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  console.log(`[debug][${label}] Lưu ý: DNS trên máy này phản hồi chậm; hãy thử mở bằng 4G trên điện thoại.`);
  return false;
}

function killProcessTree(p) {
  if (!p || !p.pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      return;
    } catch (_) {}
  }
  try {
    p.kill('SIGTERM');
  } catch (_) {}
}

let shuttingDown = false;
const childProcs = [];

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n[debug] Đang tắt server và Cloudflare Tunnel...');
  for (const p of childProcs) {
    killProcessTree(p);
  }
  setTimeout(() => process.exit(code), 300);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('SIGHUP', () => shutdown(0));

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  console.log('--- SKY HOTEL · CLOUDFLARE TUNNEL DEBUG LAUNCHER ---');

  const cf = findCloudflared();
  if (!cf) {
    console.error('[LỖI] Chưa tìm thấy cloudflared.exe trên máy!');
    console.error('Hãy cài bằng lệnh: winget install --id Cloudflare.cloudflared -e');
    console.error('Hoặc tải cloudflared-windows-amd64.exe đặt vào %LOCALAPPDATA%\\cloudflared\\cloudflared.exe');
    process.exit(1);
  }
  console.log(`[debug] Đã phát hiện ${cf.version} (${cf.bin})`);

  // 1. Nếu là cổng 4000 (hoặc mặc định không truyền --port khác): tự bật server MBBank nếu chưa chạy
  const isMbbankPort = !opts.customPort || opts.port === 4000;
  if (isMbbankPort) {
    const existing = await resolveOriginUrl(opts.port);
    if (existing) {
      console.log(`[debug][MBBank] Phát hiện cổng ${opts.port} đang chạy sẵn tại ${existing} -> dùng lại.`);
    } else {
      console.log(`[debug][MBBank] Đang khởi động MBBank Simulator trên cổng ${opts.port}...`);
      const serverProc = spawn(process.execPath, ['server.js'], {
        cwd: ROOT_DIR,
        env: {
          ...process.env,
          PORT: String(opts.port),
          QUIET_BANNER: '1',
          DEBUG_HTTP: '1',
        },
        stdio: ['ignore', 'inherit', 'inherit'],
        windowsHide: true,
      });
      childProcs.push(serverProc);
      serverProc.on('exit', (code) => {
        if (!shuttingDown) {
          console.error(`[debug][MBBank] server.js thoát bất ngờ (code=${code}).`);
          shutdown(code || 1);
        }
      });

      const readyOrigin = await waitForPort(opts.port);
      if (!readyOrigin) {
        console.error(`[LỖI] Không thấy cổng ${opts.port} mở sau khi khởi động server.js.`);
        shutdown(1);
        return;
      }
      console.log(`[debug][MBBank] Local OK: http://localhost:${opts.port}/mbbank`);
      const lanBases = getLanBaseUrls(opts.port);
      if (lanBases.length) {
        console.log(`[debug][MBBank] LAN OK  : ${lanBases.map((u) => u + '/mbbank').join(' | ')}`);
      }
    }
  }

  // 2. Mở Cloudflare Tunnel chính
  const mainOrigin = await resolveOriginUrl(opts.port);
  if (!mainOrigin) {
    console.error(`[LỖI] Cổng ${opts.port} chưa có dịch vụ nào lắng nghe! Hãy bật server ở cổng ${opts.port} trước.`);
    shutdown(1);
    return;
  }

  const mainLabel = isMbbankPort ? 'MBBank' : `Port-${opts.port}`;
  const mainCf = startCloudflaredTunnel({
    cfBin: cf.bin,
    originUrl: mainOrigin,
    label: mainLabel,
    verbose: opts.verbose,
    onReady: async (publicBase) => {
      if (isMbbankPort) {
        const appUrl = `${publicBase}/mbbank`;
        const scanUrl = `${publicBase}/mbbank?scan=1`;
        const adminUrl = `${publicBase}/mbbank/admin`;
        await printTunnelBanner(
          'MBBANK SIMULATOR',
          publicBase,
          [
            ['App MBBank giả lập', appUrl],
            ['Mở thẳng Camera quét QR', scanUrl],
            ['Admin chỉnh số dư', adminUrl],
          ],
          appUrl
        );
        await verifyPublicReachable(`${publicBase}/mbbank/index.html`, mainLabel);
      } else {
        const targetUrl = `${publicBase}${opts.urlPath}`;
        await printTunnelBanner(
          `PORT ${opts.port}`,
          publicBase,
          [['Đường dẫn truy cập', targetUrl]],
          targetUrl
        );
        await verifyPublicReachable(targetUrl, mainLabel);
      }
    },
  });
  childProcs.push(mainCf);

  // 3. Nếu chạy --all: mở thêm tunnel cho Web SKY HOTEL (cổng 8000 / WEB_PORT)
  if (opts.all) {
    const webOrigin = await resolveOriginUrl(opts.webPort);
    if (!webOrigin) {
      console.log(`[debug][SKY-HOTEL] Cổng ${opts.webPort} chưa chạy -> bỏ qua tunnel Web (chỉ mở MBBank).`);
      console.log(`[debug][SKY-HOTEL] Muốn mở cả Web, chạy trước ở terminal khác: php -S localhost:${opts.webPort}`);
    } else {
      const webCf = startCloudflaredTunnel({
        cfBin: cf.bin,
        originUrl: webOrigin,
        label: `Web-${opts.webPort}`,
        verbose: opts.verbose,
        onReady: async (publicBase) => {
          const webUrl = `${publicBase}/Frontend/`;
          await printTunnelBanner(
            'WEBSITE SKY HOTEL',
            publicBase,
            [
              ['Trang chủ SKY HOTEL', webUrl],
              ['Trang đặt phòng', `${publicBase}/Frontend/pages/dat-phong.html`],
            ],
            webUrl
          );
          await verifyPublicReachable(webUrl, `Web-${opts.webPort}`);
        },
      });
      childProcs.push(webCf);
    }
  }
}

main().catch((err) => {
  console.error('[LỖI]', err);
  shutdown(1);
});
