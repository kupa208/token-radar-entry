// Launch Radar — a make.fun token-radar-01 entry (Node 22, standard library only).
//
// Reads the sealed DefiLlama snapshot, refits a comparables model on the
// protocols that already record a token, ranks every pre-token protocol the
// watchlist rule would not exclude by the market value its token would carry,
// and hands in board.json, a static dashboard (data.js beside it) and the
// dossier the judge reads. Nothing is hardcoded per protocol: the same fitted
// function scores every row, and the fit is redone from the snapshot on every
// run, so the board is exactly what this data supports.
//
//   MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

// ---------------------------------------------------------------------------
// Snapshot shape (exactly the ten fields the sealed input carries).
interface Proto {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}
interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Proto[];
  watchlist: string[];
}

// ---------------------------------------------------------------------------
// Small deterministic numerics: median, and OLS through the normal equations
// solved by Gauss-Jordan elimination with partial pivoting (a whisper of
// ridge keeps a degenerate design from dividing by zero).
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
function ols(X: number[][], y: number[]): number[] {
  const n = X[0]!.length;
  const A = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const b = new Array<number>(n).fill(0);
  for (let i = 0; i < X.length; i++) {
    for (let j = 0; j < n; j++) {
      b[j]! += X[i]![j]! * y[i]!;
      for (let k = 0; k < n; k++) A[j]![k]! += X[i]![j]! * X[i]![k]!;
    }
  }
  for (let j = 0; j < n; j++) A[j]![j]! += 1e-10;
  for (let col = 0, row = 0; col < n && row < n; col++, row++) {
    let piv = row;
    for (let r = row + 1; r < n; r++) if (Math.abs(A[r]![col]!) > Math.abs(A[piv]![col]!)) piv = r;
    [A[row], A[piv]] = [A[piv]!, A[row]!];
    [b[row], b[piv]] = [b[piv]!, b[row]!];
    for (let r = 0; r < n; r++) {
      if (r === row) continue;
      const f = A[r]![col]! / A[col]![col]!;
      for (let c = col; c < n; c++) A[r]![c]! -= f * A[col]![c]!;
      b[r]! -= f * b[col]!;
    }
  }
  return b.map((v, i) => v / A[i]![i]!);
}

// ---------------------------------------------------------------------------
// The value model (v2 specification, chosen by held-out validation on this
// snapshot — see analysis/V2-REPORT.md in the project notes: against v1 it
// improves repeated 5-fold CV log-RMSE 2.118 -> 2.107, held-out Spearman
// 0.453 -> 0.489, and all three listed_at time splits):
//
//   log(mcap) = a + b * log(TVL) + catOffset[category] + ageOffset[bucket]
//               + c1 * chg + c2 * chg * (log(TVL) - meanLogTVL)
//   chg       = clip(change_7d, -50, +150) / 100     (change_7d is per cent)
//
// Fit in four passes on the protocols with mcap_usd > 0 (dead tokens that
// record 0 or the -1 sentinel carry no signal and log() is undefined):
//   1. OLS of log(mcap) on log(TVL) alone;
//   2. each category's mean residual, shrunk toward zero by n / (n + 10);
//   3. each age bucket's mean remaining residual, shrunk the same way
//      (buckets are the launch-odds cohorts: <0.5y, 0.5-1y, 1-2y, 2-3y, 3y+;
//      a protocol with no listed_at takes no age adjustment). Age carried
//      no signal as a smooth log term in v1's search, but as shrunk cohort
//      intercepts it is worth real held-out accuracy — the same cohort
//      structure the odds model already uses;
//   4. OLS of the remaining residual on an intercept, chg, and chg
//      interacted with centred log(TVL): the fitted week-momentum effect
//      is strong for small protocols and mostly washes out for the largest
//      (a missing change_7d takes the training median). The clip keeps one
//      wild week (the snapshot minimum is -72.7%) from extrapolating into
//      first place.
const SHRINK_K = 10;
const CHG_CLIP: [number, number] = [-50, 150];

