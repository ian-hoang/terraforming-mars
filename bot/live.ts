/*
 * Puts the bot in a seat of a real game on a running server, so you can play against it in the browser.
 *
 *   1. Start the server (npm start) and create a game at http://localhost:8080 with 2 players, e.g. "You" and "Bot".
 *   2. Copy the Bot player's link from the game page.
 *   3. npx tsx bot/live.ts "<the bot's link>"
 *
 * Options: --server http://localhost:8080   --delay 700 (ms between moves, so you can follow)
 *          --explain  print the bot's full reasoning, including the cards in its hand it considered.
 *                     That's hidden information, so only use it when you're not playing for real.
 *          --quiet    print nothing but the result
 *          --params vpEarly=5,...  (same knobs as the arena)
 */
import {PlayerViewModel} from '@/common/models/PlayerModel';
import {WaitingForModel} from '@/common/models/WaitingForModel';
import {InputResponse} from '@/common/inputs/InputResponse';
import {PlayerInputModel} from '@/common/models/PlayerInputModel';
import {Phase} from '@/common/Phase';
import {SmartPolicy} from '@/server/bot/policy';
import {Econ} from '@/server/bot/econ';
import {loadParams} from './params';
import {titleText} from '@/server/bot/text';

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

function parsePlayerId(raw: string | undefined): string {
  if (raw === undefined) {
    console.error('Usage: npx tsx bot/live.ts "<bot player link or id>" [--server http://localhost:8080]');
    process.exit(1);
  }
  const fromUrl = /[?&]id=([^&]+)/.exec(raw);
  const id = fromUrl?.[1] ?? raw;
  if (!id.startsWith('p')) {
    console.error(`"${raw}" doesn't look like a player link (player ids start with "p"). Use the bot's link, not the spectator link.`);
    process.exit(1);
  }
  return id;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`${res.status} ${res.statusText} from ${url}: ${await res.text()}`);
  }
  return await res.json() as T;
}

async function main() {
  const server = (arg('server', 'http://localhost:8080') ?? '').replace(/\/$/, '');
  const id = parsePlayerId(process.argv[2]?.startsWith('--') ? undefined : process.argv[2]);
  const delay = Number(arg('delay', '700'));
  const quiet = process.argv.includes('--quiet');
  const explain = process.argv.includes('--explain');
  const params = loadParams(arg('params'));
  const policy = new SmartPolicy(params, 'bot');

  let view = await getJson<PlayerViewModel>(`${server}/api/player?id=${id}`);
  console.log(`Bot is playing as ${view.thisPlayer.name} (${view.color}) in "${view.game.name}". Ctrl+C to stop.`);

  for (;;) {
    view = await getJson<PlayerViewModel>(`${server}/api/player?id=${id}`);
    if (view.game.phase === Phase.END) {
      console.log('\nGame over:');
      for (const p of [...view.players].sort((a, b) => b.victoryPointsBreakdown.total - a.victoryPointsBreakdown.total)) {
        console.log(`  ${p.name.padEnd(12)} ${p.victoryPointsBreakdown.total} VP`);
      }
      return;
    }
    // Optional inputs (like re-picking a drafted card) just mean "waiting on the others".
    if (view.waitingFor === undefined || view.waitingFor.optional === true) {
      await waitForTurn(server, id, view);
      continue;
    }
    const answers = policy.respond(view);
    if (!quiet) {
      narrate(policy, view, answers[0], explain);
    }
    const ok = await submit(server, id, view, answers);
    if (!ok) {
      console.error('The server rejected every answer the bot had. Retrying in 5s (or play the bot\'s move yourself from its link).');
      await sleep(5000);
    }
    await sleep(delay);
  }
}

/* Waits until it's the bot's move (or the game changed). */
async function waitForTurn(server: string, id: string, view: PlayerViewModel) {
  for (;;) {
    await sleep(1000);
    const w = await getJson<WaitingForModel>(
      `${server}/api/waitingfor?id=${id}&gameAge=${view.game.gameAge}&undoCount=${view.game.undoCount}`);
    if (w.result !== 'WAIT') {
      return;
    }
  }
}

async function submit(server: string, id: string, view: PlayerViewModel, answers: ReadonlyArray<InputResponse>): Promise<boolean> {
  for (const answer of answers) {
    const res = await fetch(`${server}/player/input?id=${id}`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({...answer, requestId: view.requestId}),
    });
    if (res.ok) {
      return true;
    }
    const text = await res.text();
    console.warn(`  (server said no: ${text.slice(0, 160)}; trying the next option)`);
  }
  return false;
}

/*
 * Prints what the bot does, so you can learn from (or laugh at) it.
 *
 * Without `explain`, only shows what you'd see on the board anyway: no cards it kept, drafted or skipped.
 */
function narrate(policy: SmartPolicy, view: PlayerViewModel, choice: InputResponse | undefined, explain: boolean) {
  const input = view.waitingFor!;
  const title = titleText(input.title);
  if (input.type === 'or' && /action/.test(title)) {
    const econ = new Econ(view, policy.params);
    const moves = policy.explain(view);
    const me = view.thisPlayer;
    console.log(`\nGen ${view.game.generation} | ${me.megacredits} M€ (+${me.megacreditProduction}) | ~${econ.gensLeft.toFixed(1)} generations left, 1 VP ≈ ${econ.vp().toFixed(1)} M€`);
    const shown = explain ? moves.slice(0, 3) : moves.slice(0, 1);
    for (const m of shown) {
      console.log(`  ${m === moves[0] ? '→' : ' '} ${m.label.padEnd(40)} ${m.value >= 0 ? '+' : ''}${m.value.toFixed(1)}`);
    }
    return;
  }
  const secret = input.type === 'initialCards' || (input.type === 'card' && /keep|buy/i.test(title));
  if (secret && !explain) {
    const count = choice?.type === 'card' ? `${choice.cards.length} card(s)` : 'its opening hand';
    console.log(`  ${title.trim() || 'Opening setup'}  →  (picked ${count}, hidden)`);
    return;
  }
  const picked = choice === undefined ? '' : describe(input, choice);
  console.log(`  ${title}${picked ? `  →  ${picked}` : ''}`);
}

/* A short human description of an answer. */
function describe(input: PlayerInputModel, answer: InputResponse): string {
  switch (answer.type) {
  case 'card':
    return answer.cards.length === 0 ? '(none)' : answer.cards.join(', ');
  case 'initialCards':
    return answer.responses.map((r) => describe(input, r)).join(' | ');
  case 'space':
    return `space ${answer.spaceId}`;
  case 'player':
    return answer.player;
  case 'amount':
    return String(answer.amount);
  case 'or': {
    const option = input.type === 'or' ? input.options[answer.index] : undefined;
    const sub = option === undefined ? '' : describe(option, answer.response);
    return [option === undefined ? '' : titleText(option.title), sub].filter((x) => x).join(': ');
  }
  case 'projectCard':
    return answer.card;
  case 'resources':
    return Object.entries(answer.units).filter(([, n]) => n > 0).map(([r, n]) => `${n} ${r}`).join(', ');
  case 'resource':
    return answer.resource;
  case 'colony':
    return answer.colonyName;
  default:
    return '';
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
