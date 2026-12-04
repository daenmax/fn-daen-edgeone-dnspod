'use strict';

/**
 * IPv6 获取。
 *
 * 支持两种方式：
 *  1. 在线服务：强制走 IPv6 访问 4 个纯文本回显服务；
 *  2. 网卡：从 /proc/net/if_inet6 读取（Windows 开发机回退到 os.networkInterfaces）。
 *
 * 关键点：
 * - 必须排除 fe80:: 链路本地地址，否则会把内网地址写进 DNS/EdgeOne；
 * - 临时地址、弃用地址、tentative 地址都可能随时变化，优先选择稳定地址；
 * - 在线服务返回的文本可能带换行/空格/HTML，必须清洗后再校验。
 */

const dns = require('dns');
const fs = require('fs');
const https = require('https');
const net = require('net');
const os = require('os');

const {
  IPV6_TIMEOUT_MS,
  ONLINE_SERVICES,
  IPV6_SOURCE,
  USER_AGENT,
} = require('./config');

/** 把 IPv6 展开成 8 组 4 位十六进制，便于判断地址段和压缩 */
function expandIpv6(address) {
  let addr = String(address).trim().toLowerCase();
  addr = addr.replace(/^\[|\]$/g, '').split('%')[0];
  if (!net.isIPv6(addr) || addr.includes('.')) return null;

  const parts = addr.split('::');
  if (parts.length > 2) return null;

  let groups;
  if (parts.length === 2) {
    const left = parts[0] ? parts[0].split(':') : [];
    const right = parts[1] ? parts[1].split(':') : [];
    const fill = 8 - left.length - right.length;
    if (fill < 0) return null;
    groups = [...left, ...Array(fill).fill('0'), ...right];
  } else {
    groups = addr.split(':');
  }

  if (groups.length !== 8) return null;
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => g.padStart(4, '0'));
}

/** 标准 IPv6 压缩写法，保证同一地址在日志/配置中只有一种形式 */
function compressIpv6(groups) {
  const shorts = groups.map((g) => g.replace(/^0+/, '') || '0');

  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < shorts.length; i += 1) {
    if (shorts[i] !== '0') continue;
    let j = i;
    while (j < shorts.length && shorts[j] === '0') j += 1;
    if (j - i > bestLen && j - i >= 2) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }

  if (bestStart === -1) return shorts.join(':');
  const left = shorts.slice(0, bestStart).join(':');
  const right = shorts.slice(bestStart + bestLen).join(':');
  return `${left}::${right}`;
}

/** 返回规范化的 IPv6；非法地址返回空字符串 */
function normalizeIpv6(address) {
  const groups = expandIpv6(address);
  if (!groups) return '';
  return compressIpv6(groups);
}

/** 排除回环、链路本地、组播、未指定和 IPv4-mapped 地址 */
function isUsableIpv6(address) {
  const normalized = normalizeIpv6(address);
  if (!normalized) return false;
  if (normalized === '::' || normalized === '::1') return false;
  if (normalized.startsWith('::ffff:')) return false;

  const groups = expandIpv6(normalized);
  const first = parseInt(groups[0], 16);
  if ((first & 0xffc0) === 0xfe80) return false; // fe80::/10 链路本地
  if ((first & 0xff00) === 0xff00) return false; // ff00::/8 组播
  return true;
}

/**
 * 读取 /proc/net/if_inet6。
 * 每行格式：地址(32位hex) ifindex prefixlen scope flags ifname
 * flags 位含义（Linux）：
 *   0x01 temporary, 0x20 deprecated, 0x40 tentative, 0x80 permanent
 */
function readProcIfInet6() {
  let text;
  try {
    text = fs.readFileSync('/proc/net/if_inet6', 'utf8');
  } catch (err) {
    return null; // Windows/macOS 没有这个文件
  }

  const result = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 6) continue;

    const hex = parts[0];
    if (!/^[0-9a-f]{32}$/.test(hex)) continue;

    const groups = hex.match(/.{4}/g);
    const address = compressIpv6(groups);
    const flags = parseInt(parts[4], 16) || 0;

    result.push({
      address,
      ifName: parts[5],
      permanent: (flags & 0x80) !== 0,
      temporary: (flags & 0x01) !== 0,
      deprecated: (flags & 0x20) !== 0,
      tentative: (flags & 0x40) !== 0,
    });
  }
  return result;
}

/** 回退方案：从 Node 的网卡信息读取（字段较少，无法区分临时地址） */
function readOsInterfaces() {
  const result = [];
  const interfaces = os.networkInterfaces();
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (!Array.isArray(addresses)) continue;
    for (const item of addresses) {
      const family = item.family;
      if (family !== 'IPv6' && family !== 6) continue;
      if (item.internal) continue;

      const address = normalizeIpv6(item.address);
      if (!address) continue;
      result.push({
        address,
        ifName: name,
        permanent: true,
        temporary: false,
        deprecated: false,
        tentative: false,
      });
    }
  }
  return result;
}

