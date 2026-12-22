import {WorldResults} from './simulator';

/* What to expect of the candidates for one kind of decision before simulating them. All in VP. */
export type Prior = {
  /* How much worse than the first candidate, the bot's own choice, another one tends to be. */
  handicap: number;
  /* How much that differs from one to the next, as a standard deviation. */
  spread: number;
  /* How much one candidate's lead over another differs from world to world, as a standard deviation. */
  noise: number;
};

/* What is known of a candidate's lead over the first one, in VP. */
export type Lead = {
  mean: number;
  /* Standard deviation of what the lead may really be. */
  doubt: number;
};

/* Worlds' worth of trust in the noise expected beforehand, against the noise seen. */
const NOISE_TRUST = 4;

/*
 * A comparison of the candidates for one decision, world by world.
 *
 * A few simulations say little, so each candidate starts from what is usual: the bot's own choice, number 0, tends to
 * be the best. Results move that estimate the more, the more worlds they come from and the less they differ.
 */
export class Contest {
  /* The candidates still in the running. The first one always is, unless the game rejects it. */
  public live: ReadonlyArray<number>;
  /* leads[c]: what candidate c scored more than the reference, in each world it was played in. */
  private readonly leads: ReadonlyArray<Array<number>>;
  /* The candidate the others are measured against. */
  private reference = 0;
  private worlds = 0;

  /* `giveUp` is by how many standard deviations of doubt a candidate must trail the best to be dropped. 0 for never. */
  constructor(private readonly count: number, private readonly prior: Prior, private readonly giveUp: number) {
    this.live = Array.from({length: count}, (_, c) => c);
    this.leads = this.live.map(() => []);
  }

  /* Takes in one world's results. */
  public add(results: WorldResults): void {
    const accepted = this.live.filter((c) => results[c] !== undefined);
    if (accepted.length > 0 && !accepted.includes(this.reference)) {
      // The game rejects the bot's own choice. Measure the rest against the next one from here on.
      this.reference = accepted[0];
      this.leads.forEach((l) => l.splice(0));
      this.worlds = 0;
    }
    this.live = accepted;
    const base = results[this.reference] ?? 0;
    for (const c of accepted) {
      this.leads[c].push((results[c] ?? 0) - base);
    }
    this.worlds++;
    this.live = this.contenders();
  }

  /* True when more worlds won't change the outcome. */
  public get settled(): boolean {
    return this.live.length < 2;
  }

  /* What is known so far of the lead of candidate `c` over the first one. */
  public lead(c: number): Lead {
    if (c === this.reference) {
      return {mean: 0, doubt: 0};
    }
    const {handicap, spread, noise} = this.prior;
    const leads = this.leads[c];
    const n = leads.length;
    const mean = n === 0 ? 0 : leads.reduce((acc, x) => acc + x, 0) / n;
    const squares = leads.reduce((acc, x) => acc + (x - mean) ** 2, 0);
    const variance = (NOISE_TRUST * noise ** 2 + squares) / (NOISE_TRUST + Math.max(0, n - 1));
    const before = 1 / spread ** 2;
    const seen = n / variance;
    return {mean: (seen * mean - before * handicap) / (seen + before), doubt: Math.sqrt(1 / (seen + before))};
  }

  /* The candidate to play: the one with the best lead still in the running. */
  public winner(): number {
    if (this.live.length === 0) {
      return this.reference;
    }
    return this.live.reduce((a, b) => this.lead(b).mean > this.lead(a).mean ? b : a);
  }

  /* The candidates worth more worlds: those that may still turn out better than the one that is best now. */
  private contenders(): Array<number> {
    if (this.giveUp <= 0 || this.worlds < 2) {
      return [...this.live];
    }
    const best = this.winner();
    const lead = this.lead(best);
    const kept = this.live.filter((c) => {
      const other = this.lead(c);
      return c === best || other.mean + this.giveUp * Math.max(other.doubt, c === this.reference ? lead.doubt : 0) > lead.mean;
    });
    // The rest are measured against the reference, so it plays on as long as there is anything to compare.
    return kept.length > 1 && !kept.includes(this.reference) ? [this.reference, ...kept] : kept;
  }

  /* How many candidates there were to begin with. */
  public get size(): number {
    return this.count;
  }
}
