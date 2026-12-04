'use strict';

/**
 * EdgeOne（腾讯云 TEO）客户端。
 *
 * 只实现本应用需要的 3 个接口：
 *   - DescribeZones       测试密钥是否有效
 *   - DescribeOriginGroup 按名称查源站组
 *   - ModifyOriginGroup   覆盖源站组记录
 *
 * 为什么自己实现签名：
 * 官方 SDK 会带进大量依赖，而这些接口的 TC3-HMAC-SHA256 签名只需几十行，
 * 零依赖能让安装包保持很小，也避免 NAS 上缺依赖导致启动失败。
 */

const crypto = require('crypto');
const https = require('https');

const {
  API_TIMEOUT_MS,
  API_RETRY_DELAY_MS,
  RESULT,
} = require('./config');
const ipv6 = require('./ipv6');

const TEO_HOST = 'teo.tencentcloudapi.com';
const TEO_SERVICE = 'teo';
const TEO_VERSION = '2022-09-01';
const CONTENT_TYPE = 'application/json; charset=utf-8';
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function hmacSha256(key, text) {
  return crypto.createHmac('sha256', key).update(text, 'utf8').digest();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 常见错误码的中文提示，减少用户去翻腾讯云文档的次数 */
function hintForCode(code) {
  const hints = {
    'AuthFailure.SecretIdNotFound': 'SecretId 不存在',
    'AuthFailure.SignatureFailure': '签名校验失败，请检查 SecretKey',
    'AuthFailure.SignatureExpire': '签名过期，请检查 NAS 系统时间',
    'AuthFailure.TokenFailure': '临时密钥无效',
    'UnauthorizedOperation': '当前账号/子账号没有该操作权限',
    'ResourceNotFound.ZoneNotExist': '站点不存在',
    'InvalidParameter': '请求参数不合法',
    'RequestLimitExceeded': '请求频率超限，请调大同步周期',
  };
  return hints[code] || '';
}

function buildAuthorization(secretId, secretKey, timestamp, payload) {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);

  // 1. 拼接规范请求串（CanonicalRequest）
  const canonicalHeaders = `content-type:${CONTENT_TYPE}\nhost:${TEO_HOST}\n`;
  const signedHeaders = 'content-type;host';
  const hashedPayload = sha256Hex(payload);
  const canonicalRequest = [
    'POST',
    '/',
    '',
    canonicalHeaders,
    signedHeaders,
    hashedPayload,
  ].join('\n');

  // 2. 拼接待签名字符串（StringToSign）
  const credentialScope = `${date}/${TEO_SERVICE}/tc3_request`;
  const stringToSign = [
    'TC3-HMAC-SHA256',
    String(timestamp),
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  // 3. 逐层派生签名密钥
  const secretDate = hmacSha256(`TC3${secretKey}`, date);
  const secretService = hmacSha256(secretDate, TEO_SERVICE);
  const secretSigning = hmacSha256(secretService, 'tc3_request');
  const signature = crypto
    .createHmac('sha256', secretSigning)
    .update(stringToSign, 'utf8')
    .digest('hex');

  return `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, `
    + `SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

/** 发一次 HTTPS 请求，返回 { statusCode, json } */
function postOnce(action, payload, credentials) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const timestamp = Math.floor(Date.now() / 1000);
    const authorization = buildAuthorization(
      credentials.secretId,
      credentials.secretKey,
      timestamp,
      body,
    );

    const req = https.request(
      {
        hostname: TEO_HOST,
        port: 443,
        path: '/',
        method: 'POST',
        headers: {
          Authorization: authorization,
          'Content-Type': CONTENT_TYPE,
          Host: TEO_HOST,
          'X-TC-Action': action,
          'X-TC-Timestamp': String(timestamp),
          'X-TC-Version': TEO_VERSION,
          'Content-Length': Buffer.byteLength(body),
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
            reject(new Error(`EdgeOne 返回了非 JSON 内容（HTTP ${res.statusCode}）`));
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
    req.write(body);
    req.end();
  });
}

/**
 * 调用 TEO 接口。
 * 网络错误和 5xx 自动重试 1 次；业务错误（AuthFailure 等）不重试，避免无意义请求。
 */
async function call(action, payload, credentials) {
  if (!credentials || !credentials.secretId || !credentials.secretKey) {
    throw new Error('尚未填写 SecretId / SecretKey');
  }

  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const { statusCode, json } = await postOnce(action, payload, credentials);
      const response = json && json.Response;

      if (response && response.Error) {
        const code = response.Error.Code || 'UnknownError';
        const message = response.Error.Message || '未知错误';
        const hint = hintForCode(code);
        const requestId = response.RequestId ? `，RequestId=${response.RequestId}` : '';
        const err = new Error(
          `${action} 失败：${message}（${code}${hint ? `，${hint}` : ''}${requestId}）`,
        );
        err.code = code;
        err.requestId = response.RequestId;
        throw err;
      }

      if (statusCode < 200 || statusCode >= 300) {
        const err = new Error(`${action} 失败：HTTP ${statusCode}`);
        err.retryable = statusCode >= 500;
        throw err;
      }

      if (!response) {
        throw new Error(`${action} 失败：响应缺少 Response 字段`);
      }
      return response;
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

/** 测试连接：能列出站点就说明密钥和 TEO 读权限都正常 */
async function testConnection(credentials) {
  const response = await call(
    'DescribeZones',
    { Limit: 1, Offset: 0 },
    credentials,
  );
  return { total: Number(response.TotalCount || 0) };
}

/**
 * 按名称精确查询源站组。
 * 接口本身支持过滤，但这里仍做一次客户端精确比对，避免模糊匹配误伤。
 */
async function findOriginGroup(zoneId, groupName, credentials) {
  const matches = [];
  let offset = 0;

  for (let page = 0; page < 10; page += 1) {
    const response = await call(
      'DescribeOriginGroup',
      {
        ZoneId: zoneId,
        Offset: offset,
        Limit: 1000,
        Filters: [
          { Name: 'origin-group-name', Values: [groupName], Fuzzy: false },
        ],
      },
      credentials,
    );

    const groups = Array.isArray(response.OriginGroups) ? response.OriginGroups : [];
    for (const group of groups) {
      if (group.Name === groupName) matches.push(group);
    }

    const total = Number(response.TotalCount || 0);
    offset += groups.length;
    if (groups.length === 0 || offset >= total) break;
  }

  if (matches.length === 0) {
    throw new Error(`源站组「${groupName}」不存在`);
  }
  if (matches.length > 1) {
    throw new Error(`源站组「${groupName}」存在 ${matches.length} 个同名组，请先改名`);
  }
  return matches[0];
}

/**
 * 覆盖更新一个源站组：删除原有源站，只保留新 IPv6。
 *
 * 安全保护：如果组里一条 IP_DOMAIN 记录都没有（例如纯 COS/S3 源站组），
 * 直接覆盖会误删对象存储配置，因此跳过并报错。
 */
async function updateOriginGroup(zoneId, groupName, newIp, credentials) {
  const group = await findOriginGroup(zoneId, groupName, credentials);
  const records = Array.isArray(group.Records) ? group.Records : [];
  const ipRecords = records.filter((record) => !record.Type || record.Type === 'IP_DOMAIN');

  if (ipRecords.length === 0) {
    throw new Error('源站组内没有 IP_DOMAIN 源站，已跳过以避免误删其他类型源站');
  }

  await call(
    'ModifyOriginGroup',
    {
      ZoneId: zoneId,
      GroupId: group.GroupId,
      // 按需求采用覆盖机制：数组里只放新 IPv6，原记录会被整体替换
      Records: [{ Record: newIp, Type: 'IP_DOMAIN' }],
    },
    credentials,
  );

  return {
    groupId: group.GroupId,
    oldCount: records.length,
    oldIpCount: ipRecords.length,
  };
}

/**
 * 执行一轮 EdgeOne 同步。
 * 返回结构由调度器消费：
 *   { result, message, ip, ipSource, rows: [{id,status,error,ip}] }
 */
async function runRound(config, logger) {
  const settings = config.settings;
  const targets = Array.isArray(config.targets) ? config.targets : [];

  if (targets.length === 0) {
    return {
      result: RESULT.FAILED,
      message: '请先添加至少一行源站组',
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
    secretId: settings.secretId,
    secretKey: settings.secretKey,
  };

  const rows = [];

  for (const target of targets) {
    const label = `${target.zoneId}/${target.groupNames.join(',')}`;

    // 本行上次已成功写入同一个地址，跳过，避免无意义地调用腾讯云接口
    if (target.lastIpv6 === ip && target.lastStatus === RESULT.SUCCESS) {
      rows.push({
        id: target.id,
        status: RESULT.SUCCESS,
        error: '',
        ip,
        skipped: true,
      });
      logger.info(`[${label}] IPv6 未变化，跳过`);
      continue;
    }

    let ok = 0;
    let failed = 0;
    const errors = [];

    for (const groupName of target.groupNames) {
      try {
        const info = await updateOriginGroup(target.zoneId, groupName, ip, credentials);
        ok += 1;
        logger.info(
          `[${target.zoneId}/${groupName}] 更新成功（GroupId=${info.groupId}，`
          + `原有 ${info.oldCount} 条记录已替换为 1 条）`,
        );
      } catch (err) {
        failed += 1;
        errors.push(`${groupName}: ${err.message}`);
        logger.error(`[${target.zoneId}/${groupName}] ${err.message}`);
      }
    }

    const status = failed === 0
      ? RESULT.SUCCESS
      : (ok === 0 ? RESULT.FAILED : RESULT.PARTIAL);

    rows.push({
      id: target.id,
      status,
      error: errors.join('；'),
      ip,
      skipped: false,
    });
  }

  const failedRows = rows.filter(
    (row) => row.status === RESULT.FAILED || row.status === RESULT.PARTIAL,
  ).length;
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
  findOriginGroup,
  updateOriginGroup,
  runRound,
};
