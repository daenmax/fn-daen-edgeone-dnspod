'use strict';

/**
 * DNSPod 客户端（dnsapi.cn 经典 API）。
 *
 * 用到的接口：
 *   - Domain.List   拉取账号下域名，用来把完整主机名拆成“主域名 + 主机记录”
 *   - Record.List   查询 AAAA 记录
 *   - Record.Modify 修改记录值（保留 TTL 和线路）
 *   - Record.Create 记录不存在时创建
 *
 * 说明：DNSPod 的“域名”参数必须是主域名（如 daeny.cn），
 * 不能直接传 test.daeny.cn，所以需要先做最长后缀匹配。
 */

const https = require('https');
const querystring = require('querystring');

const {
  API_TIMEOUT_MS,
  API_RETRY_DELAY_MS,
  RESULT,
  USER_AGENT,
  DNSPOD_CREATE_TTL,
  DNSPOD_DEFAULT_LINE,
} = require('./config');
const ipv6 = require('./ipv6');

const DNSPOD_HOST = 'dnsapi.cn';
const PAGE_SIZE = 100;
const DOMAIN_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

// 账号下的域名列表变化不频繁，缓存 10 分钟，避免每轮同步都多一次请求
const domainCache = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hintForCode(code) {
  const hints = {
    '-1': '登录失败，请检查 API ID / API Token',
    '-3': '请求频率超限，请调大同步周期',
    '6': '域名不存在',
    '7': '记录不存在',
    '9': '记录值不合法',
    '10': '记录列表为空',
  };
  return hints[String(code)] || '';
}