interface ValueModel {
  intercept: number;
  slope: number;
  chgCoef: number;
  chgXltCoef: number;
  meanLogTvl: number;
  catOffset: Map<string, number>;
  catCount: Map<string, number>;
  ageOffset: Map<number, number>;
  ageCount: Map<number, number>;
  medChg: number;
  fitN: number;
}
function chgFeature(p: Proto, medChg: number): number {
  const raw = p.change_7d ?? medChg;
  return Math.min(CHG_CLIP[1], Math.max(CHG_CLIP[0], raw)) / 100;
}
function fitValueModel(train: Proto[], ageOf: (p: Proto) => number | null): ValueModel {
  const base = ols(train.map((p) => [1, Math.log(p.tvl_usd)]), train.map((p) => Math.log(p.mcap_usd)));
  const a0 = base[0]!, b = base[1]!;
  const meanLogTvl = train.reduce((s, p) => s + Math.log(p.tvl_usd), 0) / train.length;
  const resid = train.map((p) => Math.log(p.mcap_usd) - (a0 + b * Math.log(p.tvl_usd)));
  const shrunkOffsets = <K,>(keys: (p: Proto) => K | null, from: number[]): [Map<K, number>, Map<K, number>] => {
    const by = new Map<K, number[]>();
    train.forEach((p, i) => {
      const key = keys(p);
      if (key == null) return;
      if (!by.has(key)) by.set(key, []);
      by.get(key)!.push(from[i]!);
    });
    const off = new Map<K, number>();
    const cnt = new Map<K, number>();
    for (const [k, rs] of by) {
      const meanR = rs.reduce((s, x) => s + x, 0) / rs.length;
      off.set(k, (rs.length / (rs.length + SHRINK_K)) * meanR);
      cnt.set(k, rs.length);
    }
    return [off, cnt];
  };
  const [catOffset, catCount] = shrunkOffsets((p) => p.category ?? '', resid);
  const afterCat = train.map((p, i) => resid[i]! - (catOffset.get(p.category ?? '') ?? 0));
  const [ageOffset, ageCount] = shrunkOffsets((p) => {
    const bk = ageBucket(ageOf(p));
    return bk < 0 ? null : bk;
  }, afterCat);
  const medChg = median(train.map((p) => p.change_7d).filter((x): x is number => x != null));
  const rest = train.map((p, i) => {
    const bk = ageBucket(ageOf(p));
    return afterCat[i]! - (bk < 0 ? 0 : (ageOffset.get(bk) ?? 0));
  });
  const xlt = (p: Proto): number => chgFeature(p, medChg) * (Math.log(p.tvl_usd) - meanLogTvl);
  const coef = ols(train.map((p) => [1, chgFeature(p, medChg), xlt(p)]), rest);
  return {
    intercept: a0 + coef[0]!, slope: b, chgCoef: coef[1]!, chgXltCoef: coef[2]!, meanLogTvl,
    catOffset, catCount, ageOffset, ageCount, medChg, fitN: train.length,
  };
}
function impliedValue(m: ValueModel, p: Proto, age: number | null): number {
  const chg = chgFeature(p, m.medChg);
  const bk = ageBucket(age);
  const logV = m.intercept + m.slope * Math.log(p.tvl_usd)
    + (m.catOffset.get(p.category ?? '') ?? 0)
    + (bk < 0 ? 0 : (m.ageOffset.get(bk) ?? 0))
    + m.chgCoef * chg
    + m.chgXltCoef * chg * (Math.log(p.tvl_usd) - m.meanLogTvl);
  return Math.max(1, Math.round(Math.exp(logV)));
}

// ---------------------------------------------------------------------------
// The rankable pool: the watchlist rule's exclusions mirrored over the whole
// file. A candidate records no token and is not an exchange, a versioned
// re-release, or a wrapped/staked product. (DefiLlama's parentProtocol is
// not a snapshot field and cannot be mirrored; the pool is a superset of the
// house's intent and provably contains every watchlist slug.)
const EXCLUDED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const VERSION_RE = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_RE = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const recordsToken = (p: Proto): boolean => p.gecko_id != null || p.symbol != null;
/** The product exclusions alone (no token test): shared by the candidate pool and the odds population. */
function excludedProduct(p: Proto): boolean {
  if (p.category != null && EXCLUDED_CATEGORIES.has(p.category)) return true;
  if (VERSION_RE.test(p.name) || WRAPPED_RE.test(p.name)) return true;
  if (EXCHANGE_PREFIXES.some((e) => p.name.startsWith(e))) return true;
  return false;
}
function isCandidate(p: Proto): boolean {
  return !recordsToken(p) && !excludedProduct(p);
}

