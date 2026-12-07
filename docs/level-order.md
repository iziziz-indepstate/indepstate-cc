# Level Order

Level Order creates custom "trade from level" cards and executes them through the normal provider routing path.

## Commands

```text
levelOrder {ticker} {level}
lo {ticker} {level}
lo {ticker} {level} props=key:value;key2:value2
```

The command creates a row with `cardType: "levelOrder"`, the trimmed ticker, the level, `event: "levelOrder"`, and the current timestamp. Ticker letter case is preserved.

The optional `props=` argument attaches custom string properties to the created card row. It accepts
semicolon-delimited `key:value` pairs without spaces. Core row fields such as `ticker`, `level`,
`event`, `time`, and `cardType` are preserved and cannot be overwritten by props. This is useful for
automation metadata such as `producingLineId`.

Examples:

```text
levelOrder ADAUSDT.cfd 0.164
lo ES.cfd 6500
lo SPX nearestTrackedLevel
lo ES.cfd 6500 props=producingLineId:tv-line-123
```

Immediate execution commands (`lo-lb` and `lo-ls`) also accept a functional level reference:

```text
lo-ls SPX f:levelTrack:spx-main 10 500
```

The `levelTrack` service resolves `spx-main` to its current active level immediately before queuing
the grouped level order.

Card-creating `lo {ticker} {level}` also accepts `nearestTrackedLevel`. This creates a card whose
level is resolved at button-click time from `LevelTrack`: the app refreshes enabled groups with the
same ticker, chooses the nearest active level, and uses that numeric level for the normal order math.
If no matching active level exists, placement is rejected and the card remains editable.

## Settings

The settings section is registered as `Level Orders` under `Execution`. Level tracking groups are
configured in the adjacent `Level Track` section.

Config shape:

```json
{
  "defaults": {
    "maxLot": 0,
    "minLot": 1,
    "stopOffsetPts": 10,
    "takeProfitPts": null,
    "buyPriceSource": "bid",
    "sellPriceSource": "bid"
  },
  "symbols": []
}
```

- `maxLot`: max quantity for one child order. `0` disables splitting.
- `minLot`: minimum quantity step for sizing and split remainders. `1` keeps whole-number sizing; `0.01` allows quantities like `12.34`.
- `stopOffsetPts`: stop offset from the level, in points.
- `takeProfitPts`: optional take-profit distance in points. `null` or blank means no TP is sent.
- `buyPriceSource`: quote side used by `LB`; one of `bid`, `ask`, or `mid`. Default is `bid`.
- `sellPriceSource`: quote side used by `LS`; one of `bid`, `ask`, or `mid`. Default is `bid`.
- `symbols`: ticker-specific overrides with the same fields plus `ticker`.

Configure default risk only in **Execution → Order Calculator**, using `riskUsd.bySymbol` or
`riskUsd.byInstrumentType`. Level Order settings have no separate risk defaults. Legacy
`defaults.riskUsd` and `symbols[*].riskUsd` fields in `level-order.json` are ignored and can be
removed; they are not migrated into the calculator. Other ticker-specific Level Order settings
continue to apply.

The Risk $ field uses the shared order-calculator risk configuration. An explicit `riskUsd` on the incoming row wins over an order-calculator symbol override, which wins over the instrument-type default. See [order-calculator.md](order-calculator.md).
Untouched risk defaults on editable level-order cards update when calculator settings change.
A manually edited risk, an explicit row risk, or a card already submitted for execution keeps its value.
The required risk argument of `lo-lb` / `lo-ls` also remains an explicit per-order value.

`mid` is calculated as `(bid + ask) / 2` and requires both quote sides.

Example:

```json
{
  "symbols": [
    {
      "ticker": "ADAUSDT.cfd",
      "maxLot": 200,
      "minLot": 0.01,
      "stopOffsetPts": 4,
      "takeProfitPts": null,
      "buyPriceSource": "bid",
      "sellPriceSource": "bid"
    }
  ]
}
```

## Card

A level-order card shows:

- `Level`
- `Risk $`
- `Stop off`
- `Max lot`
- `TP pts`

`Level` accepts either a positive number or `nearestTrackedLevel`. The placeholder is resolved only
when `LB` or `LS` is clicked, so it uses the latest active `LevelTrack` state and quote.

