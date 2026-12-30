/**
 * Token/cost budget helpers shared by Agent, delegated workers and HTTP stats.
 * Limits are expressed in tokens; zero/absent means unlimited.
 */

export function normalizeBudget(config = {}) {
  const raw = config && typeof config.budget === 'object' && config.budget ? config.budget : {};
  const nonNeg = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const warnRaw = Number(raw.warnAtPercent);
  return {
    maxTotalTokensPerRun: nonNeg(raw.maxTotalTokensPerRun),
    maxTotalTokensPerDay: nonNeg(raw.maxTotalTokensPerDay),
    warnAtPercent: Number.isFinite(warnRaw) ? Math.min(100, Math.max(1, warnRaw)) : 80,
  };
}

export function startOfLocalDay(now = Date.now()) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Estimate USD cost from optional pricing config (per million tokens). */
export function computeCostUsd({ usage, provider = null, model = null, pricing = null } = {}) {
  if (!usage || typeof usage !== 'object') return null;
  if (!pricing || typeof pricing !== 'object') return null;
  const input = Math.max(0, Number(usage.inputTokens ?? usage.input_tokens ?? usage.input ?? 0) || 0);
  const output = Math.max(0, Number(usage.outputTokens ?? usage.output_tokens ?? usage.output ?? 0) || 0);
  const candidates = [];
  if (provider && model) candidates.push(`${provider}/${model}`);
  if (model) candidates.push(model);
  if (provider) candidates.push(provider);
  let rate = null;
  for (const key of candidates) {
    if (pricing[key] && typeof pricing[key] === 'object') { rate = pricing[key]; break; }
  }
  if (!rate) return null;
  const inPerM = Number(rate.inputPer1M ?? rate.inputPerMillion ?? rate.inputPerM ?? NaN);
  const outPerM = Number(rate.outputPer1M ?? rate.outputPerMillion ?? rate.outputPerM ?? NaN);
  if (!Number.isFinite(inPerM) || !Number.isFinite(outPerM) || inPerM < 0 || outPerM < 0) return null;
  const cost = (input * inPerM + output * outPerM) / 1_000_000;
  return Math.round(cost * 1e8) / 1e8;
}

/**
 * Evaluate budget state. `dayTokens` is the tokens already recorded today
 * (optionally excluding the current in-flight run if caller passes carried).
 */
export function evaluateBudget({ config = {}, runTokens = 0, dayTokens = 0 } = {}) {
  const budget = normalizeBudget(config);
  const runLimit = budget.maxTotalTokensPerRun;
  const dayLimit = budget.maxTotalTokensPerDay;
  const runPercent = runLimit > 0 ? (runTokens / runLimit) * 100 : 0;
  const dayPercent = dayLimit > 0 ? (dayTokens / dayLimit) * 100 : 0;
  const exceededRun = runLimit > 0 && runTokens > runLimit;
  const exceededDay = dayLimit > 0 && dayTokens > dayLimit;
  const warningRun = runLimit > 0 && !exceededRun && runPercent >= budget.warnAtPercent;
  const warningDay = dayLimit > 0 && !exceededDay && dayPercent >= budget.warnAtPercent;
  const parts = [];
  if (exceededRun) parts.push(`单次运行 token 预算超限（${runTokens}/${runLimit}）`);
  if (exceededDay) parts.push(`每日 token 预算超限（${dayTokens}/${dayLimit}）`);
  return {
    budget,
    exceeded: exceededRun || exceededDay,
    exceededRun,
    exceededDay,
    warning: warningRun || warningDay,
    runPercent,
    dayPercent,
    message: parts.join('；'),
  };
}

/** Summarize persisted usage plus configured limits for /api/usage and /api/stats. */
export function buildUsageReport({ memory, config = {}, now = Date.now(), sessionId = null, agent = null, provider = null, limit = 20 } = {}) {
  const budget = normalizeBudget(config);
  const since = startOfLocalDay(now).toISOString();
  const safe = (fn, fallback) => {
    try { return fn(); } catch { return fallback; }
  };
  const summary = safe(() => (memory && typeof memory.usageSummary === 'function'
    ? memory.usageSummary({ since, sessionId, agent, provider })
    : null), null) || {
    entries: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: null, byAgent: {}, byProvider: {}, byModel: {}, byDay: [],
  };
  const today = safe(() => (memory && typeof memory.usageSummary === 'function'
    ? memory.usageSummary({ since, sessionId, agent, provider })
    : null), null) || { totalTokens: 0 };
  const recent = safe(() => (memory && typeof memory.listUsage === 'function'
    ? memory.listUsage({ since, sessionId, agent, provider, limit })
    : []), []) || [];
  const dayTokens = Number(today.totalTokens) || 0;
  const state = evaluateBudget({ config, runTokens: 0, dayTokens });
  const dayLimit = budget.maxTotalTokensPerDay;
  return {
    since,
    summary,
    recent,
    budget: {
      maxTotalTokensPerRun: budget.maxTotalTokensPerRun,
      maxTotalTokensPerDay: budget.maxTotalTokensPerDay,
      warnAtPercent: budget.warnAtPercent,
      todayTokens: dayTokens,
      remainingToday: dayLimit > 0 ? Math.max(0, dayLimit - dayTokens) : null,
      dayPercent: state.dayPercent,
      exceededToday: state.exceededDay,
      warningToday: state.warning && state.dayPercent > 0,
    },
  };
}
