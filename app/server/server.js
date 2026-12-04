'use strict';

/**
 * 应用入口。
 *
 * 职责：
 * - 启动 HTTP 服务（fnOS 上是 Unix Socket，本地开发是 TCP 端口）；
 * - 托管前端静态文件；
 * - 处理 /api/* 请求；
 * - 启动两个独立调度器，并在进程退出时优雅关闭。
 */

const fs = require('fs');
const http = require('http');
const path = require('path');

const {
  APP_VERSION,
  GATEWAY_PREFIX,
  PUBLIC_DIR,
  SOCKET_PATH,
  PORT,
  DATA_DIR,
} = require('./config');
const store = require('./store');
const { createLogger } = require('./logger');
const { Scheduler, SERVICE_LABEL } = require('./scheduler');
const { handleApi, ApiError, sendJson } = require('./api');
const edgeone = require('./edgeone');
const dnspod = require('./dnspod');

const appLogger = createLogger('app');

// ---------- 装配服务 ----------
const configs = {
  edgeone: store.load('edgeone'),
  dnspod: store.load('dnspod'),
};
const loggers = {
  edgeone: createLogger('edgeone'),
  dnspod: createLogger('dnspod'),
};

const services = {};
const schedulers = {};

for (const svc of ['edgeone', 'dnspod']) {
  const scheduler = new Scheduler({
    svc,
    getConfig: () => configs[svc],
    save: () => store.save(svc, configs[svc]),
    logger: loggers[svc],
    runRound: svc === 'edgeone' ? edgeone.runRound : dnspod.runRound,
  });
  schedulers[svc] = scheduler;
  services[svc] = {
    config: configs[svc],
    logger: loggers[svc],
    scheduler,
  };
}

const ctx = {
  services,
  version: APP_VERSION,
  save: (svc) => store.save(svc, configs[svc]),
};

// ---------- 静态文件 ----------
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  // 全部资源都在应用自身域名下，禁止外部脚本，降低被注入的风险
  'Content-Security-Policy': [
    "default-src 'self'",
    "img-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self'",
    "connect-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; '),
};

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  let relative = pathname;
  if (relative === '/' || relative === '') relative = '/index.html';
  if (relative.endsWith('/')) relative += 'index.html';

  const root = path.resolve(PUBLIC_DIR);
  let file = path.resolve(root, `.${relative}`);

  // 防目录穿越：解析后必须仍然位于 public 目录内
  if (file !== root && !file.startsWith(root + path.sep)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    stat = null;
  }

  if (stat && stat.isDirectory()) {
    file = path.join(file, 'index.html');
    try {
      stat = fs.statSync(file);
    } catch (err) {
      stat = null;
    }
  }

  // 静态资源不存在且不像文件请求时，回退到 index.html（方便以后加前端路由）
  if (!stat) {
    if (path.extname(relative)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    file = path.join(root, 'index.html');
    try {
      stat = fs.statSync(file);
    } catch (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
  }

  const ext = path.extname(file).toLowerCase();
  const headers = {
    ...SECURITY_HEADERS,
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    // 应用升级后要立刻看到新界面，因此不做强缓存
    'Cache-Control': 'no-cache',
  };

  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(file).pipe(res);
}

// ---------- HTTP 服务 ----------
async function onRequest(req, res) {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(key, value);
  }

  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  // 统一网关会带上前缀转发；本地开发也可能直接用根路径访问
  if (pathname === GATEWAY_PREFIX) {
    res.writeHead(302, { Location: `${GATEWAY_PREFIX}/` });
    res.end();
    return;
  }
  if (pathname.startsWith(`${GATEWAY_PREFIX}/`)) {
    pathname = pathname.slice(GATEWAY_PREFIX.length);
  }

  if (pathname.startsWith('/api/')) {
    try {
      const handled = await handleApi(req, res, pathname, url.searchParams, ctx);
      if (!handled) {
        sendJson(res, 404, {
          ok: false,
          error: { code: 'NOT_FOUND', message: '接口不存在' },
        });
      }
    } catch (err) {
      if (err instanceof ApiError) {
        sendJson(res, err.status, {
          ok: false,
          error: { code: err.code, message: err.message, field: err.field },
        });
        return;
      }

      appLogger.error(`API 异常：${err.stack || err.message}`);
      sendJson(res, 500, {
        ok: false,
        error: { code: 'INTERNAL', message: '服务器内部错误' },
      });
    }
    return;
  }

  serveStatic(req, res, pathname);
}

const server = http.createServer((req, res) => {
  onRequest(req, res).catch((err) => {
    appLogger.error(`请求处理异常：${err.stack || err.message}`);
    if (!res.headersSent) {
      sendJson(res, 500, {
        ok: false,
        error: { code: 'INTERNAL', message: '服务器内部错误' },
      });
    } else {
      res.end();
    }
  });
});

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  appLogger.info(`收到 ${signal}，准备退出`);
  // 只清定时器，保留 runtime.running，下次启动才能自动恢复任务
  for (const svc of Object.keys(schedulers)) {
    schedulers[svc].shutdown();
  }

  server.close(() => {
    appLogger.info('HTTP 服务已关闭');
    process.exit(0);
  });

  // 兜底：某些情况下 close 回调不会执行，3 秒后强制退出
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  appLogger.error(`未处理的 Promise 拒绝：${reason && reason.stack ? reason.stack : reason}`);
});

process.on('uncaughtException', (err) => {
  appLogger.error(`未捕获异常：${err.stack || err.message}`);
  // 未捕获异常后进程状态不可信，交给 fnOS 应用中心显示为已停止，由用户重启
  shutdown('uncaughtException');
});

server.on('error', (err) => {
  appLogger.error(`HTTP 服务错误：${err.stack || err.message}`);
  process.exitCode = 1;
});

function boot() {
  appLogger.info(
    `服务启动 v${APP_VERSION}，Node ${process.version}，数据目录 ${DATA_DIR}`,
  );

  for (const svc of Object.keys(services)) {
    const state = services[svc].config.runtime;
    appLogger.info(
      `${SERVICE_LABEL[svc]} 初始状态：${state.running ? '运行中' : '已关闭'}，`
      + `数据 ${services[svc].config.targets.length} 行`,
    );
  }

  if (SOCKET_PATH) {
    // 上一次异常退出可能留下 socket 文件
    try {
      fs.rmSync(SOCKET_PATH, { force: true });
    } catch (err) {
      appLogger.warn(`清理旧 Socket 失败：${err.message}`);
    }

    server.listen(SOCKET_PATH, () => {
      appLogger.info(`监听 Unix Socket：${SOCKET_PATH}，网关前缀 ${GATEWAY_PREFIX}`);
      resumeTasks();
    });
  } else {
    server.listen(PORT, '0.0.0.0', () => {
      appLogger.info(`本地监听：http://127.0.0.1:${PORT}${GATEWAY_PREFIX}/`);
      resumeTasks();
    });
  }
}

/** 应用/设备重启后，按上次状态自动恢复任务 */
function resumeTasks() {
  setTimeout(() => {
    for (const svc of Object.keys(schedulers)) {
      if (services[svc].config.runtime.running) {
        schedulers[svc].start({
          initialDelayMs: 1000,
          reason: '应用启动后自动恢复',
        });
      }
    }
  }, 3000);
}

boot();
