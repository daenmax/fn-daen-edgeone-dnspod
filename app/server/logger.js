'use strict';

/**
 * 极简文件日志。
 *
 * 为什么不用第三方日志库：
 * - 需求只要求“能看、能清空、别无限增长”，自己实现 40 行足够；
 * - 零依赖能让 fpk 更小、安装时不需要联网拉依赖。
 */

const fs = require('fs');
const path = require('path');
const {
  LOG_DIR,
  LOG_MAX_BYTES,
  LOG_BACKUP_COUNT,
} = require('./config');

/** 确保日志目录存在（首次启动时可能还不存在） */
function ensureLogDir() {
  fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
}

/** 本地时间戳，格式与 fnOS 其他日志保持一致，便于人眼阅读 */
function timestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 一条日志只占一行，避免异常信息里的换行把日志格式打乱 */
function toSingleLine(message) {
  return String(message).replace(/\r?\n/g, ' | ');
}

/**
 * 超过阈值就轮转：
 *   edgeone.log -> edgeone.log.1
 * 只保留 LOG_BACKUP_COUNT 个备份，避免占满用户存储。
 */
function rotateIfNeeded(file) {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  if (size < LOG_MAX_BYTES) return;

  for (let i = LOG_BACKUP_COUNT; i >= 1; i -= 1) {
    const from = i === 1 ? file : `${file}.${i - 1}`;
    const to = `${file}.${i}`;
    try {
      if (i === LOG_BACKUP_COUNT) {
        fs.rmSync(to, { force: true });
      }
      fs.renameSync(from, to);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
}

function writeLine(name, level, message) {
  ensureLogDir();
  const file = path.join(LOG_DIR, `${name}.log`);
  rotateIfNeeded(file);
  const line = `[${timestamp()}] [${level}] ${toSingleLine(message)}\n`;
  fs.appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
}

/** 业务日志对象；name 对应 edgeone / dnspod / app */
function createLogger(name) {
  return {
    info: (msg) => writeLine(name, 'INFO', msg),
    warn: (msg) => writeLine(name, 'WARN', msg),
    error: (msg) => writeLine(name, 'ERROR', msg),
  };
}

/** 读取日志尾部，供前端“日志”弹窗使用 */
function readTail(name, lines) {
  const file = path.join(LOG_DIR, `${name}.log`);
  try {
    const content = fs.readFileSync(file, 'utf8');
    const all = content.split(/\r?\n/).filter((line) => line !== '');
    return all.slice(-Math.max(1, lines)).join('\n');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

/** 清空日志文件，并留下一条审计记录（否则用户会以为没生效） */
function clearLog(name, actor) {
  ensureLogDir();
  const file = path.join(LOG_DIR, `${name}.log`);
  fs.writeFileSync(file, '', { encoding: 'utf8', mode: 0o600 });
  const who = actor ? `用户 ${actor}` : '未知用户';
  writeLine(name, 'INFO', `日志已清空（${who}）`);
}

module.exports = {
  createLogger,
  readTail,
  clearLog,
};
