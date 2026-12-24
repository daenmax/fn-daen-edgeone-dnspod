'use strict';

/**
 * 全局常量与运行期路径。
 *
 * 为什么集中在这里：
 * - 路径、默认值、周期范围、日志阈值都只允许有一个来源，避免各处写魔法数字；
 * - fnOS 的安装路径通过环境变量注入，集中读取后其他模块不再关心环境变量。
 */

const path = require('path');

const APP_NAME = 'fn-daen-edgeone-dnspod';

// 统一网关前缀。cmd/main 启动时也会传入同样的值；本地开发时默认值可直接生效。
const GATEWAY_PREFIX = process.env.GATEWAY_PREFIX || `/app/${APP_NAME}`;

// cmd/main 会从 manifest 读取版本号并通过环境变量传入，避免版本号在多处维护。
const APP_VERSION = process.env.APP_VERSION || '1.0.1';

// 应用进程内的绝对路径
const SERVER_DIR = __dirname;
const PUBLIC_DIR = path.join(SERVER_DIR, 'public');

// TRIM_PKGVAR 由 fnOS 注入；本地开发时回退到 server/data。
const DATA_DIR = process.env.DATA_DIR || path.join(SERVER_DIR, 'data');
const LOG_DIR = path.join(DATA_DIR, 'logs');

// 安装到 fnOS 后监听 Unix Socket；本地开发不传该变量，改用 PORT。
const SOCKET_PATH = process.env.SOCKET_PATH || '';
const PORT = Number(process.env.PORT || 5001);

// 两个功能模块的固定标识
const SERVICES = ['edgeone', 'dnspod'];

// 周期限制：1 分钟 ~ 24 小时
const MIN_TOTAL_MINUTES = 1;
const MAX_TOTAL_MINUTES = 24 * 60;
const DEFAULT_INTERVAL_VALUE = 30;
const DEFAULT_INTERVAL_UNIT = 'minute';

// 日志：单文件 1MB 轮转，保留当前文件 + 1 个备份
const LOG_MAX_BYTES = 1024 * 1024;
const LOG_BACKUP_COUNT = 1;
const LOG_TAIL_LINES = 500;

// 网络超时
const IPV6_TIMEOUT_MS = 10 * 1000;
const API_TIMEOUT_MS = 15 * 1000;
const API_RETRY_DELAY_MS = 2 * 1000;

// 网卡模式 / 在线模式：通过 UDP connect 让内核选择实际出口 IPv6（不发送任何数据包）。
// 目标只用公网 IPv6 字面量，不做 DNS 解析；第一个有路由即可。
const OUTBOUND_PROBE_TARGETS = [
  '2400:3200::1',          // AliDNS
  '2402:4e00::',           // DNSPod
  '2001:4860:4860::8888',  // Google DNS
];
const OUTBOUND_PROBE_TIMEOUT_MS = 1000;

// 探测本机 IPv6 源地址是否真的能出网（按源地址绑定 TCP 连接）。
// 有些前缀能配置在网卡上但上游没有回程路由，TCP 会一直超时。
const SOURCE_PROBE_TARGETS = [
  { host: '2400:3200::1', port: 53 },
  { host: '2400:3200::1', port: 443 },
  { host: '2402:4e00::', port: 53 },
  { host: '2606:4700:4700::1111', port: 443 },
  { host: 'ipv6.icanhazip.com', port: 443 },
  { host: 'ipv6.seeip.org', port: 443 },
  { host: 'ipv6.wtfismyip.com', port: 443 },
  { host: 'v6.ident.me', port: 443 },
  { host: 'api-ipv6.ip.sb', port: 443 },
];
const SOURCE_PROBE_TIMEOUT_MS = 2000;
const MAX_SOURCE_CANDIDATES = 8;

// DNSPod 自动创建记录时使用“默认”线路，TTL 固定 600 秒
const DNSPOD_CREATE_TTL = 600;
const DNSPOD_DEFAULT_LINE = '默认';

// HTTP 请求体上限，防止误传大文件把内存打满
const MAX_BODY_BYTES = 1024 * 1024;

