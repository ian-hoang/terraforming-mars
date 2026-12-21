/*
 * Self-play tuning: nudges each strategy knob, plays the nudged bot against the current best on paired deals, and
 * keeps a nudge only when the low end of its confidence interval clears the bar. A knob that improves keeps
 * stepping the same way until it stops improving.
 *
 *   npx tsx bot/tune.ts --jobs 3
 *   npx tsx bot/tune.ts --knobs discount,holdValue --games 600 --jobs 3 --dry-run
 *   npx tsx bot/tune.ts --help
 *
 * Writes the knobs that differ from DEFAULT_PARAMS to bot/tuned-params.json (unless --dry-run). That file changes
 * the arena's "smart" bot and bot/live.ts. The live server only uses DEFAULT_PARAMS in src/server/bot/econ.ts.
 */
import * as fs from 'fs';
import * as path from 'path';
import {DEFAULT_PARAMS, Params} from '@/server/bot/econ';
import {ArenaPool, DealResult, Flags, GAME_FLAGS, IntervalKind, MatchSummary, percent, PolicySpec} from './arena';
import {loadParams, TUNED_PARAMS_FILE} from './params';

/* The knob value one step from `v`, upward when `direction` is 1. */
type Step = (v: number, direction: 1 | -1) => number;

const mul = (lo: number, hi: number): Step => (v, direction) => v * (direction === 1 ? hi : lo);
const add = (d: number, min = -Infinity, max = Infinity): Step => (v, direction) =>
  Math.min(max, Math.max(min, v + direction * d));

/* Steps for knobs that need more care than the generic 10%. Knobs missing from DEFAULT_PARAMS are skipped. */
const STEPS: Readonly<Record<string, Step>> = {
  vpEarly: mul(0.8, 1.25),
  vpLate: mul(0.85, 1.15),
  vpDecay: mul(0.7, 1.4),
  cardDraw: mul(0.8, 1.25),
  fairPrice: add(0.1, 0.7, 1.6),
  buyThreshold: add(1.5),
  playThreshold: add(1.5),
  stepsPerPlayer: mul(0.8, 1.25),
  attackFactor: add(0.25, 0, 1.5),
  tagWeight: mul(0.6, 1.6),
  discount: add(0.04, 0.6, 0.97),
  heatDiscount: add(0.15, 0.2, 1.2),
  awardHorizon: add(1.5, 0, 8),
  holdValue: add(0.08, 0.5, 1),
  lastGenerationOdds: add(0.1, 0.05, 0.95),
  opponentCloseOdds: add(0.15, 0.05, 1),
  clockShift: add(0.5, 0, 6),
  awardEarly: add(0.15, 0, 1),
  influenceValue: mul(0.7, 1.4),
  colonyTrades: add(0.1, 0, 1.5),
  mapDenial: add(0.25, 0, 2),
  plantPatience: add(0.15, 0, 1),
  waitDiscount: add(0.04, 0.6, 1),
  openingClock: add(1, 0, 20),
  plantWorth: add(0.1, 0.5, 1.3),
  book: add(0.25, 0, 1),
};

/* Knobs that turn a part of the brain on or off. A nudge means nothing to them, so the arena compares them instead. */
const SWITCHES: ReadonlyArray<string> = ['knowledge', 'picks', 'mapPlanning', 'mapPricing', 'actionCurve', 'tagPace'];

/* 10% either way, or 0.1 either way from zero. */
const GENERIC_STEP: Step = (v, direction) => v === 0 ? direction * 0.1 : mul(0.9, 1.1)(v, direction);

const USAGE = `Usage: npx tsx bot/tune.ts [flags]

  --games N          deals per test (default 600); each is played from both seats, so 2N games
  --knobs a,b        tune only these knobs (default: every numeric knob in DEFAULT_PARAMS but the on/off switches)
  --rounds R         passes over the knobs (default 1); stops early after a pass that keeps nothing
  --max-steps M      most steps in one direction per knob per round (default 5)
  --confidence C     interval confidence (default 0.95)
  --keep-above P     keep a nudge when the interval's low end is above P (default 0.5)
  --interval KIND    wilson (over games, default) | paired (over deals, from their spread)
  --seed S           first seed (default 1000000); every test gets fresh seeds after it
  --jobs K           worker processes (default 1)
  --prelude, --draft, --expansions, --board   as in bot/arena.ts
  --dry-run          run and print, write nothing

  Starts from DEFAULT_PARAMS plus bot/tuned-params.json if present. Exits 1 if any game failed.`;

