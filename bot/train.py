"""
Trains the position judge: how a two-player game will end, from a position in numbers.

Reads what bot/record.ts writes and saves the judge as JSON for src/server/bot/judge.ts.

The judge is a small neural network. Every card gets a learned fingerprint for being in play on the bot's side, in
play on the other side, and in the bot's hand. The fingerprints of the cards present are added up and mixed with the
position's numbers through two hidden layers, so what a card is worth can depend on the cards around it, the engine
behind it and the time left. It predicts the final margin in VP and the chance to win.

Final scores are noisy teachers: a game can turn many times after generation 2. So after a first pass on final scores
the judge is trained again on blended targets, part final score and part what the last pass made of the same game a
little later (`--trust` is the share of the final score that survives each generation in between). That helps with up to
some 20,000 games. With 40,000 one pass does as well (`--epochs 2`).

The defaults are what worked best on tens of thousands of games. Bigger networks and longer training learn them by heart.

Several networks are trained from different beginnings, and the judge is all of them voting. They make different
mistakes, so together they make fewer.

A fingerprint is part what is printed on the card (from bot/attributes.ts), read the same way for every card, and part
the card's own. So cards teach the judge about cards like them, and a card it has rarely met is no blank.

    python3 bot/train.py --data local/positions --cards local/cards.json --out src/server/bot/judge.json

Needs numpy, jax and optax.
"""
import argparse
import base64
import glob
import json
import os
import time

parser = argparse.ArgumentParser()
parser.add_argument('--data', nargs='+', required=True, help='folders written by bot/record.ts')
parser.add_argument('--cards', required=True, help='the file bot/attributes.ts wrote')
parser.add_argument('--out', help='where to save the judge')
parser.add_argument('--epochs', type=int, nargs='+', default=[2, 2], help='epochs of each pass')
parser.add_argument('--members', type=int, default=4, help='networks that vote')
parser.add_argument('--trust', type=float, default=0.7, help='see above')
parser.add_argument('--batch', type=int, default=2048)
parser.add_argument('--rate', type=float, default=2e-3)
parser.add_argument('--decay', type=float, default=5e-2)
parser.add_argument('--own', type=float, default=1e-3, help='what a card pays for differing from what is printed on it')
parser.add_argument('--drop', type=float, default=0.25, help='share of cards left out at random while training')
parser.add_argument('--print', type=int, default=32, help='size of a card fingerprint')
parser.add_argument('--hidden', type=int, nargs=2, default=[128, 64])
parser.add_argument('--holdout', type=float, default=0.05, help='share of games kept for checking')
parser.add_argument('--threads', type=int, default=0)
parser.add_argument('--seed', type=int, default=0)
args = parser.parse_args()
if args.threads > 0:
    os.environ['XLA_FLAGS'] = f'--xla_cpu_multi_thread_eigen=true intra_op_parallelism_threads={args.threads}'
    os.environ['OPENBLAS_NUM_THREADS'] = str(args.threads)

import jax  # noqa: E402
import jax.numpy as jnp  # noqa: E402
import numpy as np  # noqa: E402
import optax  # noqa: E402

MARGIN_SCALE = 20.0
LISTS = ('mine', 'theirs', 'hand')
ROW = 8


