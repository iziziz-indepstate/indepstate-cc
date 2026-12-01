const assert = require('assert');
const {
  computeActiveLevel,
  createLevelTrackService,
  normalizeConfig,
  pickQuotePrice
} = require('../app/services/levelTrack');

(function testActiveLevelSelection() {
  const group = { levels: [95, 100, 110], maxOffset: 2, tickSize: 0.25 };
  for (const price of [99.50, 100.50]) {
    const res = computeActiveLevel({ ...group, price });
    assert.strictEqual(res.activeLevel, 100);
    assert.strictEqual(res.distance, 0.5);
  }

  let res = computeActiveLevel({ ...group, price: 100.51 });
  assert.strictEqual(res.activeLevel, null);
  assert.strictEqual(res.nearestLevel, 100);
  assert.strictEqual(res.reason, 'No active level');

  res = computeActiveLevel({ ...group, levels: ['bad', 0], price: 101 });
  assert.strictEqual(res.activeLevel, null);
  assert.strictEqual(res.reason, 'No valid levels');
})();

(function testOffsetPrecision() {
  const group = { levels: [100], tickSize: 0.01 };
  assert.strictEqual(computeActiveLevel({ ...group, maxOffset: 1, price: 100.01 }).activeLevel, 100);
  assert.strictEqual(computeActiveLevel({ ...group, maxOffset: 0.5, price: 100.005 }).activeLevel, 100);
  assert.strictEqual(computeActiveLevel({ ...group, maxOffset: 0.5, price: 100.006 }).activeLevel, null);
  assert.strictEqual(computeActiveLevel({ ...group, maxOffset: 0, price: 100 }).activeLevel, 100);
  assert.strictEqual(computeActiveLevel({ ...group, maxOffset: 0, price: 100.00000000000001 }).activeLevel, null);
})();

(function testQuotePricePreference() {
  assert.strictEqual(pickQuotePrice({ price: 10, bid: 9, ask: 11 }), 10);
  assert.strictEqual(pickQuotePrice({ bid: 9, ask: 11 }), 10);
  assert.strictEqual(pickQuotePrice({ bid: 9 }), 9);
  assert.strictEqual(pickQuotePrice({ ask: 11 }), 11);
  assert.strictEqual(pickQuotePrice({}), null);
})();

(function testNormalizeConfig() {
  const cfg = normalizeConfig({
    refreshMs: 2000,
    timeoutMs: 3000,
    groups: [
      { key: 'spx-main', enabled: true, ticker: 'spx.cfd', levels: '7500, 7510 bad', maxOffset: '5' },
      { key: '', ticker: 'BAD', levels: [1], maxOffset: 1 }
    ]
  });
  assert.strictEqual(cfg.refreshMs, 2000);
  assert.strictEqual(cfg.timeoutMs, 3000);
  assert.strictEqual(cfg.groups.length, 1);
  assert.strictEqual(cfg.groups[0].ticker, 'spx.cfd');
  assert.deepStrictEqual(cfg.groups[0].levels, [7500, 7510]);
})();

async function testServiceResolverUsesFreshQuote() {
  const calls = [];
  const service = createLevelTrackService({
    config: {
      groups: [
        { key: 'spx-main', enabled: true, ticker: 'SPX', levels: [7500, 7510], maxOffset: 3 }
      ]
    },
    instrumentInfo: {
      async get(context, options) {
        calls.push({ context, options });
        return { provider: 'simulated', symbol: 'SPX', quote: { bid: 7508, ask: 7510 } };
      },
      resolveTickSize(context) {
        assert.deepStrictEqual(context, { provider: 'simulated', symbol: 'SPX' });
        return 0.5;
      }
    },
    clock: () => 123
  });

  const res = await service.resolveLevel({ key: 'spx-main', ticker: 'SPX' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.level, 7510);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].options.forceQuote, true);
  const state = service.getState('spx-main');
  assert.strictEqual(state.status, 'active');
  assert.strictEqual(state.price, 7509);
  assert.strictEqual(state.activeLevel, 7510);

  const mismatch = await service.resolveLevel({ key: 'spx-main', ticker: 'NDX' });
  assert.strictEqual(mismatch.ok, false);
  assert.strictEqual(mismatch.error, 'LevelTrack group spx-main tracks SPX, not NDX');
}

