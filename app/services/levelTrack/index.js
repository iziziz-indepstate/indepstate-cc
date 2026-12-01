const { EventEmitter } = require('events');
const { selectTrackedLevel } = require('./selection');
const { normalizeTicker } = require('../levelOrder/command');

const DEFAULT_REFRESH_MS = 1000;
const DEFAULT_TIMEOUT_MS = 5000;

function parseNumber(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const n = Number(raw.replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function normalizeKey(value) {
  return String(value || '').trim();
}

function normalizeLevels(levels) {
  if (Array.isArray(levels)) {
    return levels
      .map(parseNumber)
      .filter(n => Number.isFinite(n) && n > 0);
  }
  return String(levels || '')
    .split(/[,\s;]+/)
    .map(parseNumber)
    .filter(n => Number.isFinite(n) && n > 0);
}

function normalizeGroup(group = {}) {
  const key = normalizeKey(group.key);
  return {
    key,
    enabled: group.enabled !== false,
    ticker: normalizeTicker(group.ticker || group.symbol),
    levels: normalizeLevels(group.levels),
    maxOffset: parseNumber(group.maxOffset)
  };
}

function sameTicker(left, right) {
  return normalizeTicker(left).toUpperCase() === normalizeTicker(right).toUpperCase();
}

function normalizeConfig(config = {}) {
  const groups = Array.isArray(config.groups)
    ? config.groups.map(normalizeGroup).filter(group => group.key && group.ticker)
    : [];
  const refreshMsRaw = Number(config.refreshMs);
  const timeoutMsRaw = Number(config.timeoutMs);
  return {
    refreshMs: Number.isFinite(refreshMsRaw) && refreshMsRaw > 0 ? refreshMsRaw : DEFAULT_REFRESH_MS,
    timeoutMs: Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0 ? timeoutMsRaw : DEFAULT_TIMEOUT_MS,
    groups
  };
}

function pickQuotePrice(quote = {}) {
  const price = parseNumber(quote.price);
  if (Number.isFinite(price)) return price;
  const bid = parseNumber(quote.bid);
  const ask = parseNumber(quote.ask);
  if (Number.isFinite(bid) && Number.isFinite(ask)) return (bid + ask) / 2;
  if (Number.isFinite(bid)) return bid;
  if (Number.isFinite(ask)) return ask;
  return null;
}

function computeActiveLevel({ levels, maxOffset, price, tickSize }) {
  const numericPrice = parseNumber(price);
  const numericOffset = parseNumber(maxOffset);
  const normalizedLevels = normalizeLevels(levels);
  if (!Number.isFinite(numericPrice)) {
    return { activeLevel: null, distance: null, reason: 'No quote price' };
  }
  if (!normalizedLevels.length) {
    return { activeLevel: null, distance: null, reason: 'No valid levels' };
  }
  if (!Number.isFinite(numericOffset) || numericOffset < 0) {
    return { activeLevel: null, distance: null, reason: 'Invalid max offset' };
  }
  if (!Number.isFinite(tickSize) || tickSize <= 0) {
    return { activeLevel: null, distance: null, reason: 'No valid tick size' };
  }
  let nearest = null;
  for (const level of normalizedLevels) {
    const distance = Math.abs(numericPrice - level);
    if (!nearest || distance < nearest.distance) nearest = { level, distance };
  }
  const maxPriceDistance = numericOffset * tickSize;
  // Subtracting prices can leave an exact boundary slightly beyond the limit.
  const roundingError = maxPriceDistance > 0
    ? Number.EPSILON * Math.max(Math.abs(numericPrice), Math.abs(nearest.level))
    : 0;
  if (nearest.distance - maxPriceDistance > roundingError) {
    return {
      activeLevel: null,
      distance: nearest.distance,
      nearestLevel: nearest.level,
      reason: 'No active level'
    };
  }
  return {
    activeLevel: nearest.level,
    distance: nearest.distance,
    nearestLevel: nearest.level,
    reason: null
  };
}

function createLevelTrackService({
  config = {},
  instrumentInfo,
  saveConfig,
  emitState,
  clock = () => Date.now()
} = {}) {
  const emitter = new EventEmitter();
  let cfg = normalizeConfig(config);
  const states = new Map();

  function snapshot() {
    return {
      config: {
        refreshMs: cfg.refreshMs,
        timeoutMs: cfg.timeoutMs,
        groups: cfg.groups.map(group => ({ ...group, levels: group.levels.slice() }))
      },
      states: cfg.groups.map(group => getState(group.key))
    };
  }

  function notify() {
    const data = snapshot();
    emitter.emit('state', data);
    if (typeof emitState === 'function') emitState(data);
    return data;
  }

  function configure(nextConfig = {}) {
    const previous = cfg;
    cfg = normalizeConfig(nextConfig);
    for (const key of Array.from(states.keys())) {
      if (!cfg.groups.some(group => group.key === key && JSON.stringify(group) === JSON.stringify(previous.groups.find(old => old.key === key)))) states.delete(key);
    }
    return notify();
  }

  function getGroup(key) {
    const normalized = normalizeKey(key);
    return cfg.groups.find(group => group.key === normalized) || null;
  }

  function getState(key) {
    const normalized = normalizeKey(key);
    const group = getGroup(normalized);
    const existing = states.get(normalized) || {};
    return {
      key: normalized,
      ticker: group?.ticker || existing.ticker || '',
      enabled: group?.enabled !== false,
      price: existing.price ?? null,
      provider: existing.provider || null,
      activeLevel: existing.activeLevel ?? null,
      nearestLevel: existing.nearestLevel ?? null,
      distance: existing.distance ?? null,
      status: existing.status || 'idle',
      reason: existing.reason || null,
      updatedAt: existing.updatedAt || null
    };
  }

  async function refreshGroup(key) {
    const group = getGroup(key);
    if (!group) {
      return { ok: false, error: `Unknown levelTrack group: ${key}` };
    }
    if (group.enabled === false) {
      const state = { key: group.key, ticker: group.ticker, enabled: false, status: 'disabled', reason: 'Group disabled', updatedAt: clock() };
      states.set(group.key, state);
      notify();
      return { ok: false, error: 'LevelTrack group is disabled', state };
    }
    let quoteSnapshot;
    let tickSize;
    let failure;
    try {
      if (!instrumentInfo || typeof instrumentInfo.get !== 'function') throw new Error('Instrument info service is not available');
      quoteSnapshot = await instrumentInfo.get(
        { ticker: group.ticker, symbol: group.ticker },
        { forceQuote: true, timeoutMs: cfg.timeoutMs }
      );
      tickSize = instrumentInfo.resolveTickSize?.({
        provider: quoteSnapshot?.provider,
        symbol: group.ticker
      });
    } catch (err) {
      failure = err?.message || String(err);
    }
    // A configuration change invalidates in-flight quotes as well as cached state.
    if (getGroup(key) !== group) return { ok: false, error: 'LevelTrack configuration changed' };
    if (failure) {
      const state = { key: group.key, ticker: group.ticker, enabled: true, status: 'error', reason: failure, updatedAt: clock() };
      states.set(group.key, state);
      notify();
      return { ok: false, error: failure, state };
    }

    const price = pickQuotePrice(quoteSnapshot?.quote);
    const active = computeActiveLevel({ levels: group.levels, maxOffset: group.maxOffset, price, tickSize });
    const ok = Number.isFinite(active.activeLevel);
    const state = {
      key: group.key,
      ticker: group.ticker,
      enabled: true,
      provider: quoteSnapshot?.provider || null,
      price,
      activeLevel: active.activeLevel,
      nearestLevel: active.nearestLevel ?? null,
      distance: active.distance,
      status: ok ? 'active' : 'inactive',
      reason: active.reason,
      updatedAt: clock()
    };
    states.set(group.key, state);
    notify();
    return ok ? { ok: true, level: active.activeLevel, state } : { ok: false, error: active.reason || 'No active level', state };
  }

  async function refreshAll() {
    const results = [];
    for (const group of cfg.groups) {
      try {
        results.push(await refreshGroup(group.key));
      } catch (err) {
        const state = {
          key: group.key,
          ticker: group.ticker,
          enabled: group.enabled !== false,
          status: 'error',
          reason: err?.message || String(err),
          updatedAt: clock()
        };
        states.set(group.key, state);
        results.push({ ok: false, error: state.reason, state });
        notify();
      }
    }
    return { ok: true, results, ...snapshot() };
  }

  async function save(nextConfig = {}) {
    const normalized = normalizeConfig(nextConfig);
    if (typeof saveConfig === 'function') {
      const result = await saveConfig(normalized);
      if (result?.config) configure(result.config);
      else configure(normalized);
      return result || { saved: true, config: normalized };
    }
    configure(normalized);
    return { saved: false, config: normalized };
  }

  async function resolveLevel({ key, ticker } = {}) {
    const group = getGroup(key);
    if (!group) return { ok: false, error: `Unknown levelTrack group: ${key}` };
    const normalizedTicker = normalizeTicker(ticker);
    if (normalizedTicker && group.ticker && normalizedTicker !== group.ticker) {
      return { ok: false, error: `LevelTrack group ${key} tracks ${group.ticker}, not ${normalizedTicker}` };
    }
    const result = await refreshGroup(group.key);
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true, level: result.level };
  }

  async function resolveNearestTrackedLevel({ ticker, placeholder } = {}) {
    const normalizedTicker = normalizeTicker(ticker);
    const matches = cfg.groups.filter(group => group.enabled !== false && sameTicker(group.ticker, normalizedTicker));
    if (!matches.length) {
      return {
        ok: false,
        error: `No LevelTrack groups for ${normalizedTicker || 'ticker'}`,
        source: { placeholder, provider: 'levelTrack', ticker: normalizedTicker }
      };
    }

    const results = [];
    for (const group of matches) {
      try {
        const result = await refreshGroup(group.key);
        results.push({ group, result, state: result?.state });
      } catch (err) {
        results.push({
          group,
          result: { ok: false, error: err?.message || String(err) },
          state: null
        });
      }
    }

    const selected = selectTrackedLevel(snapshot(), normalizedTicker);
    const active = selected.status === 'active' ? selected : null;

    if (!active) {
      const reasons = results
        .map(item => item.result?.error || item.state?.reason)
        .filter(Boolean);
      const error = reasons.length
        ? `No active LevelTrack level for ${normalizedTicker}: ${Array.from(new Set(reasons)).join('; ')}`
        : `No active LevelTrack level for ${normalizedTicker}`;
      return {
        ok: false,
        error,
        source: {
          placeholder,
          provider: 'levelTrack',
          ticker: normalizedTicker,
          candidates: results.map(item => ({
            key: item.group.key,
            status: item.state?.status || null,
            nearestLevel: item.state?.nearestLevel ?? null,
            distance: item.state?.distance ?? null,
            reason: item.result?.error || item.state?.reason || null
          }))
        }
      };
    }

    return {
      ok: true,
      level: active.level,
      source: {
        placeholder,
        provider: 'levelTrack',
        ticker: normalizedTicker,
        key: active.key,
        price: active.price ?? null,
        distance: active.distance ?? null,
        nearestLevel: active.nearestLevel ?? null,
        activeLevel: active.activeLevel ?? active.level,
        reason: active.reason || null
      }
    };
  }

  function on(eventName, handler) {
    emitter.on(eventName, handler);
    return () => emitter.off(eventName, handler);
  }

  return {
    configure,
    save,
    refreshAll,
    refreshGroup,
    resolveLevel,
    resolveNearestTrackedLevel,
    getGroup,
    getState,
    snapshot,
    on
  };
}

module.exports = {
  createLevelTrackService,
  computeActiveLevel,
  normalizeConfig,
  normalizeGroup,
  normalizeLevels,
  pickQuotePrice,
  DEFAULT_REFRESH_MS,
  DEFAULT_TIMEOUT_MS
};