// 在线 IPv6 服务。顺序就是“自动兜底”的顺序；key 会持久化到配置文件，不要随意改名。
const ONLINE_SERVICES = {
  icanhazip: {
    label: 'icanhazip.com',
    url: 'https://ipv6.icanhazip.com',
  },
  seeip: {
    label: 'seeip.org',
    url: 'https://ipv6.seeip.org',
  },
  wtfismyip: {
    label: 'wtfismyip.com',
    url: 'https://ipv6.wtfismyip.com/text',
  },
  identme: {
    label: 'ident.me',
    url: 'https://v6.ident.me',
  },
  ipsb: {
    label: 'ip.sb',
    url: 'https://api-ipv6.ip.sb/ip',
  },
};

// 每轮执行结果
const RESULT = {
  NEVER: 'never',
  SUCCESS: 'success',
  PARTIAL: 'partial',
  FAILED: 'failed',
};

const IPV6_SOURCE = {
  ONLINE: 'online',
  NIC: 'nic',
};

const INTERVAL_UNIT = {
  MINUTE: 'minute',
  HOUR: 'hour',
};

const USER_AGENT = `${APP_NAME}/${APP_VERSION} (https://github.com/daenmax/fn-daen-edgeone-dnspod)`;

/**
 * 把“数值 + 单位”换算成分钟。
 * 这里不抛异常，返回值交给校验模块判断范围。
 */
function intervalToMinutes(value, unit) {
  const n = Number(value);
  if (!Number.isFinite(n)) return NaN;
  return unit === INTERVAL_UNIT.HOUR ? n * 60 : n;
}

/**
 * 定时器使用的毫秒数，做一次范围夹具，防止异常配置把定时器设成 0。
 */
function intervalToMs(value, unit) {
  const minutes = intervalToMinutes(value, unit);
  if (!Number.isFinite(minutes)) return DEFAULT_INTERVAL_VALUE * 60 * 1000;
  return Math.min(Math.max(minutes, MIN_TOTAL_MINUTES), MAX_TOTAL_MINUTES) * 60 * 1000;
}

/** 新建 EdgeOne 配置的默认值 */
function defaultEdgeOneConfig() {
  return {
    schemaVersion: 1,
    settings: {
      secretId: '',
      secretKey: '',
      intervalValue: DEFAULT_INTERVAL_VALUE,
      intervalUnit: DEFAULT_INTERVAL_UNIT,
      ipv6Source: IPV6_SOURCE.ONLINE,
      onlineService: 'icanhazip',
      nicName: '',
    },
    targets: [],
    runtime: defaultRuntime(),
  };
}

/** 新建 DNSPod 配置的默认值 */
function defaultDnspodConfig() {
  return {
    schemaVersion: 1,
    settings: {
      apiId: '',
      apiToken: '',
      intervalValue: DEFAULT_INTERVAL_VALUE,
      intervalUnit: DEFAULT_INTERVAL_UNIT,
      ipv6Source: IPV6_SOURCE.ONLINE,
      onlineService: 'icanhazip',
      nicName: '',
    },
    targets: [],
    runtime: defaultRuntime(),
  };
}

function defaultRuntime() {
  return {
    running: false,
    lastRunAt: null,
    lastResult: RESULT.NEVER,
    lastMessage: '',
    lastIpv6: '',
    lastIpv6Source: '',
    nextRunAt: null,
  };
}

module.exports = {
  APP_NAME,
  APP_VERSION,
  GATEWAY_PREFIX,
  SERVER_DIR,
  PUBLIC_DIR,
  DATA_DIR,
  LOG_DIR,
  SOCKET_PATH,
  PORT,
  SERVICES,
  MIN_TOTAL_MINUTES,
  MAX_TOTAL_MINUTES,
  DEFAULT_INTERVAL_VALUE,
  DEFAULT_INTERVAL_UNIT,
  LOG_MAX_BYTES,
  LOG_BACKUP_COUNT,
  LOG_TAIL_LINES,
  IPV6_TIMEOUT_MS,
  API_TIMEOUT_MS,
  API_RETRY_DELAY_MS,
  OUTBOUND_PROBE_TARGETS,
  OUTBOUND_PROBE_TIMEOUT_MS,
  SOURCE_PROBE_TARGETS,
  SOURCE_PROBE_TIMEOUT_MS,
  MAX_SOURCE_CANDIDATES,
  DNSPOD_CREATE_TTL,
  DNSPOD_DEFAULT_LINE,
  MAX_BODY_BYTES,
  ONLINE_SERVICES,
  RESULT,
  IPV6_SOURCE,
  INTERVAL_UNIT,
  USER_AGENT,
  intervalToMinutes,
  intervalToMs,
  defaultEdgeOneConfig,
  defaultDnspodConfig,
  defaultRuntime,
};
