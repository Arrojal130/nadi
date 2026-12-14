// The session list's tree (`web/sessions/list/session-tree.js`): linked sessions under the one that started them, how many each row
// has under it, and folding them away.
import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error: a browser module, without types.
import { sessionForest, unfolded } from "../../../web/sessions/list/session-tree.js";

type Row = { session: { id: number }; branches: boolean[]; descendants: number };

const session = (id: number, updatedAt: number, from?: number) => ({
    id,
    updatedAt,
    cwd: "/work",
    ...(from === undefined ? {} : { linkedFrom: { id: from } }),
});

const sessions = [
    session(1, 10),
    session(2, 20, 1),
    session(3, 30, 1),
    session(4, 40, 3),
    session(5, 5),
];

test("each row counts the rows under it, at any depth", () => {
    const { rows } = sessionForest(sessions) as { rows: Map<number, Row[]> };
    const counts = Object.fromEntries(rows.get(1)!.map((row) => [row.session.id, row.descendants]));

    assert.deepEqual(counts, { 1: 3, 2: 0, 3: 1, 4: 0 });
    assert.equal(rows.get(5)![0]!.descendants, 0);
});

test("a chain of links however long is counted, not run out of stack", () => {
    const length = 15_000;
    const chain = Array.from({ length }, (_, index) =>
        session(index + 1, index, index === 0 ? undefined : index),
    );
    const { rows } = sessionForest(chain) as { rows: Map<number, Row[]> };

    assert.equal(rows.get(1)![0]!.descendants, length - 1);
});

test("links that loop still show every session once, with what is under each counted", () => {
    // 1 and 2 name each other; 3 hangs off 1, 4 off 3, and 6 off the loop 5 ↔ 6 by way of 7.
    const looped = [
        session(1, 10, 2),
        session(2, 20, 1),
        session(3, 30, 1),
        session(4, 40, 3),
        session(5, 50, 6),
        session(6, 60, 7),
        session(7, 70, 6),
    ];
    const { roots, rows } = sessionForest(looped) as {
        roots: { id: number }[];
        rows: Map<number, Row[]>;
    };
    const shape = roots.map((root) =>
        rows.get(root.id)!.map((row) => [row.session.id, row.descendants]),
    );

    assert.deepEqual(
        shape
            .flat()
            .map(([id]) => id)
            .sort(),
        [1, 2, 3, 4, 5, 6, 7],
    );
    // As before links that end were remembered: each loop is broken where it was found first.
    assert.deepEqual(shape, [
        [
            [6, 1],
            [7, 0],
        ],
        [[5, 0]],
        [
            [1, 3],
            [3, 1],
            [4, 0],
            [2, 0],
        ],
    ]);
});

test("a folded row hides the rows under it, and only those", () => {
    const { rows } = sessionForest(sessions) as { rows: Map<number, Row[]> };
    const family = rows.get(1)!;
    const ids = (folded: number[]) =>
        (unfolded(family, new Set(folded)) as Row[]).map((row) => row.session.id);

    // Newest first under each row: 3 (30) before 2 (20).
    assert.deepEqual(ids([]), [1, 3, 4, 2]);
    assert.deepEqual(ids([1]), [1]);
    assert.deepEqual(ids([3]), [1, 3, 2]);
    // A fold on a row with nothing under it changes nothing.
    assert.deepEqual(ids([2]), [1, 3, 4, 2]);
});

test("under a row, what is going on comes first, then the rest, newest first in each", () => {
    const family = [
        session(1, 10),
        session(2, 50, 1),
        { ...session(3, 20, 1), busy: true },
        { ...session(4, 15, 1), waiting: true },
        session(5, 40, 1),
        { ...session(6, 60, 1), failed: true, archived: true },
    ];
    const { rows } = sessionForest(family) as { rows: Map<number, Row[]> };

    assert.deepEqual(
        rows.get(1)!.map((row) => row.session.id),
        [1, 3, 4, 6, 2, 5],
    );
});

test("a chat a bot started hangs under the chat that started it", () => {
    const { rows } = sessionForest([
        session(1, 10),
        { id: 2, updatedAt: 20, cwd: "/work", botStartedFrom: 1 },
    ]) as {
        rows: Map<number, Row[]>;
    };

    assert.deepEqual(
        rows.get(1)!.map((row) => row.session.id),
        [1, 2],
    );
});
