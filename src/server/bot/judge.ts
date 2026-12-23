import {CardName} from '@/common/cards/CardName';
import {sum} from '@/common/utils/utils';
import {DEFAULT_PARAMS, Params} from './econ';
import {Position} from './position';
import blindSpots from './blindspots.json';
import standard from './judge.json';

/* A table of numbers, row by row: base64 of little-endian 16-bit whole numbers, and what to multiply them by. */
type SavedTable = {unit: number, data: string};

/* The weights of one network. A card's fingerprint is its row in `mine`, `theirs` or `hand`. */
type SavedNetwork = {
  mine: SavedTable;
  theirs: SavedTable;
  hand: SavedTable;
  w1: SavedTable;
  b1: SavedTable;
  w2: SavedTable;
  b2: SavedTable;
  w3: SavedTable;
  b3: SavedTable;
};

/* A trained judge as bot/train.py saves it. */
export type SavedJudge = {
  /* The prices the positions it learned from were described with. */
  prices: Partial<Params>;
  /* Names of the numbers it reads, as `Position.names`. */
  numbers: ReadonlyArray<string>;
  /* The cards it knows, in the order of the rows of `mine`, `theirs` and `hand`. */
  cards: ReadonlyArray<string>;
  /* Size of a card's fingerprint. */
  print: number;
  hidden: ReadonlyArray<number>;
  marginScale: number;
  /* The average of each number in training and what to multiply it by: base64 of little-endian 32-bit floats. */
  mean: string;
  scale: string;
  /* The networks that vote. */
  members: ReadonlyArray<SavedNetwork>;
};

/*
 * What the networks miss about cards in play, in VP by card, with `BLIND_SPAN` generations to go.
 *
 * Some cards from the expansions do things that don't show in a position, and the networks met them in too few games to
 * find out. What they miss was measured by bot/teach.ts, by playing thousands of games to the end.
 */
export type BlindSpots = Readonly<Partial<Record<CardName, number>>>;

/* How a seat is expected to finish. */
export type Verdict = {
  /* Final VP minus the opponent's. */
  margin: number;
  /* Chance to win, 0 to 1. */
  win: number;
};

/* Farthest from its average, in standard deviations, that a number may count. The same limit as in training. */
const LIMIT = 6;

/* Generations left at which a blind spot counts in full. It counts for less as there is less game left to play. */
export const BLIND_SPAN = 10;

/* How much a VP more of margin adds to the log odds of winning while most of the game is still to come. */
const ODDS_PER_VP = 0.12;

/* The bytes in `packed`, at the start of a buffer of their own. */
function bytes(packed: string): ArrayBuffer {
  return new Uint8Array(Buffer.from(packed, 'base64')).buffer;
}

function table(saved: SavedTable): Float32Array {
  return Float32Array.from(new Int16Array(bytes(saved.data)), (x) => x * saved.unit);
}

/*
 * A small neural network with an opinion on a position.
 *
 * Every card has a learned fingerprint for each place it can be (in play on either side, or in hand). The network
 * mixes the fingerprints of all the cards present with the state of the game, so a card's worth depends on the company
 * it keeps.
 */
class Network {
  private readonly prints: ReadonlyArray<Float32Array>;
  private readonly layers: ReadonlyArray<{weights: Float32Array, bias: Float32Array}>;

  constructor(saved: SavedNetwork, private readonly print: number) {
    this.prints = [table(saved.mine), table(saved.theirs), table(saved.hand)];
    this.layers = [
      {weights: table(saved.w1), bias: table(saved.b1)},
      {weights: table(saved.w2), bias: table(saved.b2)},
      {weights: table(saved.w3), bias: table(saved.b3)},
    ];
  }

  /* Scores a position given its scaled `numbers` and, for each place, the rows of the cards there. */
  public score(numbers: Float32Array, cards: ReadonlyArray<ReadonlyArray<number>>): Float32Array {
    const size = this.print;
    let values = new Float32Array(numbers.length + cards.length * size);
    values.set(numbers);
    cards.forEach((rows, k) => {
      const at = numbers.length + k * size;
      const prints = this.prints[k];
      for (const row of rows) {
        for (let j = 0; j < size; j++) {
          values[at + j] += prints[row * size + j];
        }
      }
    });
    this.layers.forEach(({weights, bias}, i) => {
      values = Network.layer(values, weights, bias, i < this.layers.length - 1);
    });
    return values;
  }

