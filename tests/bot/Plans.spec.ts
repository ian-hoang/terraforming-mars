import {expect} from 'chai';
import {Tag} from '@/common/cards/Tag';
import {DEFAULT_PARAMS, tagLesson} from '@/server/bot/econ';
import {PLAN_NAMES, Playbook} from '@/server/bot/plans';
import {Policy, SmartPolicy} from '@/server/bot/policy';

describe('Plans', () => {
  it('tilts prices and leaves the originals alone', () => {
    const before = JSON.stringify(DEFAULT_PARAMS);
    const greenery = Playbook.tilted(DEFAULT_PARAMS, 'greenery');

    expect(greenery.plantProduction).greaterThan(DEFAULT_PARAMS.plantProduction);
    expect(greenery.lessons[tagLesson(Tag.PLANT, 'worth')]?.early).greaterThan(0);
    expect(greenery.discount).eq(DEFAULT_PARAMS.discount);
    expect(JSON.stringify(DEFAULT_PARAMS)).eq(before);
  });

  it('adds to what experience already says about a tag', () => {
    const name = tagLesson(Tag.PLANT, 'worth');
    const params = {...DEFAULT_PARAMS, lessons: {[name]: {early: 5, late: 1}}};
    const lesson = Playbook.tilted(params, 'greenery').lessons[name];

    expect(lesson?.early).greaterThan(5);
    expect(lesson?.late).eq(1);
  });

  it('has a policy for every plan, and plays the balanced one as usual', () => {
    const base = new SmartPolicy();
    const playbook = new Playbook(base);

    expect(playbook.policy('balanced')).eq(base);
    expect(new Set(PLAN_NAMES.map((plan) => playbook.policy(plan))).size).eq(PLAN_NAMES.length);
    expect(playbook.policy('engine')).eq(playbook.policy('engine'));
  });

  it('plays every plan alike with a policy that has no prices', () => {
    const plain: Policy = {name: 'plain', respond: () => []};
    expect(new Playbook(plain).policy('race')).eq(plain);
  });
});
