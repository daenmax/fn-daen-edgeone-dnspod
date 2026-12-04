'use strict';

/**
 * JSON 配置读写。
 *
 * 存储位置：$TRIM_PKGVAR/{edgeone,dnspod}.json
 * - 配置量很小，JSON 足够，且方便用户直接备份/查看；
 * - 写入采用“临时文件 + rename”，避免断电/崩溃时留下半个 JSON；
 * - 文件权限 0600，因为里面有腾讯云密钥。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  DATA_DIR,
  defaultEdgeOneConfig,
  defaultDnspodConfig,
  defaultRuntime,
} = require('./config');
const { createLogger } = require('./logger');

const appLogger = createLogger('app');

const SERVICE_FILES = {
  edgeone: 'edgeone.json',
  dnspod: 'dnspod.json',
};

function configFile(svc) {
  return path.join(DATA_DIR, SERVICE_FILES[svc]);
}

function newId() {
  return `t_${crypto.randomBytes(4).toString('hex')}`;
}

function normalizeTarget(svc, raw) {
  if (!raw || typeof raw !== 'object') return null;
  const target = {
    id: typeof raw.id === 'string' && raw.id ? raw.id : newId(),
    lastIpv6: typeof raw.lastIpv6 === 'string' ? raw.lastIpv6 : '',
    lastStatus: typeof raw.lastStatus === 'string' ? raw.lastStatus : 'never',
    lastSyncAt: raw.lastSyncAt || null,
    lastError: typeof raw.lastError === 'string' ? raw.lastError : '',
  };

  if (svc === 'edgeone') {
    if (typeof raw.zoneId !== 'string' || typeof raw.groupNames === 'undefined') return null;
    target.zoneId = raw.zoneId;
    target.groupNames = Array.isArray(raw.groupNames)
      ? raw.groupNames.filter((name) => typeof name === 'string' && name)
      : [];
    return target;
  }

  if (typeof raw.domain !== 'string') return null;
  target.domain = raw.domain;
  return target;
}

/**
 * 把磁盘上的内容与默认结构合并。
 * 这样以后新增字段时，老配置文件不会因为缺字段报错。
 */
function withDefaults(svc, raw) {
  const base = svc === 'edgeone' ? defaultEdgeOneConfig() : defaultDnspodConfig();
  const obj = raw && typeof raw === 'object' ? raw : {};

  const targets = (Array.isArray(obj.targets) ? obj.targets : [])
    .map((item) => normalizeTarget(svc, item))
    .filter(Boolean);

  // 防御：手工改文件可能出现重复 id，重复 id 会让前端定位错行
  const seen = new Set();
  for (const target of targets) {
    if (seen.has(target.id)) target.id = newId();
    seen.add(target.id);
  }

  return {
    schemaVersion: 1,
    settings: { ...base.settings, ...(obj.settings && typeof obj.settings === 'object' ? obj.settings : {}) },
    targets,
    runtime: { ...defaultRuntime(), ...(obj.runtime && typeof obj.runtime === 'object' ? obj.runtime : {}) },
  };
}

function load(svc) {
  const file = configFile(svc);
  try {
    const text = fs.readFileSync(file, 'utf8');
    return withDefaults(svc, JSON.parse(text));
  } catch (err) {
    if (err.code === 'ENOENT') {
      // 首次运行：返回默认配置，但不主动写盘（避免“只读启动”也产生文件）
      return withDefaults(svc, {});
    }

    // 文件损坏：保留现场，方便排查，然后使用默认配置继续运行
    const backup = `${file}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(file, backup);
    } catch (renameErr) {
      appLogger.error(`配置文件损坏且备份失败：${file}，${renameErr.message}`);
    }
    appLogger.error(`配置文件解析失败，已备份为 ${backup}：${err.message}`);
    return withDefaults(svc, {});
  }
}

function save(svc, data) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const file = configFile(svc);
  const tmp = `${file}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

module.exports = {
  load,
  save,
  newId,
  configFile,
};
