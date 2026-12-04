'use strict';

/**
 * 单功能定时调度器。
 *
 * 设计要点：
 * - 用“上一轮开始时间 + 周期”计算下一次，保证周期不会因为执行耗时被拉长；
 * - 同一时刻只允许一轮执行，手动“立即同步”遇到执行中会返回忙碌；
 * - 停止任务只清定时器、不改 running 之外的数据；应用重启后按 running 自动恢复；
 * - 应用被系统停止（SIGTERM）时只清定时器，不能把 running 改成 false，
 *   否则下次启动就不会自动恢复任务了。
 */

const {
  intervalToMs,
  RESULT,
} = require('./config');

const SERVICE_LABEL = {
  edgeone: 'EdgeOne',
  dnspod: 'DNSPod',
};

class Scheduler {
  constructor({ svc, getConfig, save, logger, runRound }) {
    this.svc = svc;
    this.label = SERVICE_LABEL[svc] || svc;
    this.getConfig = getConfig;
    this.save = save;
    this.logger = logger;
    this.runRound = runRound;

    this.timer = null;
    this.inFlight = null;
  }

  isRunning() {
    return Boolean(this.getConfig().runtime.running);
  }

  isBusy() {
    return Boolean(this.inFlight);
  }

  intervalMs() {
    const { settings } = this.getConfig();
    return intervalToMs(settings.intervalValue, settings.intervalUnit);
  }

  intervalText() {
    const { settings } = this.getConfig();
    return `${settings.intervalValue} ${settings.intervalUnit === 'hour' ? '小时' : '分钟'}`;
  }

  /** 启动任务：置位后异步执行第一轮，接口可以立即返回 */
  start({ initialDelayMs = 50, reason = '手动启动' } = {}) {
    const config = this.getConfig();
    if (config.runtime.running && this.timer) return;

    config.runtime.running = true;
    config.runtime.nextRunAt = new Date(Date.now() + Math.max(initialDelayMs, 1000)).toISOString();
    this.save();

    this.logger.info(`${this.label} 任务已启动，周期：${this.intervalText()}（${reason}）`);
    this._schedule(Math.max(initialDelayMs, 0));
  }

  /** 停止任务：只停调度，不打断正在执行的一轮 */
  stop({ reason = '手动关闭' } = {}) {
    const config = this.getConfig();
    if (!config.runtime.running && !this.timer) return;

    config.runtime.running = false;
    config.runtime.nextRunAt = null;
    this.save();

    this._clearTimer();
    this.logger.info(`${this.label} 任务已关闭（${reason}）`);
  }

  /** 应用退出时使用：清定时器，但保留 running 状态供下次启动恢复 */
  shutdown() {
    this._clearTimer();
  }

  /** 设置变更后立即按新周期重排下一次执行 */
  reschedule() {
    const config = this.getConfig();
    if (!config.runtime.running) return;

    this._clearTimer();

    const lastRunAt = config.runtime.lastRunAt ? new Date(config.runtime.lastRunAt).getTime() : 0;
    const target = lastRunAt ? lastRunAt + this.intervalMs() : Date.now();
    const delay = Math.max(1000, target - Date.now());

    config.runtime.nextRunAt = new Date(Date.now() + delay).toISOString();
    this.save();
    this._schedule(delay);
  }

  /** 手动立即执行一轮；任务关闭时也允许（方便首次验证） */
  async runNow() {
    if (this.inFlight) {
      const err = new Error('正在同步中，请稍候');
      err.code = 'BUSY';
      throw err;
    }
    this.logger.info(`${this.label} 手动触发一次同步`);
    return this._execute();
  }

  _clearTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  _schedule(delayMs) {
    this._clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this._tick();
    }, Math.max(0, delayMs));
  }

  async _tick() {
    const config = this.getConfig();
    if (!config.runtime.running) return;

    // 手动同步还没结束时，稍后再试，避免两轮并发写同一批记录
    if (this.isBusy()) {
      this._schedule(5000);
      return;
    }

    const startedAt = Date.now();
    await this._execute();

    // 执行期间用户可能点了“关闭”，此时不再安排下一轮
    if (!this.getConfig().runtime.running) return;

    const nextAt = startedAt + this.intervalMs();
    const delay = Math.max(1000, nextAt - Date.now());
    const latest = this.getConfig();
    latest.runtime.nextRunAt = new Date(Date.now() + delay).toISOString();
    this.save();

    this._schedule(delay);
  }

  async _execute() {
    // 兜底：极短时间内被重复调用时，复用正在进行的那一轮
    if (this.inFlight) return this.inFlight;

    const config = this.getConfig();
    const startedAt = new Date();
    let summary;

    const run = (async () => {
      try {
        summary = await this.runRound(config, this.logger);
      } catch (err) {
        summary = {
          result: RESULT.FAILED,
          message: `执行异常：${err.message}`,
          rows: [],
          ip: '',
          ipSource: '',
        };
        this.logger.error(`执行异常：${err.stack || err.message}`);
      }

      this._applyResult(config, summary, startedAt);
      this.save();
      return summary;
    })();

    this.inFlight = run;
    try {
      return await run;
    } finally {
      this.inFlight = null;
    }
  }

  /** 把一轮结果写回 runtime 和每一行 */
  _applyResult(config, summary, startedAt) {
    const runtime = config.runtime;
    runtime.lastRunAt = startedAt.toISOString();
    runtime.lastResult = summary.result || RESULT.FAILED;
    runtime.lastMessage = summary.message || '';

    if (summary.ip) {
      runtime.lastIpv6 = summary.ip;
      runtime.lastIpv6Source = summary.ipSource || '';
    }

    const rowMap = new Map(summary.rows.map((row) => [row.id, row]));
    const now = new Date().toISOString();

    for (const target of config.targets) {
      const row = rowMap.get(target.id);
      if (!row) continue;

      target.lastStatus = row.status;
      target.lastSyncAt = now;
      target.lastError = row.error || '';

      if (row.status === RESULT.SUCCESS) {
        target.lastIpv6 = summary.ip || target.lastIpv6;
      }
    }
  }

  getStatus() {
    const config = this.getConfig();
    return {
      running: Boolean(config.runtime.running),
      inFlight: this.isBusy(),
      lastRunAt: config.runtime.lastRunAt,
      lastResult: config.runtime.lastResult,
      lastMessage: config.runtime.lastMessage,
      lastIpv6: config.runtime.lastIpv6,
      lastIpv6Source: config.runtime.lastIpv6Source,
      nextRunAt: config.runtime.nextRunAt,
      intervalMs: this.intervalMs(),
    };
  }
}

module.exports = {
  Scheduler,
  SERVICE_LABEL,
};