async function testServiceSave() {
  let saved;
  const service = createLevelTrackService({
    config: { groups: [] },
    saveConfig: async config => {
      saved = config;
      return { saved: true, config };
    }
  });
  const res = await service.save({
    groups: [{ key: 'mnq', enabled: true, ticker: 'mnq', levels: [100], maxOffset: 1 }]
  });
  assert.strictEqual(res.saved, true);
  assert.strictEqual(saved.groups[0].ticker, 'mnq');
  assert.strictEqual(service.getGroup('mnq').ticker, 'mnq');
}

async function testNearestTrackedLevelProvider() {
  let price = 103;
  const service = createLevelTrackService({
    config: {
      groups: [
        { key: 'far', enabled: true, ticker: 'SPX', levels: [102], maxOffset: 2 },
        { key: 'near', enabled: true, ticker: 'spx', levels: [104], maxOffset: 2 },
        { key: 'disabled', enabled: false, ticker: 'SPX', levels: [105], maxOffset: 10 },
        { key: 'other', enabled: true, ticker: 'NDX', levels: [106], maxOffset: 10 }
      ]
    },
    instrumentInfo: {
      async get(context) {
        assert.strictEqual(String(context.ticker).toUpperCase(), 'SPX');
        return { provider: 'simulated', quote: { price } };
      },
      resolveTickSize: () => 0.25
    }
  });

  const inactive = await service.resolveNearestTrackedLevel({ ticker: 'SPX', placeholder: 'nearestTrackedLevel' });
  assert.strictEqual(inactive.ok, false);
  assert.strictEqual(service.getState('near').status, 'inactive');
  price = 103.5;
  const res = await service.resolveNearestTrackedLevel({ ticker: 'SPX', placeholder: 'nearestTrackedLevel' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.level, 104);
  assert.strictEqual(res.source.key, 'near');
  assert.strictEqual(res.source.distance, 0.5);
}

async function testNearestTrackedLevelNoActive() {
  const service = createLevelTrackService({
    config: {
      groups: [
        { key: 'spx-main', enabled: true, ticker: 'SPX', levels: [100], maxOffset: 1 }
      ]
    },
    instrumentInfo: {
      async get() {
        return { provider: 'simulated', quote: { bid: 109, ask: 111 } };
      },
      resolveTickSize: () => 1
    }
  });

  const res = await service.resolveNearestTrackedLevel({ ticker: 'SPX', placeholder: 'nearestTrackedLevel' });
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /No active LevelTrack level for SPX/);
  assert.strictEqual(res.source.candidates[0].key, 'spx-main');
  assert.strictEqual(res.source.candidates[0].nearestLevel, 100);
}

async function testNearestTrackedLevelNoGroups() {
  const service = createLevelTrackService({
    config: { groups: [{ key: 'ndx', enabled: true, ticker: 'NDX', levels: [100], maxOffset: 1 }] }
  });

  const res = await service.resolveNearestTrackedLevel({ ticker: 'SPX', placeholder: 'nearestTrackedLevel' });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'No LevelTrack groups for SPX');
}

