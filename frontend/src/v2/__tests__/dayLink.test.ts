import assert from 'node:assert/strict'
import test from 'node:test'

import { type DayLink, editOf, joinEdits, keptClips, undoEdit, undoLinked, waitsFor } from '../dayLink.ts'
import { type PultStep, lastSteps } from '../layerSync.ts'
import { createClip } from '../schedule.ts'
import type { Clip } from '../types.ts'

const [D1, D2] = ['2026-12-24', '2026-12-25'] as const
const link = (left: string[]): DayLink => ({ edits: {}, left, layers: [] })
const clip = (name: string, start: number, duration = 10) =>
    createClip({ source: `${name}.mp4`, name, duration, kind: 'clip' }, start)
const day = (...clips: Clip[]) => ({ clips, fillers: [] })
const places = (clips: readonly Clip[]) => clips.map(({ name, start }) => [name, start])
const never = () => false

test('дни одной правки ждут первого из них', () => {
    assert.equal(waitsFor(link([D1, D2]), D1), null)
    assert.equal(waitsFor(link([D1, D2]), D2), D1)
    // Первый принят, день не из связки, связки нет.
    assert.equal(waitsFor(link([D2]), D2), null)
    assert.equal(waitsFor(link([D1]), D2), null)
    assert.equal(waitsFor(null, D1), null)
})

test('откат возвращает свой ролик и не трогает более поздние правки', () => {
    const [a, n] = [clip('a', 0), clip('n', 20)]
    const moved = { ...n, start: 80 }
    const edit = editOf(day(a, n), day(a, moved))
    const later = [{ ...a, start: 5 }, clip('b', 40), moved]
    const { clips, whole } = undoEdit(later, edit, never)

    assert.deepEqual(
        [places(clips), whole],
        [
            [
                ['a', 5],
                ['n', 20],
                ['b', 40],
            ],
            true,
        ],
    )
})

test('ролик остаётся, если его изменили, он вышел или прежнее место занято', () => {
    const n = clip('n', 20)
    const moved = { ...n, start: 80 }
    const edit = editOf(day(n), day(moved))
    const undo = (now: Clip[], isOver: (clip: Clip) => boolean = never) => {
        const { clips, whole } = undoEdit(now, edit, isOver)

        return [places(clips), whole]
    }

    assert.deepEqual(undo([{ ...n, start: 60 }]), [[['n', 60]], false])
    assert.deepEqual(
        undo([moved], ({ start }) => start < 30),
        [[['n', 80]], false],
    )
    assert.deepEqual(undo([clip('b', 25), moved]), [
        [
            ['b', 25],
            ['n', 80],
        ],
        false,
    ])
})

test('две правки подряд откатываются как одна', () => {
    const n = clip('n', 20)
    const [once, twice] = [
        { ...n, start: 80 },
        { ...n, start: 60 },
    ]
    const both = joinEdits(editOf(day(n), day(once)), editOf(day(once), day(twice)))

    assert.deepEqual([places(both.removed), places(both.added)], [[['n', 20]], [['n', 60]]])
    // Вернули на прежнее место — откатывать нечего.
    const back = joinEdits(both, editOf(day(twice), day(n)))

    assert.deepEqual([back.removed, back.added], [[], []])
})

test('предел отмены не режет правку двух дней', () => {
    const step = (group?: number): PultStep => (group ? { group } : {})
    const steps = [step(1), step(1), step(), step(2), step(2)]

    assert.deepEqual(lastSteps(steps, 5), steps)
    assert.deepEqual(lastSteps(steps, 4), steps.slice(2))
    assert.deepEqual(lastSteps(steps, 3), steps.slice(2))
})

test('день, который сервер не принял, возвращается целиком, хотя его время уже идёт', () => {
    const tail = clip('y', 0, 3600)
    const shared = { ...link([D1, D2]), edits: { [D2]: editOf(day(), day(tail)) } }
    const always = () => true

    assert.deepEqual(undoLinked([tail], shared, D2, always), { clips: [], whole: true })
    assert.equal(undoLinked([tail], { ...shared, left: [] }, D2, always).whole, false)
})

test('перенос в другой день не приняли — ролик остался на прежнем месте', () => {
    const y = clip('y', 100)
    const shared = { ...link([D1, D2]), edits: { [D1]: editOf(day(y), day()), [D2]: editOf(day(), day(clip('y', 5))) } }

    assert.deepEqual(places(keptClips(shared, D1)), [['y', 100]])
    assert.deepEqual(keptClips({ ...shared, left: [D2] }, D1), [])
    assert.deepEqual(keptClips(null, D1), [])
})
