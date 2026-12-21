import {PublicPlayerModel} from '@/common/models/PlayerModel';
import {TurmoilModel} from '@/common/models/TurmoilModel';
import {PartyName} from '@/common/turmoil/PartyName';
import {Agenda, BonusId, PolicyId} from '@/common/turmoil/Types';
import {Tag} from '@/common/cards/Tag';
import {CardName} from '@/common/cards/CardName';
import {SpaceType} from '@/common/boards/SpaceType';
import {Econ} from './econ';

/* One party's delegates, counted per color ('neutral' included), and its leader. */
type PartyState = {
  readonly name: PartyName;
  readonly counts: ReadonlyMap<string, number>;
  readonly leader: string | undefined;
};

/* The part of the Turmoil board that delegates change: every party, and which one is dominant. */
type Board = {
  readonly parties: ReadonlyArray<PartyState>;
  readonly dominant: PartyName;
};

/* M€ a delegate costs from the reserve once the free lobby delegate is used. */
const PAID_DELEGATE = 5;
/* The most delegates the bot plans to send to one party in a row. */
const MAX_PLAN = 3;

/* The agenda of each party, as the view names it. */
function agendaOf(turmoil: TurmoilModel, party: PartyName): Agenda | undefined {
  const a = turmoil.politicalAgendas;
  if (a === undefined) {
    return undefined;
  }
  switch (party) {
  case PartyName.MARS: return a.marsFirst;
  case PartyName.SCIENTISTS: return a.scientists;
  case PartyName.UNITY: return a.unity;
  case PartyName.GREENS: return a.greens;
  case PartyName.REDS: return a.reds;
  case PartyName.KELVINISTS: return a.kelvinists;
  }
}

/* The ruling party's policy id, or undefined when Turmoil is off. */
export function rulingPolicy(turmoil: TurmoilModel | undefined): PolicyId | undefined {
  if (turmoil?.ruling === undefined) {
    return undefined;
  }
  return agendaOf(turmoil, turmoil.ruling)?.policyId;
}

/* Adds one delegate of `color` to a party, following the server's leader and dominance rules. */
function send(board: Board, color: string, party: PartyName): Board {
  const parties = board.parties.map((p) => {
    if (p.name !== party) {
      return p;
    }
    const counts = new Map(p.counts);
    const mine = (counts.get(color) ?? 0) + 1;
    counts.set(color, mine);
    // The leader keeps the seat on a tie; only the sender can have gone past them.
    const leader = p.leader === undefined || mine > (counts.get(p.leader) ?? 0) ? color : p.leader;
    return {name: p.name, counts, leader};
  });
  const size = (name: PartyName) => sizeOf(parties.find((p) => p.name === name));
  const dominant = size(party) > size(board.dominant) ? party : board.dominant;
  return {parties, dominant};
}

/* Takes one delegate of `color` out of a party. The new leader or dominant party is the server's next in line. */
function remove(board: Board, color: string, party: PartyName, me: string): Board {
  const parties = board.parties.map((p) => {
    if (p.name !== party) {
      return p;
    }
    const counts = new Map(p.counts);
    const left = (counts.get(color) ?? 0) - 1;
    if (left > 0) {
      counts.set(color, left);
    } else {
      counts.delete(color);
    }
    let leader = p.leader;
    const max = Math.max(0, ...counts.values());
    if (counts.size === 0) {
      leader = undefined;
    } else if (leader === undefined || (counts.get(leader) ?? 0) !== max) {
      // The acting player is checked first, then the others, then neutral.
      const order = [me, ...[...counts.keys()].filter((c) => c !== me && c !== 'neutral'), 'neutral'];
      leader = order.find((c) => counts.get(c) === max);
    }
    return {name: p.name, counts, leader};
  });
  const sizes = parties.map(sizeOf);
  const max = Math.max(...sizes);
  const at = parties.findIndex((p) => p.name === board.dominant);
  let dominant = board.dominant;
  if (sizes[at] !== max) {
    // The server walks the parties from the dominant one backwards, wrapping around.
    for (let k = 1; k < parties.length; k++) {
      const i = (at - k + parties.length) % parties.length;
      if (sizes[i] === max) {
        dominant = parties[i].name;
        break;
      }
    }
  }
  return {parties, dominant};
}

function sizeOf(p: PartyState | undefined): number {
  let n = 0;
  for (const c of p?.counts.values() ?? []) {
    n += c;
  }
  return n;
}

/*
 * The Turmoil board as the bot sees it, and what sending delegates is worth.
 *
 * Values are in M€ from the bot's side: what it gains, minus what its opponents gain (scaled by `Econ.attack`).
 * A delegate is worth what it changes at the end of the generation (the party that rules next, its leader who
 * becomes chairman for 1 TR, the ruling bonus and policy), influence for the current global event, and party
 * leaderships that score 1 VP if they last to the end of the game. When an opponent who hasn't passed could still
 * answer with a delegate of its own, the board is judged after its best single answer.
 */