  private static layer(input: Float32Array, weights: Float32Array, bias: Float32Array, rectified: boolean): Float32Array<ArrayBuffer> {
    const output = Float32Array.from(bias);
    const size = output.length;
    for (let i = 0; i < input.length; i++) {
      const value = input[i];
      if (value === 0) {
        continue;
      }
      for (let j = 0, k = i * size; j < size; j++, k++) {
        output[j] += value * weights[k];
      }
    }
    if (rectified) {
      for (let j = 0; j < size; j++) {
        output[j] = Math.max(0, output[j]);
      }
    }
    return output;
  }
}

/*
 * A learned sense of who is winning a two-player game, and by how much.
 *
 * It was trained on positions from the bot's own games and how those games ended. It is several networks that were
 * trained separately, and says what they think on average.
 */
export class Judge {
  /* The prices to describe a position with before asking about it. */
  public readonly prices: Params;
  private readonly index: ReadonlyMap<string, number>;
  private readonly mean: Float32Array;
  private readonly scale: Float32Array;
  private readonly networks: ReadonlyArray<Network>;
  /* Where the numbers of a position say how many generations are left. */
  private readonly clock: number;

  private static trained: Judge | undefined;

  /* The judge the bot plays with. */
  public static standard(): Judge {
    this.trained ??= new Judge(standard, blindSpots);
    return this.trained;
  }

  /* The names of the cards it knows. */
  public get cards(): ReadonlyArray<string> {
    return this.saved.cards;
  }

  constructor(private readonly saved: SavedJudge, private readonly blindSpots: BlindSpots = {}) {
    this.prices = {...DEFAULT_PARAMS, ...saved.prices};
    this.index = new Map(saved.cards.map((name, i) => [name, i]));
    this.mean = new Float32Array(bytes(saved.mean));
    this.scale = new Float32Array(bytes(saved.scale));
    this.networks = saved.members.map((m) => new Network(m, saved.print));
    this.clock = saved.numbers.indexOf('generations left');
  }

  /* Judges `position` for the seat it is seen from. Throws if the judge was trained on another kind of position. */
  public assess(position: Pick<Position, 'names' | 'numbers' | 'mine' | 'theirs' | 'hand'>): Verdict {
    const {numbers, marginScale} = this.saved;
    if (position.names.length !== numbers.length || position.names.some((name, i) => name !== numbers[i])) {
      throw new Error('This judge was trained on another kind of position. Train it again with bot/train.py.');
    }
    const scaled = Float32Array.from(position.numbers, (value, i) =>
      Math.max(-LIMIT, Math.min(LIMIT, (value - this.mean[i]) * this.scale[i])));
    const cards = [position.mine, position.theirs, position.hand].map((names) => this.rows(names));
    const missed = this.missed(position);
    let margin = missed;
    let win = 0;
    for (const network of this.networks) {
      const [m, w] = network.score(scaled, cards);
      margin += m * marginScale / this.networks.length;
      win += 1 / (1 + Math.exp(-w - missed * ODDS_PER_VP)) / this.networks.length;
    }
    return {margin, win};
  }

  /* VP the networks are known to miss about the cards in play in `position`. */
  private missed({numbers, mine, theirs}: Pick<Position, 'numbers' | 'mine' | 'theirs'>): number {
    const [ours, others] = [mine, theirs].map((cards) => sum(cards.map((name) => this.blindSpots[name] ?? 0)));
    return (ours - others) * (numbers[this.clock] ?? 0) / BLIND_SPAN;
  }

  /* The rows of the cards in `names`. Cards the judge never met are left out. */
  private rows(names: ReadonlyArray<CardName>): Array<number> {
    return names.map((name) => this.index.get(name)).filter((row) => row !== undefined);
  }
}