def load(folders):
    """Reads every worker's files. Drops the tail of a file that is still being written."""
    meta = None
    numbers, rows, cards, games, roots = [], [], [], [], []
    for order, folder in enumerate(folders):
        with open(os.path.join(folder, 'meta.json')) as f:
            m = json.load(f)
        # Games that branched off the same one have numbers that share all but the last digits.
        branching = m.pop('branching', 1)
        assert meta is None or meta == m, f'{folder} holds a different kind of position'
        meta = m
        width = len(m['numbers'])
        for path in sorted(glob.glob(os.path.join(folder, '*.rows.f32'))):
            base = path[:-len('rows.f32')]
            r = np.fromfile(path, '<f4')
            r = r[:len(r) // ROW * ROW].reshape(-1, ROW)
            x = np.fromfile(base + 'numbers.f32', '<f4')
            x = x[:len(x) // width * width].reshape(-1, width)
            c = np.fromfile(base + 'cards.u16', '<u2')
            n = min(len(r), len(x))
            ends = np.cumsum(r[:n, :3].sum(axis=1)).astype(np.int64)
            n = int(np.searchsorted(ends, len(c), side='right'))
            r = r[:n]
            numbers.append(x[:n])
            rows.append(r)
            # Games of different folders are different games. A 32-bit float is too small to tell them apart.
            games.append(r[:, 6].astype(np.int64) + order * 10**9)
            roots.append(r[:, 6].astype(np.int64) // branching + order * 10**9)
            cards.append((c, r[:, :3].astype(np.int64)))
    return meta, np.concatenate(numbers), np.concatenate(rows), cards, np.concatenate(games), np.concatenate(roots)


def pad(cards, vocabulary):
    """Turns the card lists into three padded tables of vocabulary numbers. 0 means no card."""
    sizes = np.concatenate([s for _, s in cards])
    width = sizes.max(axis=0)
    tables = [np.zeros((len(sizes), w), np.int32) for w in width]
    start = 0
    for flat, s in cards:
        flat = vocabulary[flat]
        offsets = np.concatenate([[0], np.cumsum(s.reshape(-1))])
        for k in range(3):
            begin = offsets[:-1].reshape(-1, 3)[:, k]
            count = s[:, k]
            total = int(count.sum())
            if total == 0:
                continue
            row = np.repeat(np.arange(len(s)), count)
            column = np.arange(total) - np.repeat(np.cumsum(count) - count, count)
            tables[k][start + row, column] = flat[np.repeat(begin, count) + column]
        start += len(s)
    return tables


def printed(path, names):
    """What is printed on each card of the vocabulary, as a table of scaled attributes. Row 0 is for no card."""
    with open(path) as f:
        cards = json.load(f)['cards']
    table = np.array([cards[name] for name in names], np.float32)
    table = (table - table.mean(axis=0)) / np.maximum(table.std(axis=0), 1e-6)
    table = np.clip(np.concatenate([table, np.ones((len(table), 1), np.float32)], axis=1), -5, 5)
    return np.concatenate([np.zeros((1, table.shape[1]), np.float32), table])


def fingerprints(params, attributes):
    return [attributes @ read + own for read, own in zip(params['read'], params['own'])]


def initialise(key, width, words, attributes):
    keys = jax.random.split(key, 9)
    h1, h2 = args.hidden
    dense = lambda k, a, b: jax.random.normal(k, (a, b)) * np.sqrt(2.0 / a)
    return {
        'own': [jax.random.normal(k, (words, args.print)) * 0.02 for k in keys[:3]],
        'read': [jax.random.normal(k, (attributes, args.print)) * 0.02 for k in keys[6:]],
        'w1': dense(keys[3], width + 3 * args.print, h1), 'b1': jnp.zeros(h1),
        'w2': dense(keys[4], h1, h2), 'b2': jnp.zeros(h2),
        'w3': dense(keys[5], h2, 2) * 0.1, 'b3': jnp.zeros(2),
    }


def present(tables, at, words, rng=None):
    """Marks the cards at positions `at` in one table per list, a row per position. With `rng`, forgets a few at random."""
    result = []
    for table in tables:
        cards = table[at]
        if rng is not None and args.drop > 0:
            cards = np.where(rng.random(cards.shape, np.float32) < args.drop, 0, cards)
        marks = np.zeros((len(at), words), np.float32)
        marks[np.arange(len(at))[:, None], cards] = 1
        marks[:, 0] = 0
        result.append(marks)
    return result


def judge(params, attributes, x, marks):
    prints = fingerprints(params, attributes)
    parts = [x] + [m @ p for m, p in zip(marks, prints)]
    h = jax.nn.relu(jnp.concatenate(parts, axis=1) @ params['w1'] + params['b1'])
    h = jax.nn.relu(h @ params['w2'] + params['b2'])
    return h @ params['w3'] + params['b3']


def loss(params, attributes, x, marks, margin, win):
    out = judge(params, attributes, x, marks)
    m = optax.huber_loss(out[:, 0], margin, delta=1.5).mean()
    w = optax.sigmoid_binary_cross_entropy(out[:, 1], win).mean()
    return m + 0.5 * w + args.own * sum((own ** 2).sum() for own in params['own'])


def followers(games, seats, generation):
    """For each position, the next one of the same seat in the same game (-1 for the last), and the generations between."""
    last = {}
    after = np.full(len(games), -1, np.int64)
    for i, who in enumerate(zip(games.tolist(), seats.tolist())):
        before = last.get(who)
        if before is not None:
            after[before] = i
        last[who] = i
    gap = np.where(after >= 0, generation[after] - generation, 0)
    # Two positions of one generation are a few moves apart.
    return after, np.maximum(gap, 0.25)


def blend(follow, margin, win, later_margin, later_win):
    """Targets for the next pass: walks every game backwards, mixing the final result with the judge's later views."""
    after, gap = follow
    goal = margin.copy()
    chance = win.copy()
    trust = args.trust ** gap
    for i in range(len(after) - 1, -1, -1):
        j = after[i]
        if j >= 0:
            goal[i] = trust[i] * goal[j] + (1 - trust[i]) * later_margin[j]
            chance[i] = trust[i] * chance[j] + (1 - trust[i]) * later_win[j]
    return goal, chance


def both_sides(games, seats):
    """Pairs of positions that are the same moment seen from seat 0 and from seat 1."""
    i = np.flatnonzero((seats[:-1] == 0) & (seats[1:] == 1) & (games[:-1] == games[1:]))
    return np.stack([i, i + 1], axis=1)


def report(margin, win, truth, won, left):
    """Prints how much of the final margin's spread the judge explains, by how many generations were left."""
    print('  left    n     R2   rmse  winner called')
    for lo, hi in ((0, 0), (1, 1), (2, 3), (4, 5), (6, 7), (8, 20)):
        at = (left >= lo) & (left <= hi)
        if at.sum() < 50:
            continue
        t, p = truth[at], margin[at]
        r2 = 1 - ((t - p) ** 2).mean() / t.var()
        called = ((win[at] > 0.5) == (won[at] > 0.5))[won[at] != 0.5].mean()
        print(f'  {lo:2d}-{hi:<2d} {at.sum():6d}  {r2:.3f}  {np.sqrt(((t - p) ** 2).mean()):5.2f}  {100 * called:.1f}%')


def main():
    started = time.time()
    meta, x, rows, cards, games, roots = load(args.data)
    seen = np.zeros(len(meta['cards']), bool)
    for flat, _ in cards:
        seen[np.unique(flat)] = True
    names = [n for n, s in zip(meta['cards'], seen) if s]
    words = len(names) + 1
    vocabulary = np.zeros(len(meta['cards']), np.int32)
    vocabulary[seen] = np.arange(1, words)
    tables = pad(cards, vocabulary)
    attributes = jnp.asarray(printed(args.cards, names))
    distinct, which = np.unique(roots, return_inverse=True)
    print(f'{len(x)} positions from {len(np.unique(games))} games, {len(names)} cards, {time.time() - started:.0f}s')

    # Games that branched off the same one are kept for checking together.
    held = (np.random.default_rng(12345).random(len(distinct)) < args.holdout)[which]
    mean = x[~held].mean(axis=0)
    std = x[~held].std(axis=0)
    # A number that never changes in training says nothing, and must stay silent if it ever does change.
    scale = np.where(std > 1e-6, 1 / np.maximum(std, 1e-6), 0)
    x = np.clip((x - mean) * scale, -6, 6).astype(np.float32)
    margin = rows[:, 3]
    win = rows[:, 4]
    generation = x[:, 0] / max(scale[0], 1e-9) + mean[0]
    left = np.round(rows[:, 5] - generation)

    train = np.flatnonzero(~held)
    test = np.flatnonzero(held)
    predict = jax.jit(judge)

    def assess(panel, at):
        """The margins and chances the networks in `panel` predict on average for the positions `at`."""
        margins, chances = np.zeros(len(at), np.float32), np.zeros(len(at), np.float32)
        for part in np.array_split(np.arange(len(at)), max(1, len(at) // 8192)):
            xb, marks = x[at[part]], present(tables, at[part], words)
            for params in panel:
                out = np.asarray(predict(params, attributes, xb, marks))
                margins[part] += out[:, 0] * MARGIN_SCALE / len(panel)
                chances[part] += 1 / (1 + np.exp(-out[:, 1])) / len(panel)
        return margins, chances

    follow = followers(games, rows[:, 7], generation)
    panel = []
    for number, epochs in enumerate(args.epochs):
        goal, chance = (margin, win) if not panel else blend(follow, margin, win, *assess(panel, np.arange(len(x))))
        steps = len(train) // args.batch * epochs
        schedule = optax.cosine_decay_schedule(args.rate, steps, 0.02)
        optimizer = optax.chain(optax.clip_by_global_norm(1.0), optax.adamw(schedule, weight_decay=args.decay))

        @jax.jit
        def step(params, state, xb, marks, mb, wb):
            value, grads = jax.value_and_grad(loss)(params, attributes, xb, marks, mb, wb)
            updates, state = optimizer.update(grads, state, params)
            return optax.apply_updates(params, updates), state, value

        panel = []
        for member in range(args.members):
            seed = args.seed + 1000 * member + number
            rng = np.random.default_rng(seed)
            params = initialise(jax.random.PRNGKey(seed), x.shape[1], words, attributes.shape[1])
            state = optimizer.init(params)
            for epoch in range(epochs):
                order = rng.permutation(train)
                total = 0.0
                count = len(order) // args.batch
                for i in range(count):
                    at = order[i * args.batch:(i + 1) * args.batch]
                    params, state, value = step(params, state, x[at], present(tables, at, words, rng), goal[at] / MARGIN_SCALE, chance[at])
                    total += float(value)
            panel.append(params)
            alone, _ = assess([params], test)
            together, _ = assess(panel, test)
            r2 = [1 - ((margin[test] - m) ** 2).mean() / margin[test].var() for m in (alone, together)]
            print(f'pass {number + 1}, network {member + 1}: loss {total / max(1, count):.4f}, held-out R2 {r2[0]:.4f} alone, '
                  f'{r2[1]:.4f} voting, {time.time() - started:.0f}s', flush=True)
    m, w = assess(panel, test)
    for order, folder in enumerate(args.data):
        at = games[test] // 10**9 == order
        if at.sum() >= 50:
            print(f'{folder}: held-out R2 {1 - ((margin[test][at] - m[at]) ** 2).mean() / margin[test][at].var():.4f}')
    report(m, w, margin[test], win[test], left[test])
    pairs = both_sides(games[test], rows[test, 7])
    if len(pairs):
        a, b = pairs[:, 0], pairs[:, 1]
        print('Asking both seats and splitting the difference:')
        report((m[a] - m[b]) / 2, (w[a] + 1 - w[b]) / 2, margin[test][a], win[test][a], left[test][a])

    if args.out:
        pack = lambda a: base64.b64encode(np.asarray(a, '<f4').tobytes()).decode()

        def short(a):
            """Packs a table as 16-bit whole numbers and what to multiply them by. Loses nothing that matters."""
            a = np.asarray(a, np.float32)
            unit = float(max(np.abs(a).max(), 1e-9) / 32767)
            return {'unit': unit, 'data': base64.b64encode(np.round(a / unit).astype('<i2').tobytes()).decode()}

        saved = {
            'prices': meta['prices'], 'numbers': meta['numbers'], 'cards': names, 'print': args.print, 'hidden': args.hidden, 'marginScale': MARGIN_SCALE,
            'mean': pack(mean), 'scale': pack(scale),
            'members': [{
                **{name: short(table[1:]) for name, table in zip(LISTS, fingerprints(params, attributes))},
                **{name: short(params[name]) for name in ('w1', 'b1', 'w2', 'b2', 'w3', 'b3')},
            } for params in panel],
        }
        with open(args.out, 'w') as f:
            json.dump(saved, f)
            f.write('\n')
        print(f'saved {args.out}, {os.path.getsize(args.out) // 1024} KB')


main()