export class Politics {
  private readonly turmoil: TurmoilModel;
  private readonly me: string;
  private readonly opponent: PublicPlayerModel | undefined;
  private readonly board: Board;
  /* Value of each party ruling next generation: ruling bonus and policy, the bot's share minus the opponents'. */
  private readonly rulingValue = new Map<PartyName, number>();
  /* Chance that the game doesn't end this generation, so a turmoil phase follows. */
  private readonly notLast: number;
  /* What the chairman's TR is worth, gained at the end of this generation. */
  private readonly chairTr: number;
  private readonly vpValue: number;
  private readonly attack: number;
  /* What the opponent's answer costs it, from the bot's side; undefined when it can't answer. */
  private readonly reply: number | undefined;

  constructor(private readonly econ: Econ, turmoil: TurmoilModel) {
    this.turmoil = turmoil;
    this.me = econ.me.color;
    this.opponent = econ.opponents.length === 1 ? econ.opponents[0] : undefined;
    this.board = {
      parties: turmoil.parties.map((p) => ({
        name: p.name,
        counts: new Map(p.delegates.map((d) => [d.color, d.number])),
        leader: p.partyLeader,
      })),
      dominant: turmoil.dominant ?? turmoil.parties[0].name,
    };
    this.notLast = 1 - econ.lastGenerationChance;
    this.chairTr = econ.tr(Math.max(0, econ.gensLeft - 1));
    this.vpValue = econ.vp();
    this.attack = econ.attack();
    this.reply = this.replyCost();
    for (const p of turmoil.parties) {
      this.rulingValue.set(p.name, this.partyRuleValue(p.name));
    }
  }

  /* Delegates `color` can still send: its reserve, plus the free lobby delegate if unused. */
  private available(color: string): number {
    const reserve = this.turmoil.reserve.find((r) => r.color === color)?.number ?? 0;
    const lobby: ReadonlyArray<string> = this.turmoil.lobby;
    return reserve + (lobby.includes(color) ? 1 : 0);
  }

  /*
   * What it costs the opponent, from the bot's side, to answer with one more delegate this generation: nothing for
   * its free lobby delegate, 5 M€ for a paid one. Undefined when it has passed or can't send one.
   */
  private replyCost(): number | undefined {
    const opp = this.opponent;
    if (opp === undefined || this.econ.view.game.passedPlayers.includes(opp.color) || this.available(opp.color) === 0) {
      return undefined;
    }
    if (this.turmoil.lobby.includes(opp.color)) {
      return 0;
    }
    return opp.megacredits >= PAID_DELEGATE ? PAID_DELEGATE * this.econ.moneyWeight() * this.attack : undefined;
  }

  /* +1 for the bot, minus the attack weight for an opponent, 0 for neutral or nobody. */
  private side(color: string | undefined): number {
    if (color === this.me) {
      return 1;
    }
    return color === undefined || color === 'neutral' ? 0 : -this.attack;
  }

  /* Value to a player of a party's ruling bonus and its policy over the next generation, in M€. */
  private agendaFor(p: PublicPlayerModel, party: PartyName): number {
    const agenda = agendaOf(this.turmoil, party);
    if (agenda === undefined) {
      return 0;
    }
    return this.bonusFor(p, agenda.bonusId) + this.policyFor(p, agenda.policyId);
  }

  /* M€ (or the M€ worth of TR or heat) a ruling bonus pays this player when its party takes power. */
  private bonusFor(p: PublicPlayerModel, id: BonusId): number {
    const tags = (...list: Array<Tag>) => list.reduce((acc, t) => acc + (p.tags[t] ?? 0), 0);
    const spaces = this.econ.view.game.spaces.filter((s) => s.color === p.color && s.tileType !== undefined && s.spaceType !== SpaceType.COLONY);
    switch (id) {
    case 'mb01': return tags(Tag.BUILDING);
    case 'mb02': return spaces.length;
    case 'sb01': return tags(Tag.SCIENCE);
    case 'sb02': return Math.floor(p.cardsInHandNbr / 3);
    case 'ub01': return tags(Tag.VENUS, Tag.EARTH, Tag.JOVIAN);
    case 'ub02': return tags(Tag.SPACE);
    case 'gb01': return tags(Tag.PLANT, Tag.MICROBE, Tag.ANIMAL);
    case 'gb02': return 2 * spaces.filter((s) => this.econ.board.isGreenery(s)).length;
    case 'kb01': return p.heatProduction;
    case 'kb02': return p.heatProduction * this.econ.unit('heat');
    case 'rb01': return this.trSwing(p, 'lowest', 1);
    case 'rb02': return this.trSwing(p, 'highest', -1);
    default: return 0;
    }
  }

  /* TR a Reds bonus moves for this player (`steps` when it has the lowest or highest TR, ties included). */
  private trSwing(p: PublicPlayerModel, which: 'lowest' | 'highest', steps: number): number {
    const trs = this.econ.view.players.map((x) => x.terraformRating);
    const target = which === 'lowest' ? Math.min(...trs) : Math.max(...trs);
    return p.terraformRating === target ? steps * this.chairTr : 0;
  }

