import {expect} from 'chai';
import {Contest} from '@/server/bot/contest';

const PRIOR = {handicap: 1, spread: 2, noise: 2};

/* A contest that has seen `worlds`: the results of every candidate in each. */
function contest(worlds: ReadonlyArray<ReadonlyArray<number | undefined>>, giveUp = 0): Contest {
  const result = new Contest(worlds[0].map(() => PRIOR), giveUp);
  worlds.forEach((results) => result.add(results));
  return result;
}

describe('Contest', () => {
  it('keeps the bot\'s own choice when it knows nothing', () => {
    expect(new Contest([PRIOR, PRIOR, PRIOR], 1).winner()).eq(0);
  });

  for (const run of [
    {name: 'a clear and steady lead', worlds: [[0, 4], [10, 14.5], [-5, -1.5], [3, 7]], expected: 1},
    {name: 'a small lead in one world', worlds: [[0, 0.9]], expected: 0},
    {name: 'a lead that comes and goes', worlds: [[0, 9], [0, -8], [0, 7], [0, -6]], expected: 0},
    {name: 'a steady deficit', worlds: [[0, -2], [5, 3], [1, -1]], expected: 0},
    {name: 'the better of two leads', worlds: [[0, 2, 5], [0, 2.5, 4.5], [0, 1.5, 5.5]], expected: 2},
  ] as const) {
    it('weighs ' + run.name, () => {
      expect(contest(run.worlds).winner()).eq(run.expected);
    });
  }

  it('trusts a lead more the more worlds it comes from', () => {
    const few = contest([[0, 3], [0, 3]]).lead(1);
    const many = contest(Array.from({length: 20}, () => [0, 3])).lead(1);

    expect(few.mean).lessThan(many.mean);
    expect(many.mean).lessThan(3);
    expect(few.doubt).greaterThan(many.doubt);
  });

  it('gives up on what trails, and settles once one candidate is left', () => {
    const running = contest([[0, -9, 1], [0, -10, -1]], 1);
    expect(running.live).deep.eq([0, 2]);
    expect(running.settled).is.false;

    for (let i = 0; i < 10; i++) {
      running.add([0, undefined, 6]);
    }

    expect(running.settled).is.true;
    expect(running.winner()).eq(2);
  });

  it('leaves out a candidate the game rejects', () => {
    const running = contest([[0, undefined, 3], [0, undefined, 3]]);
    expect(running.live).deep.eq([0, 2]);
    expect(running.winner()).eq(2);
  });

  it('measures against the next candidate when the game rejects the bot\'s own choice', () => {
    const running = contest([[undefined, 5, 1], [undefined, 6, 3]]);
    expect(running.live).deep.eq([1, 2]);
    expect(running.winner()).eq(1);
  });
});
