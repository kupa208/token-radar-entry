# Launch Radar — a token launch radar

[![Bounty](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![Rank](https://make.fun/badge/token-radar-01/rank.svg)](https://make.fun/bounty/token-radar-01)
[![Repo rank](https://make.fun/badge/token-radar-01/kupa208/token-radar-entry/rank.svg)](https://make.fun/bounty/token-radar-01)
[![Reward](https://make.fun/badge/token-radar-01/kupa208/token-radar-entry/reward.svg)](https://make.fun/bounty/token-radar-01)

A token launch radar for the make.fun bounty
[Build the best token launch radar](https://make.fun/bounty/token-radar-01).

**Launch Radar** ranks every pre-token protocol in the sealed DefiLlama
snapshot by an implied launch value, and shows how to farm each one. The
value model is fitted from the snapshot itself on every run — a log-log
regression of market cap on TVL over the protocols that already trade,
with category intercepts shrunk toward the market-wide curve, a second
set of shrunk intercepts for age cohorts, and a term for the last seven
days of TVL momentum whose weight fades with protocol size — never a
hardcoded list of multiples. A second, cohort-based model estimates each
category's launch odds by protocol age; it is shown as a lens on the
dashboard, not folded into the ranking.

This is v2 of the entry: the two added terms were kept only because they
beat v1 out of sample — repeated 5-fold cross-validation log-RMSE
2.118 → 2.107, held-out rank correlation with actual market caps
0.453 → 0.489, and better log-RMSE on all three listed-at time splits
(e.g. 2.140 → 2.110 on the median split). Everything else tried —
quadratic TVL, robust regression, chain-count terms, odds-as-a-feature,
ensembles — failed that test and was dropped.

The board holds 198 protocols (the full 40-protocol watchlist plus every
rankable early candidate below the floor), each with a six-step farm
plan whose capital, gas and holding period are derived from that
protocol's own TVL, chains and age. The dashboard is fully offline:
a sortable, filterable board, a per-protocol detail view with the
model's own explanation of the number, and an odds-sorted view.

## Layout

- `main.ts` — entrypoint: reads `/input/snapshot.json`, refits the
  model, writes `/output/board.json` and `data.js`, copies
  `dashboard/` and `screenshots/`, and writes `dossier.json` with the
  vendored library.
- `dashboard/` — the offline dashboard (index.html, style.css, app.js).
- `screenshots/` — the board, a protocol detail, a filtered view and
  the odds view, rendered from this code.
- `vendor/makefun-board.ts` — the kit's dossier library, unchanged.
