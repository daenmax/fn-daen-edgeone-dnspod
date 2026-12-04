'use strict';

/**
 * HTTP API 路由。
 *
 * 约定：
 * - 统一返回 { ok: true, data } 或 { ok: false, error: { code, message, field? } }；
 * - 编辑列表前必须关闭任务（接口层再兜一次底，不能只靠前端禁用按钮）；
 * - “测试连接 / 测试获取”属于业务结果，接口返回 200 + success 字段，
 *   避免前端把预期内的失败弹成“服务器错误”。
 */

const {
  MAX_BODY_BYTES,
  ONLINE_SERVICES,
  IPV6_SOURCE,
  LOG_TAIL_LINES,
} = require('./config');
const { readTail, clearLog } = require('./logger');
const ipv6 = require('./ipv6');
const edgeone = require('./edgeone');
const dnspod = require('./dnspod');
const {
  validateSettings,
  buildTarget,
  validateForStart,
} = require('./validate');

class ApiError extends Error {
  constructor(status, code, message, field) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendData(res, data, status = 200) {
  sendJson(res, status, { ok: true, data });
}

function sendText(res, text, status = 200) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

/** 网关会转发 X-Trim-Username；只用于日志审计，不参与权限判断 */
function getUser(req) {
  const raw = req.headers['x-trim-username'];
  if (!raw) return 'local';
  return String(raw).replace(/[\r\n\t]/g, ' ').slice(0, 64) || 'local';
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers['content-type'] || '');
    if (!contentType.includes('application/json')) {
      reject(new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', '请求必须是 application/json'));
      return;
    }

    let size = 0;
    const chunks = [];

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new ApiError(413, 'PAYLOAD_TOO_LARGE', '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new ApiError(400, 'BAD_JSON', 'JSON 格式不正确'));
      }
    });

    req.on('error', reject);
  });
}

function firstFieldError(errors) {
  return errors.length > 0 ? errors[0].field : undefined;
}

function joinErrors(errors) {
  return errors.map((item) => item.message).join('；');
}

/**
 * 处理一个 API 请求。
 * 返回 true 表示已处理；false 表示不是 API 路径（交给静态文件逻辑）。
 */