function testSnapshotSelection() {
  const { selectTrackedLevel: select } = require('../app/services/levelTrack/selection');
  const groups = [
    { key: 'a', ticker: 'SPX' }, { key: 'b', ticker: 'spx' },
    { key: 'off', ticker: 'SPX', enabled: false }, { key: 'other', ticker: 'NDX' }
  ];
  const states = [
    { key: 'a', status: 'active', activeLevel: 100, distance: 2 },
    { key: 'b', status: 'active', activeLevel: 104, distance: 1 },
    { key: 'off', status: 'active', activeLevel: 103, distance: 0 }
  ];
  const snapshot = { config: { groups }, states };
  assert.strictEqual(select(null, 'SPX').status, 'waiting');
  assert.strictEqual(select(snapshot, 'ES').status, 'empty');
  assert.strictEqual(select(snapshot, 'SpX').key, 'b');
  states[0].distance = 1;
  assert.strictEqual(select(snapshot, 'SPX').key, 'a');
  states[0] = { key: 'a', status: 'inactive', nearestLevel: 100, distance: 0.1 };
  assert.strictEqual(select(snapshot, 'SPX').key, 'b'); // Active wins even if farther.
  states[1] = { key: 'b', status: 'inactive', nearestLevel: 104, distance: 4 };
  assert.strictEqual(select(snapshot, 'SPX').level, 100);
  states[0] = { key: 'a', status: 'error', reason: 'offline' };
  states[1] = { key: 'b', status: 'inactive', nearestLevel: null, reason: 'No quote price' };
  assert.strictEqual(select(snapshot, 'SPX').status, 'unavailable');
  assert.strictEqual(select(snapshot, 'SPX').reason, 'offline');
  snapshot.states = [];
  assert.strictEqual(select(snapshot, 'SPX').status, 'waiting');
}

async function testInvalidationAndFailures() {
  let fail = false;
  let missing = false;
  let tickSize = 1;
  const config = { groups: [{ key: 'a', ticker: 'SPX', levels: [100], maxOffset: 5 }] };
  const service = createLevelTrackService({ config, instrumentInfo: { async get() {
    if (fail) throw new Error('offline');
    return { quote: missing ? {} : { price: 101 } };
  }, resolveTickSize: () => tickSize } });
  await service.refreshGroup('a');
  assert.strictEqual(service.getState('a').activeLevel, 100);
  fail = true;
  const result = await service.resolveNearestTrackedLevel({ ticker: 'SPX' });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(service.getState('a').status, 'error');
  assert.strictEqual(service.getState('a').activeLevel, null);
  fail = false;
  missing = true;
  await service.refreshGroup('a');
  assert.strictEqual(service.getState('a').activeLevel, null);
  assert.strictEqual(service.getState('a').reason, 'No quote price');
  missing = false;
  tickSize = undefined;
  const noTick = await service.refreshGroup('a');
  assert.strictEqual(noTick.ok, false);
  assert.strictEqual(noTick.state.activeLevel, null);
  assert.strictEqual(noTick.state.reason, 'No valid tick size');
  tickSize = 1;
  await service.refreshGroup('a');
  service.configure({ groups: [{ ...config.groups[0], levels: [110] }] });
  assert.strictEqual(service.getState('a').activeLevel, null);
  assert.strictEqual(service.getState('a').status, 'idle');
  service.configure({ groups: [{ ...config.groups[0], enabled: false }] });
  assert.strictEqual(service.getState('a').activeLevel, null);

  let finish;
  const pending = createLevelTrackService({ config, instrumentInfo: { get() {
    return new Promise(resolve => { finish = resolve; });
  } } });
  const refresh = pending.refreshGroup('a');
  pending.configure({ groups: [{ ...config.groups[0], levels: [120] }] });
  finish({ quote: { price: 101 } });
  assert.strictEqual((await refresh).ok, false);
  assert.strictEqual(pending.getState('a').activeLevel, null);
}

async function run() {
  testSnapshotSelection();
  await testInvalidationAndFailures();
  await testServiceResolverUsesFreshQuote();
  await testServiceSave();
  await testNearestTrackedLevelProvider();
  await testNearestTrackedLevelNoActive();
  await testNearestTrackedLevelNoGroups();
  console.log('levelTrack tests passed');
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
