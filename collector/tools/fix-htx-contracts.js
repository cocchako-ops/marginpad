// Re-size every HTX liquidation written while the adapter read CONTRACTS as the coin quantity (2026-12-01).
//
// WHY THIS EXISTS. HTX's swap_liquidation_orders started answering `amount: 0` on every row on 2026-11-25 (the last row with a
// fractional coin quantity in our table is 02:17:03 UTC). The adapter read `+o.amount || +o.volume`, so it fell through to
// `volume`, which is a count of CONTRACTS (BTC-USDT = 0.001 BTC each, ETH-USDT = 0.01): every HTX print after that moment was
// stored ~1/contract_size times too big - 5,907 rows, $4.3B, the Big Liquidations indicator drawing HTX alone at $25M a mark.
// Verified against HTX's own trade_turnover on live rows: volume x contract_size x price == turnover to the cent.
//
// The raw row is fixed in place (qty = qty x contract_size, notional = qty x price) and the SAME difference is taken out of the
// agg_5m bucket it was folded into, in ONE transaction (the fix-bitget-quote.js shape). Recorded in fixlog; a second run refuses.
// Only rows AFTER --after (ms, default the measured switch) and at or before --before (default now) are touched - run it with the
// collector STOPPED and the fixed adapter not yet started, so every HTX row in that window is a broken one.
//
// Usage, on the droplet, from the collector directory:
//   pm2 stop marginpad-collector
//   node tools/fix-htx-contracts.js          # dry run
//   node tools/fix-htx-contracts.js --go     # applies once
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { config, bucketSizeFor } from '../config.js';

const argv = process.argv.slice(2);
const GO = argv.includes('--go');
const ai = argv.indexOf('--after'); const AFTER = ai >= 0 ? Number(argv[ai + 1]) : Date.parse('2026-11-25T02:17:03.083Z');
const bi = argv.indexOf('--before'); const BEFORE = bi >= 0 ? Number(argv[bi + 1]) : Date.now();
const db = new DatabaseSync(path.resolve(process.env.SQLITE_PATH || config.db.sqlitePath));
db.exec('PRAGMA busy_timeout = 10000');
db.exec('CREATE TABLE IF NOT EXISTS fixlog (k TEXT PRIMARY KEY, ts INTEGER, note TEXT)');
const done = db.prepare("SELECT ts, note FROM fixlog WHERE k='htx-contracts'").get();
if (done) { console.log('already applied at', new Date(Number(done.ts)).toISOString(), done.note || ''); db.close(); process.exit(0); }

const info = await (await fetch('https://api.hbdm.com/linear-swap-api/v1/swap_contract_info?business_type=swap', { signal: AbortSignal.timeout(15000) })).json();
const cs = {}; for (const c of (info && info.data) || []) if (+c.contract_size > 0) cs[String(c.contract_code).replace(/-USDT$/, '')] = +c.contract_size;
console.log('contract sizes read', Object.keys(cs).length, '| BTC', cs.BTC, 'ETH', cs.ETH);
if (!(cs.BTC > 0 && cs.ETH > 0)) { console.log('contract list unreadable - nothing done'); db.close(); process.exit(1); }

const rows = db.prepare("SELECT id,ts,symbol,side,price,qty,notional FROM liquidations WHERE exchange='htx' AND ts>? AND ts<=? AND price>0").all(AFTER, BEFORE);
const miss = rows.filter(r => !(cs[r.symbol] > 0));
const fix = rows.filter(r => cs[r.symbol] > 0);
let before = 0, after = 0; for (const r of fix) { before += Number(r.notional); after += Number(r.qty) * cs[r.symbol] * Number(r.price); }
console.log('htx rows', rows.length, 'to fix', fix.length, 'no contract size (left alone)', miss.length, miss.slice(0, 10).map(r => r.symbol).join(','));
console.log('window', new Date(AFTER).toISOString(), '->', new Date(BEFORE).toISOString());
console.log('notional before $' + (before / 1e6).toFixed(2) + 'M  after $' + (after / 1e6).toFixed(2) + 'M');
fix.slice().sort((a, b) => b.notional - a.notional).slice(0, 10).forEach(r => console.log('  ', new Date(Number(r.ts)).toISOString().slice(0, 19), r.symbol, r.side, 'px', r.price, 'contracts', r.qty, 'x', cs[r.symbol], '$' + Math.round(r.notional), '->', '$' + Math.round(Number(r.qty) * cs[r.symbol] * Number(r.price))));
if (!GO) { console.log('\nDRY RUN. Nothing changed. --go applies.'); db.close(); process.exit(0); }

db.exec('BEGIN');
let rawN = 0, aggN = 0, aggMiss = 0;
try {
  const setRow = db.prepare('UPDATE liquidations SET qty=?, notional=? WHERE id=?');
  const getAgg = db.prepare('SELECT notional FROM agg_5m WHERE symbol=? AND win_start=? AND price_bucket=? AND side=?');
  const setAgg = db.prepare('UPDATE agg_5m SET notional=? WHERE symbol=? AND win_start=? AND price_bucket=? AND side=?');
  for (const r of fix) {
    const q = Number(r.qty) * cs[r.symbol], n = q * Number(r.price), oldN = Number(r.notional);
    rawN += Number(setRow.run(q, n, r.id).changes) || 0;
    const bs = bucketSizeFor(r.symbol, r.price), pb = Math.floor(r.price / bs) * bs, win = Math.floor(Number(r.ts) / 300000) * 300000;
    const a = getAgg.get(r.symbol, win, pb, r.side);
    if (!a) { aggMiss++; continue; }
    setAgg.run(Math.max(0, Number(a.notional) - oldN + n), r.symbol, win, pb, r.side); aggN++;
  }
  db.prepare("INSERT INTO fixlog (k, ts, note) VALUES ('htx-contracts', ?, ?)").run(Date.now(), rawN + ' rows ' + new Date(AFTER).toISOString() + ' .. ' + new Date(BEFORE).toISOString());
  db.exec('COMMIT');
} catch (e) { db.exec('ROLLBACK'); console.error('rolled back:', String((e && e.message) || e)); db.close(); process.exit(1); }
console.log('\nfixed ' + rawN + ' raw row(s), corrected ' + aggN + ' aggregate bucket(s)' + (aggMiss ? ', ' + aggMiss + ' had no aggregate row yet' : ''));
db.close();