/* The step table for this brain: steps for the knobs DEFAULT_PARAMS has, generic steps for knobs it lacks a step for. */
function stepsFor(knobs: ReadonlyArray<string> | undefined): Array<[keyof Params, Step]> {
  const params: Readonly<Record<string, unknown>> = DEFAULT_PARAMS;
  const skipped = Object.keys(STEPS).filter((key) => !(key in params));
  if (skipped.length > 0) {
    console.log(`Skipping knobs DEFAULT_PARAMS no longer has: ${skipped.join(', ')}`);
  }
  for (const knob of knobs ?? []) {
    if (typeof params[knob] !== 'number') {
      throw new Error(`Unknown knob ${knob}. Known: ${Object.keys(params).join(', ')}`);
    }
    if (SWITCHES.includes(knob)) {
      throw new Error(`${knob} is an on/off switch. Compare it in the arena: --a default --a-params ${knob}=0 --b default`);
    }
  }
  const steps: Array<[keyof Params, Step]> = [];
  for (const key of Object.keys(DEFAULT_PARAMS) as Array<keyof Params>) {
    if (typeof DEFAULT_PARAMS[key] !== 'number' || SWITCHES.includes(key) || (knobs !== undefined && !knobs.includes(key))) {
      continue;
    }
    steps.push([key, STEPS[key] ?? GENERIC_STEP]);
  }
  const generic = steps.filter(([key]) => STEPS[key] === undefined).map(([key]) => key);
  if (generic.length > 0) {
    console.log(`Generic 10% steps for knobs without a step entry: ${generic.join(', ')}`);
  }
  return steps;
}

/* The knobs in `params` that differ from DEFAULT_PARAMS. */
function diffFromDefaults(params: Params): Partial<Params> {
  return Object.fromEntries(Object.entries(params).filter(([key, value]) => DEFAULT_PARAMS[key as keyof Params] !== value));
}

/* Formats `params` as a DEFAULT_PARAMS declaration, marking the knobs that changed. */
function asDeclaration(params: Params): string {
  const lines = Object.entries(DEFAULT_PARAMS).map(([key, old]) => {
    const value = params[key as keyof Params];
    return `  ${key}: ${value},${value !== old ? ` // was ${old}` : ''}`;
  });
  return ['export const DEFAULT_PARAMS: Params = {', ...lines, '};'].join('\n');
}