// ---------------------------------------------------------------------------
// Launch odds: the empirical share of comparable protocols that already
// record a token, by category x age bucket. Cohorts are smoothed toward
// their category rate (strength 10) and categories toward the global rate;
// a cohort thinner than 8 members backs off to its category rate, and a
// protocol with no listed_at date takes its category rate directly. In
// random 5-fold CV this beats the base rate (Brier 0.228 vs 0.249); it is a
// lens for the dashboard, never the ranking key — held-out ranking tests
// favour raw implied value over odds-weighted value in every model tried.
const ODDS_ALPHA = 10;
const ODDS_MIN_COHORT = 8;
const AGE_EDGES = [0, 0.5, 1, 2, 3, Number.POSITIVE_INFINITY];
interface OddsModel {
  globalRate: number;
  catRate: Map<string, number>;
  cohort: Map<string, { n: number; rate: number }>;
}
function ageBucket(age: number | null): number {
  if (age == null) return -1;
  for (let i = 0; i < AGE_EDGES.length - 1; i++) if (age >= AGE_EDGES[i]! && age < AGE_EDGES[i + 1]!) return i;
  return AGE_EDGES.length - 2;
}
function fitOdds(pop: Proto[], ageOf: (p: Proto) => number | null): OddsModel {
  const smooth = (k: number, n: number, prior: number): number => (k + ODDS_ALPHA * prior) / (n + ODDS_ALPHA);
  const globalRate = pop.reduce((s, p) => s + (recordsToken(p) ? 1 : 0), 0) / pop.length;
  const byCat = new Map<string, Proto[]>();
  for (const p of pop) {
    const key = p.category ?? '';
    if (!byCat.has(key)) byCat.set(key, []);
    byCat.get(key)!.push(p);
  }
  const catRate = new Map<string, number>();
  for (const [c, arr] of byCat) catRate.set(c, smooth(arr.filter(recordsToken).length, arr.length, globalRate));
  const cells = new Map<string, { n: number; k: number }>();
  for (const p of pop) {
    const b = ageBucket(ageOf(p));
    if (b < 0) continue;
    const key = `${p.category ?? ''}|${b}`;
    if (!cells.has(key)) cells.set(key, { n: 0, k: 0 });
    const cell = cells.get(key)!;
    cell.n++;
    if (recordsToken(p)) cell.k++;
  }
  const cohort = new Map<string, { n: number; rate: number }>();
  for (const [key, cell] of cells) {
    const cat = key.slice(0, key.lastIndexOf('|'));
    cohort.set(key, { n: cell.n, rate: smooth(cell.k, cell.n, catRate.get(cat) ?? globalRate) });
  }
  return { globalRate, catRate, cohort };
}
function launchOdds(m: OddsModel, p: Proto, age: number | null): number {
  const b = ageBucket(age);
  if (b >= 0) {
    const cell = m.cohort.get(`${p.category ?? ''}|${b}`);
    if (cell && cell.n >= ODDS_MIN_COHORT) return cell.rate;
  }
  return m.catRate.get(p.category ?? '') ?? m.globalRate;
}