  /* Rough value of a party's standard policy to this player over one generation. */
  private policyFor(p: PublicPlayerModel, id: PolicyId): number {
    const e = this.econ;
    const greeneries = p.plantProduction / 8 + 0.3;
    switch (id) {
    case 'mp01': return (greeneries + 0.6) * e.unit('steel');
    case 'gp01': return 4 * greeneries;
    case 'up01': return 0.8 * (p.titanium + p.titaniumProduction);
    case 'rp01': return p.tableau.some((c) => c.name === CardName.ZAN) ? 0 : -3 * e.moneyWeight() * e.rate / Math.max(1, e.view.players.length);
    default: return 0;
    }
  }

  /* Value of `party` ruling next generation: its agenda for me minus its agenda for my opponents. */
  private partyRuleValue(party: PartyName): number {
    let v = this.agendaFor(this.econ.me, party);
    for (const o of this.econ.opponents) {
      v -= this.attack * this.agendaFor(o, party);
    }
    return v;
  }

  /* Influence a player gets from the dominant party: 1 for leading it, 1 for another delegate there. */
  private influence(board: Board, color: string): number {
    const d = board.parties.find((p) => p.name === board.dominant);
    if (d === undefined) {
      return 0;
    }
    const lead = d.leader === color ? 1 : 0;
    return lead + ((d.counts.get(color) ?? 0) - lead > 0 ? 1 : 0);
  }

  /* Value of a board as it stands when the generation ends. */
  private score(board: Board): number {
    const d = board.parties.find((p) => p.name === board.dominant);
    let v = 0;
    if (d !== undefined) {
      v += this.notLast * (this.side(d.leader) * this.chairTr + (this.rulingValue.get(d.name) ?? 0));
    }
    if (this.turmoil.current !== undefined) {
      v += this.notLast * this.econ.params.influenceValue * (this.influence(board, this.me) +
        this.econ.opponents.reduce((acc, o) => acc - this.attack * this.influence(board, o.color), 0));
    }
    // Leaders of the other parties score 1 VP each if they still lead when the game ends.
    const last = this.econ.lastGenerationChance;
    const lasting = last + this.notLast * Math.pow(0.5, Math.max(1, this.econ.gensLeft));
    for (const p of board.parties) {
      const w = p === d ? last : lasting;
      v += w * this.vpValue * this.side(p.leader);
    }
    return v;
  }

  /* Value of a board after the opponent's best answer with one delegate, when it can still send one. */
  private settled(board: Board): number {
    const opp = this.opponent;
    let best = this.score(board);
    if (opp === undefined || this.reply === undefined) {
      return best;
    }
    for (const p of board.parties) {
      best = Math.min(best, this.score(send(board, opp.color, p.name)) + this.reply);
    }
    return best;
  }

  /*
   * Net value of sending delegates to `party`, starting with one that costs `firstCost` M€.
   *
   * The bot may follow up with paid delegates to the same party; the value is that of the best such plan, so a
   * first delegate that only pays off with a second one is still worth sending.
   */
  public sendValue(party: PartyName, firstCost: number): number {
    const mw = this.econ.moneyWeight();
    const before = this.settled(this.board);
    const cash = this.econ.me.megacredits - firstCost;
    const most = Math.min(MAX_PLAN, this.available(this.me), 1 + Math.floor(Math.max(0, cash) / PAID_DELEGATE));
    let board = this.board;
    let best = -Infinity;
    for (let k = 1; k <= most; k++) {
      board = send(board, this.me, party);
      const cost = (firstCost + PAID_DELEGATE * (k - 1)) * mw;
      best = Math.max(best, this.settled(board) - before - cost);
    }
    return best;
  }

  /* Value of sending `count` free delegates to `party`, for delegates a card or colony hands out. */
  public freeSendValue(party: PartyName, count = 1): number {
    let board = this.board;
    for (let k = 0; k < count; k++) {
      board = send(board, this.me, party);
    }
    return this.settled(board) - this.settled(this.board);
  }

  /* Value of swapping a delegate of `color` in `party` for one of the bot's. */
  public replaceValue(party: PartyName, color: string): number {
    const board = send(remove(this.board, color, party, this.me), this.me, party);
    return this.settled(board) - this.settled(this.board);
  }

  /* Value of taking a delegate of `color` out of `party`. */
  public removeValue(party: PartyName, color: string): number {
    return this.settled(remove(this.board, color, party, this.me)) - this.settled(this.board);
  }

  /* Best value of sending one free delegate anywhere, for cards that hand delegates out. */
  public bestFreeSend(count = 1): number {
    if (this.available(this.me) === 0) {
      return 0;
    }
    return Math.max(0, ...this.board.parties.map((p) => this.freeSendValue(p.name, count)));
  }
}