async function handleApi(req, res, pathname, searchParams, ctx) {
  if (!pathname.startsWith('/api/')) return false;

  // 简单的 CSRF 防护：浏览器跨站请求会带 sec-fetch-site: cross-site。
  // 老浏览器没有这个头时放行（网关本身还有登录态校验）。
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite === 'cross-site') {
    throw new ApiError(403, 'FORBIDDEN', '不允许跨站请求');
  }

  const parts = pathname.split('/').filter(Boolean); // ['api', svc, action, id]

  // ---- 系统信息 ----
  if (parts[1] === 'system' && parts[2] === 'info') {
    if (req.method !== 'GET') throw new ApiError(405, 'METHOD_NOT_ALLOWED', '只支持 GET');
    sendData(res, {
      version: ctx.version,
      node: process.version,
      platform: process.platform,
      nics: ipv6.listNics(),
      onlineServices: Object.entries(ONLINE_SERVICES).map(([id, item]) => ({
        id,
        label: item.label,
        url: item.url,
      })),
    });
    return true;
  }

  const svc = parts[1];
  const service = ctx.services[svc];
  if (!service) {
    throw new ApiError(404, 'NOT_FOUND', `未知功能：${svc}`);
  }

  const action = parts[2] || '';
  const targetId = parts[3] || '';
  const method = req.method;
  const user = getUser(req);

  // ---- 配置读取 ----
  if (action === 'config' && !targetId) {
    if (method !== 'GET') throw new ApiError(405, 'METHOD_NOT_ALLOWED', '只支持 GET');
    sendData(res, {
      settings: service.config.settings,
      targets: service.config.targets,
    });
    return true;
  }

  // ---- 保存设置 ----
  if (action === 'settings' && !targetId) {
    if (method !== 'PUT') throw new ApiError(405, 'METHOD_NOT_ALLOWED', '只支持 PUT');
    const body = await readJson(req);
    const result = validateSettings(svc, body.settings || body, service.config.settings);
    if (!result.ok) {
      throw new ApiError(400, 'VALIDATION', joinErrors(result.errors), firstFieldError(result.errors));
    }

    service.config.settings = result.value;
    ctx.save(svc);
    if (service.scheduler.isRunning()) service.scheduler.reschedule();

    service.logger.info(`用户 ${user} 保存了设置`);
    sendData(res, { settings: result.value });
    return true;
  }

  // ---- 列表增删改 ----
  if (action === 'targets') {
    if (method === 'POST' && !targetId) {
      if (service.scheduler.isRunning()) {
        throw new ApiError(409, 'TASK_RUNNING', '请先关闭任务再编辑列表');
      }
      const body = await readJson(req);
      const result = buildTarget(svc, body, null, service.config.targets);
      if (!result.ok) {
        throw new ApiError(400, 'VALIDATION', joinErrors(result.errors), firstFieldError(result.errors));
      }

      service.config.targets.push(result.value);
      ctx.save(svc);
      service.logger.info(`用户 ${user} 添加了一行数据`);
      sendData(res, { target: result.value }, 201);
      return true;
    }

    if ((method === 'PUT' || method === 'DELETE') && targetId) {
      if (service.scheduler.isRunning()) {
        throw new ApiError(409, 'TASK_RUNNING', '请先关闭任务再编辑列表');
      }

      const index = service.config.targets.findIndex((item) => item.id === targetId);
      if (index === -1) throw new ApiError(404, 'NOT_FOUND', '数据不存在');

      if (method === 'DELETE') {
        service.config.targets.splice(index, 1);
        ctx.save(svc);
        service.logger.info(`用户 ${user} 删除了一行数据`);
        sendData(res, {});
        return true;
      }

      const body = await readJson(req);
      const result = buildTarget(svc, body, service.config.targets[index], service.config.targets);
      if (!result.ok) {
        throw new ApiError(400, 'VALIDATION', joinErrors(result.errors), firstFieldError(result.errors));
      }

      service.config.targets[index] = result.value;
      ctx.save(svc);
      service.logger.info(`用户 ${user} 修改了一行数据`);
      sendData(res, { target: result.value });
      return true;
    }

    throw new ApiError(405, 'METHOD_NOT_ALLOWED', '不支持的方法');
  }

  // ---- 启停 / 立即同步 ----
  if (action === 'start' && !targetId) {
    if (method !== 'POST') throw new ApiError(405, 'METHOD_NOT_ALLOWED', '只支持 POST');
    const errors = validateForStart(svc, service.config);
    if (errors.length > 0) {
      throw new ApiError(400, 'VALIDATION', joinErrors(errors), firstFieldError(errors));
    }

    service.scheduler.start({ reason: `用户 ${user}` });
    sendData(res, service.scheduler.getStatus());
    return true;
  }

  if (action === 'stop' && !targetId) {
    if (method !== 'POST') throw new ApiError(405, 'METHOD_NOT_ALLOWED', '只支持 POST');
    service.scheduler.stop({ reason: `用户 ${user}` });
    sendData(res, service.scheduler.getStatus());
    return true;
  }

  if (action === 'sync-now' && !targetId) {
    if (method !== 'POST') throw new ApiError(405, 'METHOD_NOT_ALLOWED', '只支持 POST');
    try {
      const summary = await service.scheduler.runNow();
      sendData(res, { summary, status: service.scheduler.getStatus() });
    } catch (err) {
      if (err.code === 'BUSY') {
        throw new ApiError(409, 'BUSY', '正在同步中，请稍候');
      }
      throw err;
    }
    return true;
  }

  if (action === 'status' && !targetId) {
    if (method !== 'GET') throw new ApiError(405, 'METHOD_NOT_ALLOWED', '只支持 GET');
    sendData(res, service.scheduler.getStatus());
    return true;
  }

  // ---- 测试 ----
  if (action === 'test-ipv6' && !targetId) {
    if (method !== 'POST') throw new ApiError(405, 'METHOD_NOT_ALLOWED', '只支持 POST');
    const body = await readJson(req);
    const merged = {
      ...service.config.settings,
      ipv6Source: body.ipv6Source || service.config.settings.ipv6Source,
      onlineService: body.onlineService || service.config.settings.onlineService,
      nicName: body.nicName !== undefined ? body.nicName : service.config.settings.nicName,
    };

    if (merged.ipv6Source === IPV6_SOURCE.NIC && !String(merged.nicName || '').trim()) {
      sendData(res, { success: false, message: '请先选择网卡' });
      return true;
    }

    try {
      const result = await ipv6.resolve(merged, service.logger);
      sendData(res, { success: true, ...result });
    } catch (err) {
      sendData(res, { success: false, message: err.message });
    }
    return true;
  }

  if (action === 'test-connection' && !targetId) {
    if (method !== 'POST') throw new ApiError(405, 'METHOD_NOT_ALLOWED', '只支持 POST');
    const body = await readJson(req);

    try {
      if (svc === 'edgeone') {
        const creds = {
          secretId: body.secretId || service.config.settings.secretId,
          secretKey: body.secretKey || service.config.settings.secretKey,
        };
        if (!creds.secretId || !creds.secretKey) throw new Error('请先填写 SecretId / SecretKey');
        const result = await edgeone.testConnection(creds);
        sendData(res, {
          success: true,
          message: `连接成功，账号下共 ${result.total} 个站点`,
        });
      } else {
        const creds = {
          apiId: body.apiId || service.config.settings.apiId,
          apiToken: body.apiToken || service.config.settings.apiToken,
        };
        if (!creds.apiId || !creds.apiToken) throw new Error('请先填写 API ID / API Token');
        const result = await dnspod.testConnection(creds);
        sendData(res, {
          success: true,
          message: `连接成功，账号下共 ${result.total} 个域名`,
        });
      }
    } catch (err) {
      sendData(res, { success: false, message: err.message });
    }
    return true;
  }

  // ---- 日志 ----
  if (action === 'logs' && targetId === 'clear') {
    if (method !== 'POST') throw new ApiError(405, 'METHOD_NOT_ALLOWED', '只支持 POST');
    clearLog(svc, user);
    sendData(res, {});
    return true;
  }

  if (action === 'logs' && !targetId) {
    if (method !== 'GET') throw new ApiError(405, 'METHOD_NOT_ALLOWED', '只支持 GET');
    const requested = Number(searchParams.get('lines') || LOG_TAIL_LINES);
    const lines = Number.isFinite(requested)
      ? Math.min(Math.max(Math.trunc(requested), 1), 2000)
      : LOG_TAIL_LINES;
    sendText(res, readTail(svc, lines));
    return true;
  }

  throw new ApiError(404, 'NOT_FOUND', '接口不存在');
}

module.exports = {
  ApiError,
  handleApi,
  sendJson,
};