function postOnce(action, params, credentials) {
  return new Promise((resolve, reject) => {
    const form = querystring.stringify({
      // 经典 API 的鉴权格式固定为 "ID,Token"
      login_token: `${credentials.apiId},${credentials.apiToken}`,
      format: 'json',
      lang: 'cn',
      error_on_empty: 'no',
      ...params,
    });

    const req = https.request(
      {
        hostname: DNSPOD_HOST,
        path: `/${action}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(form),
          // DNSPod 要求请求带 User-Agent，否则可能直接拒绝
          'User-Agent': USER_AGENT,
        },
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
          if (raw.length > MAX_RESPONSE_BYTES) {
            req.destroy(new Error('响应内容过大'));
          }
        });
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch (err) {
            reject(new Error(`DNSPod 返回了非 JSON 内容（HTTP ${res.statusCode}）`));
            return;
          }
          resolve({ statusCode: res.statusCode, json });
        });
      },
    );

    req.setTimeout(API_TIMEOUT_MS, () => {
      req.destroy(new Error('请求超时'));
    });
    req.on('error', reject);
    req.write(form);
    req.end();
  });
}

async function call(action, params, credentials) {
  if (!credentials || !credentials.apiId || !credentials.apiToken) {
    throw new Error('尚未填写 API ID / API Token');
  }

  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const { statusCode, json } = await postOnce(action, params, credentials);
      if (statusCode < 200 || statusCode >= 300) {
        const err = new Error(`${action} 失败：HTTP ${statusCode}`);
        err.retryable = statusCode >= 500;
        throw err;
      }
      if (!json || !json.status || typeof json.status.code === 'undefined') {
        throw new Error(`${action} 失败：响应缺少 status.code`);
      }
      return json;
    } catch (err) {
      lastError = err;
      const canRetry = err.retryable || err.code === 'ECONNRESET'
        || err.code === 'ETIMEDOUT' || err.code === 'ENOTFOUND'
        || err.message === '请求超时';
      if (attempt === 0 && canRetry) {
        await sleep(API_RETRY_DELAY_MS);
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

function assertOk(action, json) {
  const code = String(json.status.code);
  if (code === '1') return;
  const message = json.status.message || '未知错误';
  const hint = hintForCode(code);
  throw new Error(
    `DNSPod ${action} 失败：${message}（错误码 ${code}${hint ? `，${hint}` : ''}）`,
  );
}

/**
 * 拉取账号下全部域名。
 * 用 apiId 作为缓存键；换 Token 不会影响域名列表，但换账号会。
 */
async function listDomains(credentials) {
  const cacheKey = String(credentials.apiId);
  const cached = domainCache.get(cacheKey);
  if (cached && Date.now() - cached.at < DOMAIN_CACHE_TTL_MS) {
    return cached.names;
  }

  const names = [];
  let offset = 0;

  for (let page = 0; page < 20; page += 1) {
    const json = await call(
      'Domain.List',
      { type: 'all', offset, length: PAGE_SIZE },
      credentials,
    );
    assertOk('Domain.List', json);

    const domains = Array.isArray(json.domains) ? json.domains : [];
    for (const item of domains) {
      if (item && item.name) names.push(String(item.name).toLowerCase());
    }

    const total = Number(json.info && json.info.domain_total) || 0;
    offset += domains.length;
    if (domains.length < PAGE_SIZE || (total > 0 && offset >= total)) break;
  }

  // 空列表不缓存：用户可能刚在控制台添加域名，缓存空结果会导致 10 分钟内都提示“不在账号下”
  if (names.length > 0) {
    domainCache.set(cacheKey, { at: Date.now(), names });
  }
  return names;
}

function normalizeHostname(input) {
  return String(input || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
}

/**
 * 把 test.daeny.cn 拆成 { rootDomain: 'daeny.cn', subDomain: 'test' }。
 * 用“最长后缀”匹配，才能正确处理 a.b.example.com 这种多级域名。
 */
async function resolveDomain(hostname, credentials) {
  const host = normalizeHostname(hostname);
  const names = await listDomains(credentials);
  const candidates = names
    .filter((name) => host === name || host.endsWith(`.${name}`))
    .sort((a, b) => b.length - a.length);

  if (candidates.length === 0) {
    throw new Error(`域名「${host}」不在当前 DNSPod 账号下`);
  }

  const rootDomain = candidates[0];
  const subDomain = host === rootDomain
    ? '@'
    : host.slice(0, host.length - rootDomain.length - 1);

  return { rootDomain, subDomain };
}

/** 查询指定主机记录下的全部 AAAA 记录（分页取完） */
async function listRecords(rootDomain, subDomain, credentials) {
  const records = [];
  let offset = 0;

  for (let page = 0; page < 20; page += 1) {
    const json = await call(
      'Record.List',
      {
        domain: rootDomain,
        sub_domain: subDomain,
        record_type: 'AAAA',
        offset,
        length: PAGE_SIZE,
      },
      credentials,
    );

    // 错误码 10 表示“记录列表为空”，这是正常情况，随后会自动创建
    if (String(json.status.code) === '10') return [];
    assertOk('Record.List', json);

    const pageRecords = Array.isArray(json.records) ? json.records : [];
    records.push(...pageRecords);

    const total = Number(json.info && json.info.record_total) || 0;
    offset += pageRecords.length;
    if (pageRecords.length < PAGE_SIZE || (total > 0 && offset >= total)) break;
  }

  return records;
}

function isDisabled(record) {
  const status = String(record.status || '').toLowerCase();
  const enabled = String(record.enabled || '').toLowerCase();
  return status === 'disable' || status === 'disabled' || enabled === '0';
}

/** 修改单条记录，保留原 TTL 和线路 */
async function modifyRecord(record, rootDomain, subDomain, newIp, credentials) {
  const params = {
    domain: rootDomain,
    record_id: record.id,
    sub_domain: subDomain,
    record_type: 'AAAA',
    value: newIp,
    ttl: record.ttl || DNSPOD_CREATE_TTL,
  };

  // 优先用 line_id：线路名可能是中文，用 ID 更稳
  if (record.line_id) {
    params.record_line_id = record.line_id;
  } else {
    params.record_line = record.line || DNSPOD_DEFAULT_LINE;
  }

  const json = await call('Record.Modify', params, credentials);
  assertOk('Record.Modify', json);
}

async function createRecord(rootDomain, subDomain, newIp, credentials) {
  const json = await call(
    'Record.Create',
    {
      domain: rootDomain,
      sub_domain: subDomain,
      record_type: 'AAAA',
      record_line: DNSPOD_DEFAULT_LINE,
      value: newIp,
      ttl: DNSPOD_CREATE_TTL,
    },
    credentials,
  );
  assertOk('Record.Create', json);
  return json.record || {};
}

/** 更新一个主机名下的所有启用 AAAA 记录；没有记录则创建 */
async function updateHostname(hostname, newIp, credentials, logger) {
  const host = normalizeHostname(hostname);
  const { rootDomain, subDomain } = await resolveDomain(host, credentials);
  const records = await listRecords(rootDomain, subDomain, credentials);

  if (records.length === 0) {
    const created = await createRecord(rootDomain, subDomain, newIp, credentials);
    logger.info(
      `[${host}] AAAA 记录不存在，已创建（记录 ID=${created.id || '未知'}，`
      + `默认线路，TTL ${DNSPOD_CREATE_TTL}）`,
    );
    return { rootDomain, subDomain, created: true, updated: 0, skipped: 0 };
  }

  let updated = 0;
  let skipped = 0;
  let disabled = 0;

  for (const record of records) {
    if (isDisabled(record)) {
      disabled += 1;
      skipped += 1;
      logger.warn(`[${host}] 记录 ${record.id} 已暂停，跳过`);
      continue;
    }

    // 已经是目标地址就不用调用接口
    if (ipv6.normalizeIpv6(record.value) === newIp) {
      skipped += 1;
      continue;
    }

    await modifyRecord(record, rootDomain, subDomain, newIp, credentials);
    updated += 1;
    logger.info(
      `[${host}] 记录 ${record.id}（线路 ${record.line || '默认'}）已更新`,
    );
  }

  // 全部记录都被暂停时，用户的目标并没有达成，应明确报错而不是假装成功
  if (updated === 0 && skipped > 0 && disabled === records.length) {
    throw new Error('AAAA 记录均为暂停状态');
  }

  return { rootDomain, subDomain, created: false, updated, skipped };
}

/** 测试连接：能列出域名就说明 API ID / Token 有效 */
async function testConnection(credentials) {
  const json = await call('Domain.List', { length: 1, offset: 0 }, credentials);
  assertOk('Domain.List', json);
  return { total: Number(json.info && json.info.domain_total) || 0 };
}

/** 执行一轮 DNSPod 同步 */
async function runRound(config, logger) {
  const settings = config.settings;
  const targets = Array.isArray(config.targets) ? config.targets : [];

  if (targets.length === 0) {
    return {
      result: RESULT.FAILED,
      message: '请先添加至少一个域名',
      ip: '',
      ipSource: '',
      rows: [],
    };
  }

  let resolved;
  try {
    resolved = await ipv6.resolve(settings, logger);
  } catch (err) {
    logger.error(`获取 IPv6 失败：${err.message}`);
    return {
      result: RESULT.FAILED,
      message: `获取 IPv6 失败：${err.message}`,
      ip: '',
      ipSource: '',
      rows: [],
    };
  }

  const { ip, source } = resolved;
  logger.info(`开始同步，本机 IPv6：${ip}（来源：${source}）`);

  const credentials = {
    apiId: settings.apiId,
    apiToken: settings.apiToken,
  };

  const rows = [];

  for (const target of targets) {
    if (target.lastIpv6 === ip && target.lastStatus === RESULT.SUCCESS) {
      rows.push({
        id: target.id,
        status: RESULT.SUCCESS,
        error: '',
        ip,
        skipped: true,
      });
      logger.info(`[${target.domain}] IPv6 未变化，跳过`);
      continue;
    }

    try {
      const info = await updateHostname(target.domain, ip, credentials, logger);
      rows.push({
        id: target.id,
        status: RESULT.SUCCESS,
        error: '',
        ip,
        skipped: false,
      });
      logger.info(
        `[${target.domain}] 完成（主域名 ${info.rootDomain}，`
        + `更新 ${info.updated} 条，跳过 ${info.skipped} 条${info.created ? '，新建 1 条' : ''}）`,
      );
    } catch (err) {
      rows.push({
        id: target.id,
        status: RESULT.FAILED,
        error: err.message,
        ip,
        skipped: false,
      });
      logger.error(`[${target.domain}] ${err.message}`);
    }
  }

  const failedRows = rows.filter((row) => row.status !== RESULT.SUCCESS).length;
  const successRows = rows.length - failedRows;
  const skippedRows = rows.filter((row) => row.skipped).length;

  let result = RESULT.SUCCESS;
  if (failedRows > 0) {
    result = successRows === 0 ? RESULT.FAILED : RESULT.PARTIAL;
  }

  let message = `成功 ${successRows}，失败 ${failedRows}`;
  if (skippedRows > 0) message += `，跳过 ${skippedRows}`;
  if (skippedRows === rows.length) message = 'IPv6 未变化，跳过写入';

  logger.info(`本轮结束：${result}（${message}）`);

  return { result, message, ip, ipSource: source, rows };
}

module.exports = {
  testConnection,
  resolveDomain,
  listRecords,
  updateHostname,
  runRound,
};