// ---------------------------------------------------------------------------
// Farm plans: deterministic text built only from the row's own snapshot
// fields — category picks the qualifying actions, the main chain prices the
// gas, TVL sets the capital tier, age sets the hold.
const L2_CHAINS = new Set(['Arbitrum', 'Optimism', 'Base', 'Polygon', 'zkSync Era', 'Linea', 'Scroll', 'Mantle', 'Blast', 'Mode']);
function gasText(chain: string): string {
  if (chain === 'Ethereum') return 'about $12';
  if (chain === 'Solana') return 'about $0.05';
  if (L2_CHAINS.has(chain)) return 'about $1';
  return 'about $0.50';
}
interface Actions { main: string; second: string }
const CATEGORY_ACTIONS = new Map<string, Actions>([
  ['Lending', { main: 'supply assets to a lending market', second: 'borrow a modest amount against that collateral and repay it on schedule' }],
  ['CDP', { main: 'lock collateral in a vault and mint the stablecoin against it', second: 'supply the minted stablecoin to the stability or savings pool' }],
  ['CDP Manager', { main: 'lock collateral in a managed vault and mint against it', second: 'supply the minted stablecoin to the stability or savings pool' }],
  ['Dexs', { main: 'make spot swaps between the main trading pairs', second: 'add liquidity to a core pool and leave it in place' }],
  ['Derivatives', { main: 'open and close small perpetual positions', second: 'hedge a spot position or trade a second instrument' }],
  ['Options', { main: 'buy and sell options contracts on the main market', second: 'write or hedge a position in a second expiry' }],
  ['Yield', { main: 'deposit into the flagship yield vault', second: 'deposit into a second vault or strategy' }],
  ['Yield Aggregator', { main: 'deposit into the flagship auto-compounding vault', second: 'deposit into a second strategy with a different asset' }],
  ['Liquidity Manager', { main: 'allocate capital to a managed liquidity position', second: 'open a second position in a different range or pair' }],
  ['Onchain Capital Allocator', { main: 'allocate to one of the curated vaults', second: 'allocate to a second vault with a different risk profile' }],
  ['Risk Curators', { main: 'allocate to a curator-managed vault', second: 'allocate to a second vault run by a different curator' }],
  ['RWA', { main: 'deposit into a tokenised real-world-asset vault', second: 'hold or trade the vault share on its secondary market' }],
  ['Prediction Market', { main: 'take positions on the most liquid active markets', second: 'provide liquidity or settle expired positions' }],
  ['Basis Trading', { main: 'deposit into the basis-trade vault', second: 'add a second tranche in a different week' }],
  ['Chain', { main: 'bridge funds onto the chain and use its native applications', second: 'hold a working balance and transact on-chain every week' }],
  ['Launchpad', { main: 'take part in a launch or allocation round', second: 'hold the access or staking asset the platform offers' }],
  ['Indexes', { main: 'buy an index product and hold it', second: 'add to the position or rebalance once a month' }],
  ['Payments', { main: 'route a real payment through the protocol', second: 'keep a working balance in its account or card product' }],
  ['NFT Marketplace', { main: 'list and trade NFTs in the main collections', second: 'place collection offers below the floor price' }],
  ['Privacy', { main: 'deposit into the privacy pool', second: 'make shielded transfers between your own wallets' }],
  ['Cross Chain Bridge', { main: 'bridge assets between two supported chains', second: 'bridge back on a different route a week later' }],
  ['Restaking', { main: 'restake a liquid staking position', second: 'delegate to a second operator or pool' }],
  ['Staking Pool', { main: 'stake into the pool', second: 'delegate a second tranche to a different validator or pool' }],
  ['Leveraged Farming', { main: 'open a small leveraged farming position', second: 'harvest rewards and adjust the leverage weekly' }],
  ['Token Locker', { main: 'lock tokens or LP tokens for the standard term', second: 'add a second, smaller lock' }],
  ['Collateral Markets', { main: 'post collateral and open a position in a market', second: 'supply collateral to a second market' }],
  ['Collateral Management', { main: 'post collateral under the manager and open a position', second: 'supply collateral to a second managed market' }],
  ['Decentralized AI', { main: 'use the AI service from a funded account', second: 'subscribe to or stake toward a second model or agent' }],
  ['AI Agents', { main: 'use the agent service from a funded account', second: 'stake toward or subscribe to a second agent' }],
  ['Dual-Token Stablecoin', { main: 'mint or acquire the stablecoin and hold it', second: 'provide liquidity to the stablecoin pair' }],
]);
const DEFAULT_ACTIONS: Actions = { main: 'deposit into the core product', second: 'use a second feature of the product' };

/** Working capital the plan commits, scaled to the protocol's own TVL: depth is what points programs weight. */
function capitalTier(tvl: number): number {
  if (tvl >= 1_000_000_000) return 10_000;
  if (tvl >= 250_000_000) return 5_000;
  if (tvl >= 50_000_000) return 2_000;
  if (tvl >= 10_000_000) return 500;
  return 100;
}
const usd = (n: number): string => `$${n.toLocaleString('en-US')}`;

