import {Tag} from '@/common/cards/Tag';
import {Knob, Lesson, Params, tagLesson} from './econ';
import {Policy, SmartPolicy} from './policy';

/* What a plan makes the bot value more or less than it usually would. */
type Tilt = {
  /* Multipliers on the bot's knobs. */
  times?: Partial<Record<Knob, number>>;
  /* Amounts added to the bot's knobs. */
  plus?: Partial<Record<Knob, number>>;
  /* M€ a played tag is worth on top of its usual value. */
  tags?: Partial<Record<Tag, number>>;
};

/* A goal to play toward, with the tilt that gets the bot there. */
type Plan = {
  /* The goal in words, for people. */
  goal: string;
  tilt: Tilt;
};

export const PLANS = {
  balanced: {
    goal: 'Take the best value on offer',
    tilt: {},
  },
  race: {
    goal: 'Terraform fast and end the game before their engine pays off',
    tilt: {times: {vpEarly: 1.3, cardDraw: 0.85}, plus: {clockShift: -0.5}},
  },
  engine: {
    goal: 'Build income and draw cards now, score later',
    tilt: {times: {vpEarly: 0.7, megacreditProduction: 1.12, cardDraw: 1.2}, plus: {discount: 0.015, clockShift: 0.5}},
  },
  greenery: {
    goal: 'Grow plants and surround my cities with greeneries',
    tilt: {times: {plantProduction: 1.3, plantWorth: 1.1, cityFill: 1.5}, tags: {[Tag.PLANT]: 2, [Tag.CITY]: 2}},
  },
  points: {
    goal: 'Collect cards that score at the end',
    tilt: {times: {tagWeight: 1.2}, tags: {[Tag.JOVIAN]: 2.5, [Tag.ANIMAL]: 2.5, [Tag.MICROBE]: 1}},
  },
  space: {
    goal: 'Run a space program on titanium',
    tilt: {times: {titaniumProduction: 1.3, titaniumRate: 1.1}, tags: {[Tag.SPACE]: 1.5, [Tag.JOVIAN]: 1, [Tag.EARTH]: 1}},
  },
  industry: {
    goal: 'Build on steel, and heat Mars with energy',
    tilt: {times: {steelProduction: 1.3, steelRate: 1.1, energyProduction: 1.2, heatProduction: 1.2}, tags: {[Tag.BUILDING]: 1.5, [Tag.POWER]: 1}},
  },
  science: {
    goal: 'Collect science tags for the cards that need them',
    tilt: {times: {cardDraw: 1.15, tagWeight: 1.3}, tags: {[Tag.SCIENCE]: 3}},
  },
  milestones: {
    goal: 'Get to the milestones first',
    tilt: {times: {milestoneWorth: 1.25}, plus: {milestoneStep: 0.6}},
  },
  awards: {
    goal: 'Fund and win the awards',
    tilt: {times: {awardWorth: 1.25}, plus: {awardHorizon: 2, awardEarly: 0.2}},
  },
  deny: {
    goal: 'Hold the opponent back',
    tilt: {times: {attackFactor: 1.4, denial: 1.6}},
  },
} as const satisfies Record<string, Plan>;

export type PlanName = keyof typeof PLANS;

export const PLAN_NAMES = Object.keys(PLANS) as ReadonlyArray<PlanName>;

/* The policies that play toward each plan, all of them tilts of one policy. */
export class Playbook {
  private readonly policies = new Map<PlanName, Policy>();

  constructor(public readonly base: Policy) {}

  /* The policy that plays toward `plan`. A base policy without prices to tilt plays every plan the same way. */
  public policy(plan: PlanName): Policy {
    if (plan === 'balanced' || !(this.base instanceof SmartPolicy)) {
      return this.base;
    }
    let policy = this.policies.get(plan);
    if (policy === undefined) {
      policy = new SmartPolicy(Playbook.tilted(this.base.params, plan), `${this.base.name}-${plan}`);
      this.policies.set(plan, policy);
    }
    return policy;
  }

  /* Copies `params` with the tilt of `plan` applied. */
  public static tilted(params: Params, plan: PlanName): Params {
    const {times = {}, plus = {}, tags = {}}: Tilt = PLANS[plan].tilt;
    const knobs: Partial<Record<Knob, number>> = {};
    for (const [knob, factor] of Object.entries(times) as Array<[Knob, number]>) {
      knobs[knob] = params[knob] * factor;
    }
    for (const [knob, extra] of Object.entries(plus) as Array<[Knob, number]>) {
      knobs[knob] = (knobs[knob] ?? params[knob]) + extra;
    }
    const lessons: Record<string, Lesson | undefined> = {...params.lessons};
    for (const [tag, worth] of Object.entries(tags) as Array<[Tag, number]>) {
      const name = tagLesson(tag, 'worth');
      const known = lessons[name];
      lessons[name] = {...known, early: (known?.early ?? 0) + worth};
    }
    return {...params, ...knobs, lessons};
  }
}
