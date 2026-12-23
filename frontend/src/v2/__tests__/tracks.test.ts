import assert from 'node:assert/strict'
import test from 'node:test'

import { type Layer, layerTime, textLook } from '../layers.ts'
import { edgeDepth } from '../timeline.ts'
import { nearestRow, placeAfterLive, shiftAlong, shiftClips, stageOf, timeToX, toolsLeft, xToTime } from '../tracks.ts'
import type { Clip } from '../types.ts'

const limits = { from: 50, to: 600 }
const tracks = [{ id: 1, name: 'Слой 1' }]
const layer = (id: number, start: number, duration: number): Layer => ({
    id,
    track: 1,
    name: 'Слой 1',
    start,
    duration,
    look: textLook(),
})
const clip = (id: string, start: number, duration: number): Clip => ({
    id,
    kind: 'clip',
    name: id,
    source: `${id}.mp4`,
    start,
    duration,
    in: 0,
    out: duration,
    raw: { source: `${id}.mp4`, in: 0, out: duration, duration },
})
const starts = (list: { start: number }[] | null) => list?.map(({ start }) => start)

test('время элемента переводится в место на ленте и обратно', () => {
    const ribbon = { first: '2026-12-22', count: 5, dayLength: 86400, pixels: 0.5 }
    const time = layerTime({ date: '2026-12-23', seconds: 100 })

    assert.equal(timeToX(time, ribbon), (86400 + 100) * 0.5)
    assert.equal(xToTime(timeToX(time, ribbon), ribbon), time)
})

test('элемент прошёл, идёт или впереди', () => {
    assert.deepEqual(
        [layer(1, 10, 40), layer(2, 40, 30), layer(3, 50, 30)].map((item) => stageOf(item, 50)),
        ['past', 'now', 'future'],
    )
})

test('под указателем полоса, а мимо всех — ближайшая', () => {
    const rows = [
        { top: 40, bottom: 82 },
        { top: 84, bottom: 126 },
    ]

    assert.deepEqual(
        [0, 60, 90, 500].map((y) => nearestRow(y, rows)),
        [0, 0, 1, 1],
    )
    assert.equal(nearestRow(10, []), -1)
})

test('кнопки внутри длинного элемента, рядом с коротким и всегда на экране', () => {
    assert.equal(toolsLeft({ left: 100, width: 110 }, 1000), 136)
    assert.equal(toolsLeft({ left: 100, width: 5000 }, 1000), 926)
    assert.equal(toolsLeft({ left: 100, width: 10 }, 1000), 114)
    assert.equal(toolsLeft({ left: 980, width: 10 }, 1000), 920)
})

test('место начинается за LIVE, если LIVE успел уйти', () => {
    assert.deepEqual(placeAfterLive({ track: 1, start: 60 }, limits), { track: 1, start: 60 })
    assert.deepEqual(placeAfterLive({ track: 1, start: 45 }, { from: 51.2, to: 600 }), { track: 1, start: 55 })
    assert.deepEqual(placeAfterLive({ track: 1, start: 45, end: 55 }, { from: 51.2, to: 600 }), {
        track: 1,
        start: 45,
        end: 55,
    })
})

test('ролики двигаются вместе или не двигается никто', () => {
    const clips = [clip('a', 100, 50), clip('b', 150, 50), clip('c', 300, 50)]
    const group = clips.slice(0, 2)
    const day = { from: 60, length: 400 }

    assert.deepEqual(starts(shiftClips(group, 100, clips, day)), [200, 250])
    assert.equal(shiftClips(group, 101, clips, day), null)
    assert.equal(shiftClips(group, -41, clips, day), null)
    assert.equal(shiftClips([clips[2]!], 51, clips, day), null)
})

test('элементы с роликами: целые секунды, упёрся или уже идёт — не двигается никто', () => {
    const layers = [layer(1, 100, 30), layer(2, 200, 30)]

    assert.deepEqual(starts(shiftAlong([layers[0]!], 20.4, layers, tracks, limits)), [120])
    assert.equal(shiftAlong([layers[0]!], 80, layers, tracks, limits), null)
    assert.equal(shiftAlong([layer(3, 40, 30)], 100, layers, tracks, limits), null)
})

test('у края прокрутка тем быстрее, чем ближе указатель', () => {
    assert.equal(edgeDepth(50, 0, 100, 20), 0)
    assert.equal(edgeDepth(10, 0, 100, 20), -0.5)
    assert.equal(edgeDepth(100, 0, 100, 20), 1)
    assert.equal(edgeDepth(-300, 0, 100, 20), -1)
})
