import assert from 'node:assert/strict'
import test from 'node:test'

import { type Layer, layerTime, textLook } from '../layers.ts'
import { edgeDepth } from '../timeline.ts'
import {
    gripsOf,
    isLate,
    nearestRow,
    placeAfterLive,
    shiftAlong,
    shiftClips,
    stageOf,
    timeToX,
    toolsLeft,
    xToTime,
} from '../tracks.ts'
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
    const at = (left: number, width: number) =>
        toolsLeft({ left, width, before: Infinity, after: Infinity }, [], { left: 0, right: 1000 })

    assert.equal(at(100, 110), 136)
    assert.equal(at(100, 5000), 926)
    // Рядом с коротким — за зоной захвата его края.
    assert.equal(at(100, 10), 128)
    assert.equal(at(980, 10), 906)
})

test('кнопки не закрывают края соседей при любом зазоре', () => {
    const TOOLS = 56

    for (const gap of [0, 5, 30, 70, 80]) {
        for (const size of [6, 10, 40, 300]) {
            for (const own of [6, 10, 60]) {
                const items = [
                    { left: 400 - gap - size, width: size, before: Infinity, after: gap },
                    { left: 400, width: own, before: gap, after: gap },
                    { left: 400 + own + gap, width: size, before: gap, after: Infinity },
                ]
                const x = toolsLeft(items[1]!, [items[0]!, items[2]!], { left: 0, right: 1000 })

                for (const item of items) {
                    const { start, end } = gripsOf(item)
                    const right = item.left + item.width
                    const zones = [
                        [item.left - start.outside, item.left + start.inside],
                        [right - end.inside, right + end.outside],
                    ]

                    for (const [from, to] of zones) {
                        assert.ok(x >= to! || x + TOOLS <= from!, `зазор ${gap}, сосед ${size}, свой ${own}`)
                    }
                }
                assert.ok(x >= 0 && x + TOOLS <= 1000)
            }
        }
    }
})

test('края тянутся при любой ширине, а середина остаётся для переноса', () => {
    for (const width of [6, 12, 20, 36, 300]) {
        for (const room of [Infinity, 9, 0, -4]) {
            const { start, end } = gripsOf({ width, before: room, after: Infinity })

            assert.ok(start.inside + start.outside >= 2 && end.inside + end.outside === 14)
            assert.ok(width - start.inside - end.inside >= Math.min(width / 3, 12) - 1e-9)
            assert.ok(start.outside <= Math.max(0, room) / 3)
        }
    }
    assert.deepEqual(gripsOf({ width: 6, before: 0, after: Infinity }), {
        start: { inside: 2, outside: 0 },
        end: { inside: 0, outside: 14 },
    })
})

test('место начинается за LIVE, если LIVE успел уйти', () => {
    assert.deepEqual(placeAfterLive({ track: 1, start: 60 }, limits), { track: 1, start: 60 })
    assert.deepEqual(placeAfterLive({ track: 1, start: 45 }, { from: 51.2, to: 600 }), { track: 1, start: 55 })
    assert.deepEqual(placeAfterLive({ track: 1, start: 45, end: 55 }, { from: 51.2, to: 600 }), {
        track: 1,
        start: 55,
        end: 65,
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

test('элемент вышел, пока его тащили: перенос опоздал, а конец идущего менять можно', () => {
    const [past, now, future] = [layer(1, 10, 40), layer(2, 40, 30), layer(3, 60, 30)] as const
    const moved = (item: Layer) => ({ ...item, start: item.start + 200 })

    assert.deepEqual(
        [past, now, future].map((item) => isLate(item, moved(item), 50)),
        [true, true, false],
    )
    assert.deepEqual([isLate(now, now, 50), isLate(now, { ...now, track: 2 }, 50)], [false, true])
})
