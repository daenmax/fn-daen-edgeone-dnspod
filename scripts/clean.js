'use strict';

/**
 * 清理构建产物（跨平台，由 clean.bat 调用）。
 *
 * 规则：
 * - 已有的 .fpk 先移动到 .trash/<时间戳>/，再删除 build/，避免误删历史构建包；
 * - 只清理构建产物，不动 manifest、cmd/、config/、app/、素材/、updateLog/。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BUILD_DIR = path.join(ROOT, 'build');

function log(msg) {
  console.log(`[clean] ${msg}`);
}

function stamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-`
    + `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function moveToTrash(file) {
  const relative = path.relative(ROOT, file);
  const dest = path.join(ROOT, '.trash', stamp(), relative);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(file, dest);
  log(`已备份并删除：${relative}`);
}

function collectFpk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith('.fpk'))
    .map((name) => path.join(dir, name));
}

function main() {
  const files = [...collectFpk(BUILD_DIR), ...collectFpk(ROOT)];
  for (const file of files) {
    try {
      moveToTrash(file);
    } catch (err) {
      console.error(`[clean] 无法移动 ${file}：${err.message}`);
    }
  }

  if (fs.existsSync(BUILD_DIR)) {
    fs.rmSync(BUILD_DIR, { recursive: true, force: true });
    log('已删除 build/ 目录');
  }

  // 本项目没有前端构建产物和 node_modules；如果以后加了，在这里按需扩展。
  log('清理完成（源码与配置未改动）');
}

main();