/** 汇总网卡列表，供设置页下拉框和“测试获取”使用 */
function listNics() {
  const entries = readProcIfInet6() || readOsInterfaces();
  const map = new Map();

  for (const entry of entries) {
    if (entry.ifName === 'lo') continue;
    if (!map.has(entry.ifName)) map.set(entry.ifName, []);
    map.get(entry.ifName).push(entry);
  }

  return [...map.entries()]
    .map(([name, addresses]) => ({
      name,
      addresses: addresses
        .filter((item) => isUsableIpv6(item.address))
        .map((item) => ({
          address: item.address,
          permanent: item.permanent,
          temporary: item.temporary,
          deprecated: item.deprecated,
          tentative: item.tentative,
        })),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 取某张网卡的候选地址。
 * 排序规则：稳定地址优先，其余保持系统返回顺序（“第一个”才有意义）。
 */
function getNicCandidates(nicName) {
  const target = String(nicName || '').trim().toLowerCase();
  if (!target) return [];

  const nic = listNics().find((item) => item.name.toLowerCase() === target);
  if (!nic) return [];

  const candidates = nic.addresses
    .filter((item) => isUsableIpv6(item.address))
    .map((item, index) => ({ ...item, index }));

  candidates.sort((a, b) => {
    const score = (item) => (item.temporary ? 1 : 0)
      + (item.deprecated ? 1 : 0)
      + (item.tentative ? 1 : 0);
    if (score(a) !== score(b)) return score(a) - score(b);
    if (a.permanent !== b.permanent) return a.permanent ? -1 : 1;
    return a.index - b.index;
  });

  return candidates.map((item) => item.address);
}

/** 从在线服务返回的文本里提取第一个合法 IPv6 */
function extractFirstIpv6(text) {
  const cleaned = String(text).replace(/<[^>]*>/g, ' ');
  const tokens = cleaned.split(/\s+/);
  for (const token of tokens) {
    const candidate = token
      .replace(/^["'`(<\[]+/, '')
      .replace(/["'`)>\].,;]+$/, '');
    if (isUsableIpv6(candidate)) {
      return normalizeIpv6(candidate);
    }
  }
  return '';
}

/**
 * 强制走 IPv6 的 HTTPS GET。
 * 显式提供 lookup，避免系统优先解析到 A 记录导致访问不到 v6 专用域名。
 */
function fetchTextOverIpv6(url) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    const req = https.request(
      url,
      {
        method: 'GET',
        family: 6,
        // 关闭 Happy Eyeballs，避免 Node 同时尝试 A/AAAA 记录
        autoSelectFamily: false,
        lookup(hostname, options, callback) {
          const wantAll = Boolean(options && options.all);
          dns.lookup(hostname, { family: 6, all: wantAll }, (err, address, family) => {
            // all=true 时 address 是数组，回调签名与单地址模式不同
            if (wantAll) callback(err, address);
            else callback(err, address, family);
          });
        },
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/plain',
        },
      },
      (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          finish(reject, new Error(`HTTP ${res.statusCode}`));
          return;
        }

        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > 64 * 1024) {
            req.destroy(new Error('响应内容过大'));
          }
        });
        res.on('end', () => finish(resolve, body));
        res.on('error', (err) => finish(reject, err));
      },
    );

    req.setTimeout(IPV6_TIMEOUT_MS, () => {
      req.destroy(new Error('请求超时'));
    });
    req.on('error', (err) => finish(reject, err));
    req.end();
  });
}

/**
 * 在线获取：选中的服务失败时，自动依次尝试其他服务。
 * 返回实际成功的服务和地址，便于日志排查。
 */
async function getOnlineIpv6(preferredKey, logger) {
  const keys = Object.keys(ONLINE_SERVICES);
  const order = [preferredKey, ...keys.filter((key) => key !== preferredKey)]
    .filter((key) => ONLINE_SERVICES[key]);

  const failures = [];

  for (const key of order) {
    const service = ONLINE_SERVICES[key];
    const started = Date.now();
    try {
      const text = await fetchTextOverIpv6(service.url);
      const ip = extractFirstIpv6(text);
      if (!ip) throw new Error('返回内容中没有合法 IPv6');

      if (key !== preferredKey && logger) {
        logger.warn(`首选服务 ${ONLINE_SERVICES[preferredKey]?.label || preferredKey} 不可用，已自动切换到 ${service.label}`);
      }
      return {
        ip,
        candidates: [ip],
        source: `online:${service.label}`,
        elapsedMs: Date.now() - started,
      };
    } catch (err) {
      failures.push(`${service.label}：${err.message}`);
    }
  }

  throw new Error(`在线服务均获取失败（${failures.join('；')}）`);
}

/**
 * 统一入口：根据设置获取 IPv6。
 * 返回值：{ ip, candidates, source, elapsedMs }
 */
async function resolve(settings, logger) {
  const started = Date.now();

  if (settings.ipv6Source === IPV6_SOURCE.NIC) {
    const nicName = String(settings.nicName || '').trim();
    if (!nicName) throw new Error('尚未选择网卡');
    const candidates = getNicCandidates(nicName);
    if (candidates.length === 0) {
      throw new Error(`网卡「${nicName}」没有可用的全局 IPv6 地址`);
    }
    return {
      ip: candidates[0],
      candidates,
      source: `nic:${nicName}`,
      elapsedMs: Date.now() - started,
    };
  }

  return getOnlineIpv6(settings.onlineService, logger);
}

module.exports = {
  normalizeIpv6,
  isUsableIpv6,
  extractFirstIpv6,
  listNics,
  getNicCandidates,
  getOnlineIpv6,
  resolve,
};
