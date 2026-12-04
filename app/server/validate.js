'use strict';

/**
 * 输入校验。
 *
 * 校验分两层：
 * - 前端做即时提示，提升体验；
 * - 后端这里做“权威校验”，因为接口可以被直接调用，不能只信前端。
 *
 * 所有校验函数都返回 { ok, errors, value }，方便 API 一次性把多个问题返回给用户。
 */

const {
  ONLINE_SERVICES,
  IPV6_SOURCE,
  INTERVAL_UNIT,
  RESULT,
  intervalToMinutes,
  MIN_TOTAL_MINUTES,
  MAX_TOTAL_MINUTES,
} = require('./config');
const { newId } = require('./store');

const ZONE_ID_RE = /^zone-[a-z0-9]+$/;
const GROUP_NAME_RE = /^[A-Za-z0-9_-]{1,200}$/;
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function splitGroupNames(input) {
  const list = Array.isArray(input)
    ? input
    : String(input || '').split(/[,，]/);
  return list
    .map((item) => String(item || '').trim())
    .filter(Boolean);
}

function unique(list) {
  return [...new Set(list)];
}

/** 密钥字段：留空表示保持原值（方便只改同步周期） */
function pickSecret(input, existing, key) {
  const value = input ? input[key] : undefined;
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  return typeof existing[key] === 'string' ? existing[key] : '';
}

function validateSettings(svc, input, existing) {
  const errors = [];
  const source = input && typeof input === 'object' ? input : {};
  const settings = { ...existing };

  // ---- 同步周期 ----
  const rawValue = source.intervalValue !== undefined
    ? source.intervalValue
    : existing.intervalValue;
  const rawUnit = source.intervalUnit !== undefined
    ? source.intervalUnit
    : existing.intervalUnit;

  const intervalValue = Number(rawValue);
  const intervalUnit = String(rawUnit);

  if (!Number.isInteger(intervalValue) || intervalValue < 1) {
    errors.push({ field: 'intervalValue', message: '同步周期必须是大于 0 的整数' });
  }
  if (intervalUnit !== INTERVAL_UNIT.MINUTE && intervalUnit !== INTERVAL_UNIT.HOUR) {
    errors.push({ field: 'intervalUnit', message: '同步周期单位只能是分钟或小时' });
  } else if (intervalUnit === INTERVAL_UNIT.HOUR && intervalValue > 24) {
    errors.push({ field: 'intervalValue', message: '按小时计时最多 24 小时' });
  } else if (Number.isInteger(intervalValue) && intervalValue > 0) {
    const total = intervalToMinutes(intervalValue, intervalUnit);
    if (total < MIN_TOTAL_MINUTES || total > MAX_TOTAL_MINUTES) {
      errors.push({ field: 'intervalValue', message: '同步周期必须在 1 分钟到 24 小时之间' });
    }
  }

  settings.intervalValue = intervalValue;
  settings.intervalUnit = intervalUnit;

  // ---- IPv6 获取方式 ----
  const ipv6Source = source.ipv6Source !== undefined
    ? String(source.ipv6Source)
    : existing.ipv6Source;
  if (ipv6Source !== IPV6_SOURCE.ONLINE && ipv6Source !== IPV6_SOURCE.NIC) {
    errors.push({ field: 'ipv6Source', message: 'IPv6 获取方式只能是“在线获取”或“网卡”' });
  }
  settings.ipv6Source = ipv6Source;

  const onlineService = source.onlineService !== undefined
    ? String(source.onlineService)
    : existing.onlineService;
  if (!ONLINE_SERVICES[onlineService]) {
    errors.push({ field: 'onlineService', message: '请选择有效的在线 IPv6 服务' });
  }
  settings.onlineService = onlineService;

  const nicName = source.nicName !== undefined
    ? String(source.nicName).trim()
    : existing.nicName;
  if (ipv6Source === IPV6_SOURCE.NIC && !nicName) {
    errors.push({ field: 'nicName', message: '选择“网卡”时必须指定网卡' });
  }
  settings.nicName = nicName;

  // ---- 凭据 ----
  if (svc === 'edgeone') {
    settings.secretId = pickSecret(source, existing, 'secretId');
    settings.secretKey = pickSecret(source, existing, 'secretKey');
    if (!settings.secretId) {
      errors.push({ field: 'secretId', message: '请填写 SecretId' });
    }
    if (!settings.secretKey) {
      errors.push({ field: 'secretKey', message: '请填写 SecretKey' });
    }
  } else {
    settings.apiId = pickSecret(source, existing, 'apiId');
    settings.apiToken = pickSecret(source, existing, 'apiToken');
    if (!settings.apiId) {
      errors.push({ field: 'apiId', message: '请填写 API ID' });
    } else if (!/^\d+$/.test(settings.apiId)) {
      errors.push({ field: 'apiId', message: 'API ID 应该是纯数字' });
    }
    if (!settings.apiToken) {
      errors.push({ field: 'apiToken', message: '请填写 API Token' });
    }
  }

  return { ok: errors.length === 0, errors, value: settings };
}