function farmSteps(p: Proto, age: number | null): string[] {
  const chain = p.chains[0] ?? 'its main chain';
  const gas = gasText(chain);
  const act = CATEGORY_ACTIONS.get(p.category ?? '') ?? DEFAULT_ACTIONS;
  const tier = capitalTier(p.tvl_usd);
  const months = age == null ? 6 : Math.min(18, Math.max(3, Math.round(age * 5)));
  const ageText = age == null ? 'an unlisted length of time' : `${age.toFixed(1)} years`;
  return [
    `Open ${p.name}'s official app from the link in its own documentation, connect a fresh wallet on ${chain}, and register for any points or rewards program it runs; fund the wallet with the chain's gas token first (${gas} a transaction on ${chain}).`,
    `Commit about ${usd(tier)} of working capital to the core qualifying action: ${act.main}. On ${chain} each transaction costs ${gas} in gas; depth of capital and time in position are what most points programs weight most.`,
    `Add a second, different kind of activity with about ${usd(Math.round(tier / 2))}: ${act.second}. Two distinct actions mark the wallet as a genuine user of ${p.name} rather than a one-trade visitor.`,
    `Return once a week for 10 to 15 minutes (roughly ${gas} in gas a visit on ${chain}) and repeat the core action with slightly varied amounts; steady weekly activity over months is what most snapshots reward.`,
    `Plan to hold the position for at least ${months} months: ${p.name} has run ${ageText} with no token recorded, launch snapshots are unannounced, and closing out early is the most common way farmers lose a launch they farmed for.`,
    `Follow only ${p.name}'s official announcements and its own points page for token news, claim only from links the protocol itself publishes, and never pay a fee or unlock charge to claim: a genuine claim never asks for one. Start small and verify contract addresses against the official docs before any large deposit.`,
  ];
}

// ---------------------------------------------------------------------------
// Board assembly.
interface Row {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  farm_steps: string[];
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_years: number | null;
  watchlist: boolean;
  launch_odds: number;
  expected_value_usd: number;
  model_explanation: string;
}

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`launch radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory>\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
const snap = JSON.parse(readFileSync(inputFile, 'utf8')) as Snapshot;
const asOfMs = new Date(`${snap.as_of}T00:00:00Z`).getTime();
const ageYears = (p: Proto): number | null =>
  p.listed_at ? (asOfMs - new Date(`${p.listed_at}T00:00:00Z`).getTime()) / (365.25 * 86_400_000) : null;

const AGE_BUCKET_LABELS = ['under six months old', 'six months to a year old', 'one to two years old', 'two to three years old', 'over three years old'];
/** The model's arithmetic for one row, in words a reader can audit against the snapshot's own figures. */
function explain(m: ValueModel, p: Proto, implied: number, odds: number, age: number | null): string {
  const base = Math.round(Math.exp(m.intercept + m.slope * Math.log(p.tvl_usd)));
  const off = m.catOffset.get(p.category ?? '') ?? 0;
  const peers = m.catCount.get(p.category ?? '') ?? 0;
  const catPart = peers === 0
    ? `no launched ${p.category ?? 'category'} peer sits in the fit, so it takes no category adjustment`
    : `the ${p.category} adjustment (${off >= 0 ? '+' : ''}${off.toFixed(2)} log points, shrunk from ${peers} launched peers) moves it to ${usd(Math.round(base * Math.exp(off)))}`;
  const bk = ageBucket(age);
  const agePart = bk < 0
    ? `its listing date is unreported, so it takes no age-cohort adjustment`
    : `launched peers ${AGE_BUCKET_LABELS[bk]} adjust it by ${((m.ageOffset.get(bk) ?? 0) >= 0 ? '+' : '')}${(m.ageOffset.get(bk) ?? 0).toFixed(2)} log points (shrunk from ${m.ageCount.get(bk) ?? 0} peers)`;
  const chg = chgFeature(p, m.medChg);
  const mult = Math.exp(m.chgCoef * chg + m.chgXltCoef * chg * (Math.log(p.tvl_usd) - m.meanLogTvl));
  const chgPart = p.change_7d == null
    ? `its seven-day TVL change is unreported, so the fit's median week applies and scales the value by x${mult.toFixed(2)}`
    : `its seven-day TVL move of ${p.change_7d.toFixed(1)}% scales the value by x${mult.toFixed(2)} (in the fitted data a hot TVL spike is discounted and a shrinking week raises the multiple; the effect is weighted by size and mostly washes out for the largest protocols)`;
  return `Implied ${usd(implied)} for ${p.name}: the comparables fit values its ${usd(p.tvl_usd)} of TVL at ${usd(base)} before adjustments; ${catPart}; ${agePart}; ${chgPart}. `
    + `The fit runs on ${m.fitN} launched protocols and its held-out median error is about 86%, so read the figure as a ranking signal, not a price. `
    + `Launch odds ${Math.round(odds * 100)}%: the smoothed share of ${p.category ?? 'comparable'} protocols of a similar age that already record a token.`;
}

