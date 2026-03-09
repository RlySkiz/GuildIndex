class DebugLogger {
  constructor(options = {}) {
    this.scope = String(options.scope || 'app').trim() || 'app';
    this.enabled = options.enabled !== false;
    this.debugEnabled = Boolean(options.debugEnabled);
  }

  child(scope) {
    const childScope = String(scope || '').trim();
    return new DebugLogger({
      scope: childScope ? `${this.scope}/${childScope}` : this.scope,
      enabled: this.enabled,
      debugEnabled: this.debugEnabled
    });
  }

  info(message, ...args) {
    this.#emit('log', message, ...args);
  }

  warn(message, ...args) {
    this.#emit('warn', message, ...args);
  }

  error(message, ...args) {
    this.#emit('error', message, ...args);
  }

  debug(message, ...args) {
    if (!this.debugEnabled) {
      return;
    }
    this.#emit('log', `[debug] ${message}`, ...args);
  }

  #emit(method, message, ...args) {
    if (!this.enabled) {
      return;
    }
    const targetMethod = typeof console[method] === 'function' ? method : 'log';
    console[targetMethod](`[${this.scope}] ${String(message || '')}`, ...args);
  }
}

module.exports = {
  DebugLogger
};