function validateEdgeOneTarget(input, existingTargets, excludeId) {
  const errors = [];
  const source = input && typeof input === 'object' ? input : {};

  const zoneId = String(source.zoneId || '').trim().toLowerCase();
  if (!ZONE_ID_RE.test(zoneId)) {
    errors.push({ field: 'zoneId', message: '站点 ID 格式应为 zone-xxxxxxxx' });
  }

  const groupNames = unique(splitGroupNames(source.groupNames));
  if (groupNames.length === 0) {
    errors.push({ field: 'groupNames', message: '请至少填写一个源站组名称' });
  }
  for (const name of groupNames) {
    if (!GROUP_NAME_RE.test(name)) {
      errors.push({
        field: 'groupNames',
        message: `源站组「${name}」不合法：只允许字母、数字、下划线、短横线，长度 1~200`,
      });
      break;
    }
  }

  // 同一个站点下不允许两行包含同一个源站组，否则会重复更新
  for (const other of existingTargets) {
    if (other.id === excludeId) continue;
    if (other.zoneId !== zoneId) continue;
    const shared = groupNames.filter((name) => other.groupNames.includes(name));
    if (shared.length > 0) {
      errors.push({
        field: 'groupNames',
        message: `源站组「${shared.join('、')}」已在其他行中使用`,
      });
      break;
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    value: { zoneId, groupNames },
  };
}

function validateDnspodTarget(input, existingTargets, excludeId) {
  const errors = [];
  const source = input && typeof input === 'object' ? input : {};

  let domain = String(source.domain || '').trim().toLowerCase().replace(/\.$/, '');
  if (domain.includes('://') || domain.includes('/') || domain.includes(':')
    || domain.includes('@') || /\s/.test(domain)) {
    errors.push({ field: 'domain', message: '请填写纯域名，例如 test.daeny.cn' });
  } else if (!HOSTNAME_RE.test(domain)) {
    errors.push({ field: 'domain', message: '域名格式不正确，例如 test.daeny.cn' });
  }

  for (const other of existingTargets) {
    if (other.id === excludeId) continue;
    if (other.domain === domain) {
      errors.push({ field: 'domain', message: `域名「${domain}」已存在` });
      break;
    }
  }

  return { ok: errors.length === 0, errors, value: { domain } };
}

/**
 * 新增或修改一行。
 * 内容发生变化时重置 lastIpv6/lastStatus，强制下一轮重新同步，
 * 否则会出现“改了源站组却因为旧缓存被跳过”的坑。
 */
function buildTarget(svc, input, existingTarget, existingTargets) {
  const check = svc === 'edgeone'
    ? validateEdgeOneTarget(input, existingTargets, existingTarget && existingTarget.id)
    : validateDnspodTarget(input, existingTargets, existingTarget && existingTarget.id);

  if (!check.ok) return check;

  const base = {
    id: (existingTarget && existingTarget.id) || newId(),
    lastIpv6: (existingTarget && existingTarget.lastIpv6) || '',
    lastStatus: (existingTarget && existingTarget.lastStatus) || RESULT.NEVER,
    lastSyncAt: (existingTarget && existingTarget.lastSyncAt) || null,
    lastError: (existingTarget && existingTarget.lastError) || '',
  };

  const changed = !existingTarget
    || JSON.stringify(
      svc === 'edgeone'
        ? { zoneId: existingTarget.zoneId, groupNames: existingTarget.groupNames }
        : { domain: existingTarget.domain },
    ) !== JSON.stringify(check.value);

  if (changed) {
    base.lastIpv6 = '';
    base.lastStatus = RESULT.NEVER;
    base.lastSyncAt = null;
    base.lastError = '';
  }

  return { ok: true, errors: [], value: { ...base, ...check.value } };
}

/** 启动前的完整校验：设置 + 列表非空 + 每一行合法 */
function validateForStart(svc, config) {
  const errors = [];

  const settingsResult = validateSettings(svc, config.settings, config.settings);
  errors.push(...settingsResult.errors);

  if (!Array.isArray(config.targets) || config.targets.length === 0) {
    errors.push({
      field: 'targets',
      message: svc === 'edgeone' ? '请先添加至少一行源站组' : '请先添加至少一个域名',
    });
    return errors;
  }

  config.targets.forEach((target, index) => {
    const result = svc === 'edgeone'
      ? validateEdgeOneTarget(target, config.targets, target.id)
      : validateDnspodTarget(target, config.targets, target.id);
    for (const error of result.errors) {
      errors.push({ field: error.field, message: `第 ${index + 1} 行：${error.message}` });
    }
  });

  return errors;
}

module.exports = {
  validateSettings,
  validateEdgeOneTarget,
  validateDnspodTarget,
  buildTarget,
  validateForStart,
  splitGroupNames,
};