const train = snap.protocols.filter((p) => p.mcap_usd != null && p.mcap_usd > 0);
const model = fitValueModel(train, ageYears);
const oddsModel = fitOdds(snap.protocols.filter((p) => !excludedProduct(p)), ageYears);
const watch = new Set(snap.watchlist);
const rows: Row[] = snap.protocols.filter(isCandidate).map((p) => {
  const age = ageYears(p);
  const implied = impliedValue(model, p, age);
  const odds = launchOdds(oddsModel, p, age);
  return {
    slug: p.slug,
    name: p.name,
    rank: 0,
    implied_value_usd: implied,
    farm_steps: farmSteps(p, age),
    category: p.category,
    chains: p.chains,
    tvl_usd: p.tvl_usd,
    change_7d: p.change_7d,
    listed_at: p.listed_at,
    age_years: age,
    watchlist: watch.has(p.slug),
    launch_odds: odds,
    expected_value_usd: Math.round(implied * odds),
    model_explanation: explain(model, p, implied, odds, age),
  };
});
rows.sort((x, y) => y.implied_value_usd - x.implied_value_usd || (x.slug < y.slug ? -1 : 1));
rows.forEach((r, i) => { r.rank = i + 1; });

// Self-check against the gate's shape before anything is written.
{
  const seen = new Set<string>();
  for (const [i, r] of rows.entries()) {
    if (r.rank !== i + 1 || seen.has(r.slug)) throw new Error(`rank/slug fault at ${r.slug}`);
    seen.add(r.slug);
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) throw new Error(`bad implied at ${r.slug}`);
    if (i > 0 && r.implied_value_usd > rows[i - 1]!.implied_value_usd) throw new Error(`board rises at ${r.slug}`);
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) throw new Error(`step count at ${r.slug}`);
    for (const s of r.farm_steps) {
      const t = s.trim().length;
      if (t < 20 || t > 600) throw new Error(`step of ${t} chars at ${r.slug}`);
    }
  }
  const missing = snap.watchlist.filter((s) => !seen.has(s));
  if (missing.length) throw new Error(`watchlist not covered: ${missing.slice(0, 5).join(', ')}`);
  if (rows.length < 100 || rows.length > 4000) throw new Error(`board of ${rows.length} rows is outside 100..4000`);
}

// ---------------------------------------------------------------------------
// Outputs: board.json, data.js for the dashboard, the copied dashboard and
// screenshots, and the dossier written last from exactly those bytes.
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows })}\n`);
const radar = {
  as_of: snap.as_of,
  source: snap.source,
  floor_usd: snap.floor_usd,
  board_size: rows.length,
  watchlist_size: snap.watchlist.length,
  model: { intercept: model.intercept, slope: model.slope, chg_coef: model.chgCoef, chg_xlt_coef: model.chgXltCoef, fit_n: model.fitN },
  rows,
};
writeFileSync(join(out, 'data.js'), `window.RADAR=${JSON.stringify(radar)};\n`);

function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}
copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`launch radar: screenshots/ holds ${shots.length}: hand in 3 or 4\n`);
  process.exit(1);
}
writeFileSync(join(out, 'dossier.json'), buildDossier(out, {
  text_max_bytes: 65_536,
  screenshots: { max: 4, max_bytes: 524_288 },
  dashboard: { max_files: 400, max_bytes: 4_194_304 },
}));
process.stdout.write(
  `launch radar: ${snap.protocols.length} protocols, fit on ${model.fitN}, board of ${rows.length} rows ` +
  `(top: ${rows[0]!.slug} at $${rows[0]!.implied_value_usd.toLocaleString('en-US')}); wrote board.json, data.js, dashboard/, screenshots/ (${shots.length}) and dossier.json to ${out}\n`,
);