async function main(): Promise<number> {
  if (process.argv.includes('--help')) {
    console.log(USAGE);
    return 0;
  }
  const flags = new Flags(process.argv.slice(2),
    ['games', 'knobs', 'rounds', 'max-steps', 'confidence', 'keep-above', 'interval', ...GAME_FLAGS],
    ['dry-run']);
  const deals = flags.number('games', 600, (n) => Number.isInteger(n) && n > 0);
  const rounds = flags.number('rounds', 1, (n) => Number.isInteger(n) && n > 0);
  const maxSteps = flags.number('max-steps', 5, (n) => Number.isInteger(n) && n > 0);
  const confidence = flags.number('confidence', 0.95, (n) => n > 0 && n < 1);
  const keepAbove = flags.number('keep-above', 0.5, (n) => n >= 0 && n < 1);
  const jobs = flags.number('jobs', 1, (n) => Number.isInteger(n) && n > 0);
  let seed = flags.number('seed', 1000000, (n) => Number.isSafeInteger(n) && n >= 0);
  const intervalKind = flags.string('interval', 'wilson');
  if (intervalKind !== 'wilson' && intervalKind !== 'paired') {
    throw new Error('--interval takes wilson or paired');
  }
  const interval: IntervalKind = intervalKind;
  const dryRun = flags.has('dry-run');
  const options = flags.gameOptions();
  const steps = stepsFor(flags.get('knobs')?.split(',').filter((k) => k !== ''));

  let champion = loadParams();
  console.log(`Tuning from: ${JSON.stringify(champion)}`);
  console.log(`${deals} deals (${2 * deals} games) per test; ${flags.describeGame()}; ${jobs} job(s)`);
  console.log(`Keep a nudge when the low end of its ${percent(confidence)} ${interval} interval is above ${percent(keepAbove)}` +
    `${dryRun ? '; dry run, writing nothing' : ''}\n`);

  const pool = new ArenaPool(jobs);
  const failures: Array<string> = [];
  let tests = 0;
  let games = 0;
  const started = Date.now();

  /* Plays `challenger` against `champion` on fresh seeds; true when the challenger clears the bar. */
  const test = async (key: keyof Params, challenger: Params): Promise<boolean> => {
    const seeds = Array.from({length: deals}, (_, i) => seed + i);
    seed += deals;
    const a: PolicySpec = {kind: 'default', params: challenger};
    const b: PolicySpec = {kind: 'default', params: champion};
    const t0 = Date.now();
    const results: Array<DealResult> = await pool.playDeals(a, b, seeds, options);
    const s = new MatchSummary(results);
    const [lo, hi] = s.interval(confidence, interval);
    const kept = s.games > 0 && lo > keepAbove;
    tests++;
    games += 2 * deals;
    const secs = ((Date.now() - t0) / 1000).toFixed(0);
    console.log(`${String(key).padEnd(15)} ${String(champion[key]).padStart(7)} -> ${String(challenger[key]).padEnd(7)} ` +
      `W ${s.wins} L ${s.losses} T ${s.ties}  ${percent(s.rate)} [${percent(lo)}, ${percent(hi)}]  ` +
      `seeds ${seeds[0]}..${seeds[seeds.length - 1]}  ${secs}s${kept ? '  KEPT' : ''}`);
    for (const f of s.failures) {
      const line = MatchSummary.describeFailure(f);
      failures.push(`${String(key)}=${challenger[key]}: ${line}`);
      console.log(`    FAILED ${line}`);
    }
    return kept;
  };

  try {
    for (let round = 1; round <= rounds; round++) {
      console.log(`Round ${round}`);
      let changed = 0;
      for (const [key, step] of steps) {
        for (const direction of [1, -1] as const) {
          let improved = false;
          for (let n = 0; n < maxSteps; n++) {
            const value = Math.round(step(champion[key], direction) * 1000) / 1000;
            if (value === champion[key]) {
              break;
            }
            const challenger: Params = {...champion, [key]: value};
            if (!await test(key, challenger)) {
              break;
            }
            champion = challenger;
            improved = true;
            changed++;
            if (!dryRun) {
              fs.writeFileSync(TUNED_PARAMS_FILE, JSON.stringify(diffFromDefaults(champion), undefined, 2) + '\n');
            }
          }
          if (improved) {
            break;
          }
        }
      }
      console.log(`Round ${round}: ${changed} change(s) kept.\n`);
      if (changed === 0) {
        break;
      }
    }
  } finally {
    pool.close();
  }

  const minutes = ((Date.now() - started) / 60000).toFixed(1);
  console.log(`${tests} test(s), ${games} games in ${minutes} min.`);
  const tuned = diffFromDefaults(champion);
  console.log(`Changed from DEFAULT_PARAMS: ${Object.keys(tuned).length === 0 ? 'nothing' : JSON.stringify(tuned)}\n`);
  console.log('Ready to paste into src/server/bot/econ.ts. The live server only uses DEFAULT_PARAMS there; tuned-params.json only affects the arena and bot/live.ts.');
  console.log(asDeclaration(champion));
  const file = path.relative(process.cwd(), TUNED_PARAMS_FILE);
  if (dryRun) {
    console.log(`\nDry run: did not write ${file}.`);
  } else if (Object.keys(tuned).length === 0 && !fs.existsSync(TUNED_PARAMS_FILE)) {
    console.log(`\nNothing differs from DEFAULT_PARAMS, so no ${file} written.`);
  } else {
    fs.writeFileSync(TUNED_PARAMS_FILE, JSON.stringify(tuned, undefined, 2) + '\n');
    console.log(`\nSaved the knobs that differ from DEFAULT_PARAMS to ${file}.`);
  }
  if (failures.length > 0) {
    console.log(`\n${failures.length} game(s) failed (their deals were left out of each test's numbers):`);
    for (const f of failures) {
      console.log(`  ${f}`);
    }
    return 1;
  }
  return 0;
}

main().then((code) => {
  process.exitCode = code;
}, (e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 2;
});