For `nearestTrackedLevel`, a live indicator beside the ticker shows the current LevelTrack quote
price, selected level, and the absolute distance between them (for example, `6501.00 · 6500 · Δ 1`).
All three values come from the same tracking snapshot. A dash (`—`) marks an unavailable price or distance.
The indicator displays prices with two decimal places, levels with up to three, and distance in price units with up to eight.
Execution uses the original precision.
When none is active, it shows the nearest known level. Green indicates an active level and amber
an inactive level, without status text; the tooltip identifies the group and reason. Waiting, missing groups, and unavailable
quotes have explicit labels. Disabled groups are excluded. The indicator uses background
LevelTrack updates; execution still refreshes and validates the level on click.
The indicator is hidden for completed cards (`closed`, `profit`, `loss`).

Point size always follows the normal instrument tick-size resolution path. Legacy `pointSize`
card properties are ignored.

Buttons:

- `LB`: limit buy at the configured buy price source. Default: current bid.
- `LS`: limit sell at the configured sell price source. Default: current bid.

## Execution

The renderer sends `level-order:place` to the main process. The main process runs the level-order flow:

1. Resolve provider through regular execution routing.
2. Get quote through `adapter.getQuote(symbol)`.
3. Resolve `nearestTrackedLevel`, when used, through the registered `levelTrack` level provider.
4. Resolve the button's configured quote source: `bid`, `ask`, or `mid`.
5. Require the selected quote side. `mid` requires both bid and ask.
6. For `LB`, reject when the selected price is below level.
7. For `LS`, reject when the selected price is above level.
8. Compute level distance in points: `abs(selectedPrice - level) / tickSize`.
9. Add `stopOffsetPts` to get the full stop distance.
10. Compute stop price:
   - buy: `level - stopOffsetPts * tickSize`
   - sell: `level + stopOffsetPts * tickSize`
11. Size total quantity from `riskUsd` and full stop distance.
12. Round total quantity down to the configured `minLot` step.
13. Split total quantity by `maxLot` when `maxLot > 0`, preserving the final remainder at the same `minLot` step.
14. Submit every child order through the existing `queue-place-order` normalization path.

Each child order is a limit order at the selected quote price. Metadata includes `strategy: "limitBidTrade"`, `strategyId`, `parentRequestId`, `childIndex`, `childCount`, `fixedQty: true`, `bid`, `ask`, `priceSource`, and `referencePrice`.

`fixedQty: true` prevents the normal order queue from resizing child orders again.

## Stop And TP

Protective orders are best-effort and provider-agnostic.

The strategy passes stop points and optional TP points through the standard adapter contract. Adapters that support bracket/protective orders attach them. Adapters that only support basic orders keep their current behavior.

When `takeProfitPts` is blank or null, TP is not sent to the provider.

## Split Lifecycle

Split level orders are treated as one logical card.

The card stays in the pre-execution state while child orders are being accepted or confirmed. It must not transition to running after the first child result.

For providers that emit reliable `position:opened` events, the renderer can move the card to running after all related child tickets are opened.

For DWX/MT5-style providers, a filled group may appear as one aggregated terminal position rather than one position per child order. The main process starts a position monitor after all child orders are accepted by the adapter. The monitor polls `adapter.listOpenOrders()` and marks the card running only when:

- the terminal position symbol matches the card ticker;
- the terminal position size is at least the sum of all child quantities;
- the terminal position identifiers/comment contain at least one cid or provider ticket from the child order group.

This matches MT5 behavior where the open position comment may contain only one child order cid even though the position size includes the whole split group.

The main process emits `level-order:positions-ready` when this predicate is satisfied.

If the monitor times out, it logs `[LEVEL][POSITIONS_TIMEOUT]` with a visible terminal-position sample and the scan result.

## Files

- `app/services/levelOrder/command.js`: command parsing and row creation.
- `app/services/levelOrder/strategy.js`: default resolution, sizing, stop math, and split math.
- `app/services/levelOrder/manifest.js`: settings and command registration.
- `app/services/levelTrack/*`: saved active-level tracking and `f:levelTrack:<key>` resolver.
- `app/main.js`: `level-order:place`, child submission, and terminal-position monitoring.
- `app/renderer.js`: card UI, IPC payload, grouped child lifecycle, and status transitions.
- `test/levelOrder.test.js`: command and strategy tests.
- `test/levelOrderRenderer.test.js`: renderer/card lifecycle tests.
