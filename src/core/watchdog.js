/**
 * S8 progress watchdog.
 *
 * Polls a progress timestamp at a fixed interval and fires `onStall` once when
 * no progress has been observed for `stallMs` milliseconds. The timer is
 * `unref()`-ed when possible so a watchdog never keeps the process alive.
 */
function defaultSetInterval(fn, ms) {
  return setInterval(fn, ms);
}

function defaultClearInterval(timer) {
  clearInterval(timer);
}

export class Watchdog {
  /**
   * @param {object} opts
   * @param {number} [opts.stallMs=120000]
   * @param {number} [opts.intervalMs=5000]
   * @param {() => number} [opts.getLastProgress]
   * @param {(info: { elapsedMs: number }) => void} [opts.onStall]
   * @param {Function} [opts.setIntervalImpl]
   * @param {Function} [opts.clearIntervalImpl]
   * @param {() => number} [opts.nowImpl]
   */
  constructor({
    stallMs = 120000,
    intervalMs = 5000,
    getLastProgress = () => Date.now(),
    onStall = () => {},
    setIntervalImpl = defaultSetInterval,
    clearIntervalImpl = defaultClearInterval,
    nowImpl = Date.now,
  } = {}) {
    const stall = Number(stallMs);
    const interval = Number(intervalMs);
    this.stallMs = Number.isFinite(stall) ? stall : 0;
    this.intervalMs = Number.isFinite(interval) && interval > 0 ? interval : 5000;
    this.getLastProgress = typeof getLastProgress === 'function' ? getLastProgress : () => Date.now();
    this.onStall = typeof onStall === 'function' ? onStall : () => {};
    this.setIntervalImpl = typeof setIntervalImpl === 'function' ? setIntervalImpl : defaultSetInterval;
    this.clearIntervalImpl = typeof clearIntervalImpl === 'function' ? clearIntervalImpl : defaultClearInterval;
    this.nowImpl = typeof nowImpl === 'function' ? nowImpl : Date.now;
    this.timer = null;
    this.running = false;
    this.triggered = false;
  }

  /** Start polling. Idempotent; does nothing when stallMs is not positive. */
  start() {
    if (this.running) return this;
    if (!(this.stallMs > 0)) return this;
    this.running = true;
    this.triggered = false;
    this.timer = this.setIntervalImpl(() => {
      this.check();
    }, this.intervalMs);
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
    return this;
  }

  /**
   * Run one stall check. Returns true when the stall fired on this call.
   * Fires `onStall` at most once and stops the interval afterwards.
   */
  check() {
    if (!this.running || this.triggered) return false;
    const now = Number(this.nowImpl());
    const last = Number(this.getLastProgress());
    const elapsedMs = Math.max(0, (Number.isFinite(now) ? now : 0) - (Number.isFinite(last) ? last : 0));
    if (elapsedMs >= this.stallMs) {
      this.triggered = true;
      this.stop();
      try {
        this.onStall({ elapsedMs });
      } catch {
        /* a failing stall handler must never break the timer loop */
      }
      return true;
    }
    return false;
  }

  /** Stop polling and clear the interval. */
  stop() {
    this.running = false;
    if (this.timer !== null) {
      try {
        this.clearIntervalImpl(this.timer);
      } catch {
        /* ignore */
      }
      this.timer = null;
    }
    return this;
  }
}

export function createWatchdog(opts = {}) {
  return new Watchdog(opts);
}

export default Watchdog;
