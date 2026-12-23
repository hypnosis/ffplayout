import assert from 'node:assert/strict'
import { test } from 'node:test'
import { airRange, changedIds, placeOnAir, seekStart, startOnAir } from '../onAir.ts'
import { canRevert, clipsToProgram, createClip, programToClips, trimClip } from '../schedule.ts'
import type { Clip } from '../types.ts'

const HOUR = 3600
const DAY = 24 * HOUR
const clip = (name: string, start: number, duration = HOUR) =>
    createClip({ source: `${name}.mp4`, name, duration, kind: 'clip' }, start)
const places = (clips: readonly Clip[]) => clips.map((item) => [item.name, item.start, item.in, item.out])
const at = (position: number) => ({ position, length: DAY })

test('a clip can be on air from its start to five seconds before its end', () => {
    const own = clip('a', 5 * HOUR)

    assert.deepEqual(airRange(own, [own], at(3 * HOUR)), { from: 2 * HOUR + 5, to: 3 * HOUR })
    // Сразу после полуночи — как будто начался вчера.
    assert.deepEqual(airRange(own, [own], at(600)), { from: 605 - HOUR, to: 600 })
})

test('the next clip limits it, a clip on air forbids it, a passed one does not matter', () => {
    const own = clip('a', 5 * HOUR)
    const next = clip('b', 3.5 * HOUR)

    assert.deepEqual(airRange(own, [own, next], at(3 * HOUR)), { from: 2 * HOUR + 5, to: 2.5 * HOUR })
    assert.equal(airRange(own, [own, clip('b', 3 * HOUR + 2)], at(3 * HOUR)), null)
    assert.equal(airRange(own, [own, clip('c', 2.5 * HOUR)], at(3 * HOUR)), null)
    assert.notEqual(airRange(own, [own, clip('c', 2 * HOUR)], at(3 * HOUR)), null)
})

test('a clip on air covers the past: trims what it touches and removes what it hides', () => {
    const [cut, hidden, own, later] = [
        clip('cut', HOUR),
        clip('hidden', 2 * HOUR, 600),
        clip('a', 6 * HOUR),
        clip('z', 9 * HOUR),
    ]
    const day = placeOnAir([cut, hidden, own, later], own, 1.5 * HOUR)

    assert.deepEqual(places(day), [
        ['cut', HOUR, 0, HOUR / 2],
        ['a', 1.5 * HOUR, 0, HOUR],
        ['z', 9 * HOUR, 0, HOUR],
    ])
    assert.deepEqual(changedIds([cut, hidden, own, later], day).sort(), [cut.id, hidden.id, own.id].sort())
    // День, прочитанный с сервера, такой же.
    assert.deepEqual(places(programToClips(clipsToProgram(day))), places(day))
})

test('dragging the clip on air lands on even places of the file', () => {
    const own = clip('a', 2 * HOUR)
    const position = 2 * HOUR + 1000
    const range = airRange(own, [own], at(position))!

    assert.equal(seekStart(own, own.start - 503, position, 6, range), own.start - 500)
    assert.equal(seekStart(own, own.start + 2, position, 6, range), own.start)
    assert.equal(seekStart(own, own.start + HOUR, position, 6, range), position)
    assert.equal(seekStart(own, 0, position, 6, range), position - HOUR + 5)
})

test('a clip sticks to the line and goes past it', () => {
    const own = clip('a', 5 * HOUR)
    const position = 3 * HOUR
    const options = { position, tolerance: 60, range: airRange(own, [own], at(position))! }

    assert.equal(startOnAir(own, position + 100, [own], options), null)
    assert.equal(startOnAir(own, position + 50, [own], options), position)
    assert.equal(startOnAir(own, position - 1190, [own], options), position - 1200)
    // Целиком до следующего ролика не помещается: только с середины.
    const next = clip('b', 3.5 * HOUR)
    const tight = { ...options, range: airRange(own, [own, next], at(position))! }
    assert.equal(startOnAir(own, position + 30, [own, next], tight), null)
    assert.equal(startOnAir(own, position - 30, [own, next], tight), 2.5 * HOUR)
})

test('the end of a clip on air stays ahead of the line', () => {
    const own = clip('a', 2 * HOUR)
    const options = { from: 3 * HOUR, endAfter: 2 * HOUR + 605 }

    assert.equal(trimClip(own, 'end', 2 * HOUR, [own], options).out, 605)
    assert.equal(trimClip(own, 'end', 2 * HOUR + 900, [own], options).out, 900)
    // До конца меньше пяти секунд: раньше его уже не поставить.
    assert.equal(trimClip(own, 'end', 0, [own], { ...options, endAfter: 3 * HOUR + 2 }).out, HOUR)
})

test('undo brings back everything the clip on air has covered', () => {
    const [cut, own] = [clip('cut', HOUR), clip('a', 6 * HOUR)]
    const before = [cut, own]
    const now = placeOnAir(before, own, 1.5 * HOUR)
    const edge = { position: 2.2 * HOUR, from: 2.5 * HOUR }

    assert.equal(canRevert(now, before, edge), false)
    assert.equal(canRevert(now, before, { ...edge, onAir: changedIds(before, now) }), true)
})
