import assert from 'node:assert/strict'
import { test } from 'node:test'

import { copiesOver, followClips, slotsOf } from '../follow.ts'
import { type Layer, layerTime, textLook, withChanges } from '../layers.ts'
import { cutDays } from '../midnight.ts'
import { airRange, replaceOnAir } from '../onAir.ts'
import { airOfStep, canRevert, createClip, placeOver, snapStart } from '../schedule.ts'
import type { Clip } from '../types.ts'

const DAY = '2026-12-23'
const NEXT = '2026-12-24'
const HOUR = 3600
const LENGTH = 24 * HOUR
const zero = layerTime({ date: DAY, seconds: 0 })
const clip = (name: string, start: number, duration = HOUR): Clip => ({
    ...createClip({ source: `${name}.mp4`, name, duration, kind: 'clip' }, start),
    id: name,
})
const layer = (id: number, start: number, duration: number, track = 1): Layer => ({
    id,
    track,
    name: '',
    start: zero + start,
    duration,
    look: textLook(),
})
const places = (clips: readonly Clip[]) => clips.map(({ name, start, in: from, out }) => [name, start, from, out])
const layerPlaces = (list: readonly Layer[] | null) =>
    list?.map(({ id, start, duration }) => [id, start - zero, duration])
const slots = (clips: readonly Clip[]) => slotsOf({ [DAY]: { clips } }, LENGTH)

/** Элементы после того, как ролик `next` положили на `start`. */
function layersAfter(layers: readonly Layer[], clips: readonly Clip[], next: Clip, start: number) {
    const { clips: after, placed, replaced } = placeOver(clips, next, start)

    return layerPlaces(
        followClips(layers, slots(clips), slots(after), {
            laid: next.id,
            ...(replaced && { replaced: { id: replaced.id, from: zero + placed.start } }),
        }),
    )
}

test('ролик на середине другого обрывает его, остаток не возвращается', () => {
    const [old, own] = [clip('x', 10 * HOUR, 3 * HOUR), clip('a', 0)]
    const { clips, placed, replaced } = placeOver([old], own, 11 * HOUR)

    assert.deepEqual(places(clips), [
        ['x', 10 * HOUR, 0, HOUR],
        ['a', 11 * HOUR, 0, HOUR],
    ])
    assert.equal(placed.start, 11 * HOUR)
    assert.equal(replaced, old)
})

test('начала совпали или остался бы кусочек — прежний ролик убран целиком', () => {
    const [old, own] = [clip('x', 10 * HOUR, 3 * HOUR), clip('a', 0)]

    for (const start of [10 * HOUR, 10 * HOUR + 4])
        assert.deepEqual(places(placeOver([old], own, start).clips), [['a', start, 0, HOUR]])
    assert.equal(placeOver([old], own, 10 * HOUR + 5).clips.length, 2)
})

test('встык с концом другого ничего не заменяет', () => {
    const { clips, replaced } = placeOver([clip('x', 10 * HOUR)], clip('a', 0), 11 * HOUR)

    assert.equal(replaced, null)
    assert.equal(clips.length, 2)
})

test('следующий выходит вовремя и обрывает новый', () => {
    const list = [clip('x', 10 * HOUR), clip('y', 11 * HOUR)]
    const { clips } = placeOver(list, clip('a', 0, 2 * HOUR), 10.5 * HOUR)

    assert.deepEqual(places(clips), [
        ['x', 10 * HOUR, 0, HOUR / 2],
        ['a', 10.5 * HOUR, 0, HOUR / 2],
        ['y', 11 * HOUR, 0, HOUR],
    ])
})

test('до следующего меньше пяти секунд — ролик встаёт на его начало', () => {
    const list = [clip('x', 10 * HOUR), clip('y', 11 * HOUR)]
    const { clips, replaced } = placeOver(list, clip('a', 0), 11 * HOUR - 3)

    assert.deepEqual(places(clips), [
        ['x', 10 * HOUR, 0, HOUR],
        ['a', 11 * HOUR, 0, HOUR],
    ])
    assert.equal(replaced?.name, 'y')
})

test('поверх самого себя — обычный сдвиг', () => {
    const own = clip('a', 10 * HOUR)
    const { clips, replaced } = placeOver([own], own, 10.5 * HOUR)

    assert.equal(replaced, null)
    assert.deepEqual(places(clips), [['a', 10.5 * HOUR, 0, HOUR]])
})

test('ролик прилипает и к началу того, что заменит', () => {
    const list = [clip('x', 10 * HOUR + 137, 3 * HOUR)]

    assert.equal(snapStart(10 * HOUR + 130, 600, list, 20, undefined, true), 10 * HOUR + 137)
    assert.notEqual(snapStart(10 * HOUR + 130, 600, list, 20), 10 * HOUR + 137)
})

test('замена режет и убирает обе части ролика через полночь', () => {
    const days = {
        [DAY]: { clips: [clip('x', 23 * HOUR)] },
        [NEXT]: { clips: [{ ...clip('x2', 0), source: 'x.mp4', name: 'x', in: HOUR, out: 2 * HOUR }] },
    }
    for (const part of [days[DAY]!.clips[0]!, days[NEXT]!.clips[0]!]) part.raw.duration = 2 * HOUR
    const whole = { ...clip('x', 23 * HOUR, 2 * HOUR) }
    const after = (start: number, length = HOUR / 2) => {
        const { clips } = placeOver([whole], clip('a', 0, length), start)

        return Object.fromEntries(
            [...cutDays(days, [whole], clips, { date: DAY, length: LENGTH, today: DAY })].map(([date, list]) => [
                date,
                places(list),
            ]),
        )
    }

    assert.deepEqual(after(23.25 * HOUR), {
        [DAY]: [
            ['x', 23 * HOUR, 0, HOUR / 4],
            ['a', 23.25 * HOUR, 0, HOUR / 2],
        ],
        [NEXT]: [],
    })
    // Место замены уже завтра: сегодняшняя часть не меняется.
    assert.deepEqual(after(24.5 * HOUR), {
        [NEXT]: [
            ['x', 0, HOUR, 1.5 * HOUR],
            ['a', HOUR / 2, 0, HOUR / 2],
        ],
    })
    assert.deepEqual(after(23 * HOUR, 1.5 * HOUR), {
        [DAY]: [['a', 23 * HOUR, 0, HOUR]],
        [NEXT]: [['a', 0, HOUR, 1.5 * HOUR]],
    })
})

test('элементы: до места замены остаются, дальше пропадают, свои едут с роликом', () => {
    const [old, own] = [clip('x', 1000, 600), clip('a', 5000, 100)]
    const layers = [
        layer(1, 1010, 30),
        layer(2, 1180, 60),
        layer(3, 1250, 30),
        layer(4, 1500, 30),
        layer(5, 1000, 600, 2),
        layer(6, 5000, 100),
    ]

    assert.deepEqual(layersAfter(layers, [old, own], own, 1200), [
        [1, 1010, 30],
        [2, 1180, 20],
        [5, 1000, 200],
        [6, 1200, 100],
    ])
})

test('ролик убран целиком — и его элементы тоже', () => {
    const list = [clip('x', 1000, 600), clip('y', 2000, 100)]
    const layers = [layer(1, 1010, 30), layer(2, 1500, 60), layer(3, 2000, 100)]

    assert.deepEqual(layersAfter(layers, list, clip('a', 0, 100), 1000), [[3, 2000, 100]])
})

test('под LIVE: идущий обрывается, следующий обрывает новый', () => {
    const list = [clip('x', 10 * HOUR, 2 * HOUR), clip('y', 12 * HOUR)]
    const own = clip('a', 20 * HOUR, 3 * HOUR)
    const position = 11 * HOUR
    const at = { position, length: LENGTH }

    assert.equal(airRange(own, list, at), null)
    assert.deepEqual(airRange(own, list, { ...at, over: true }), { from: 8 * HOUR + 5, to: position })
    assert.deepEqual(places(replaceOnAir([...list, own], own, position, position)), [
        ['x', 10 * HOUR, 0, HOUR],
        ['a', position, 0, HOUR],
        ['y', 12 * HOUR, 0, HOUR],
    ])
    // До следующего меньше пяти секунд: ставить некуда.
    assert.equal(airRange(own, list, { ...at, position: 12 * HOUR - 4, over: true }), null)
})

test('под LIVE элементы оборванного ролика дальше не идут, даже если новый короче', () => {
    const [old, own] = [clip('x', 1000, 600), clip('a', 5000, 100)]
    const before = [old, own]
    const layers = [layer(1, 1010, 30), layer(2, 1180, 60), layer(3, 1500, 60)]

    for (const start of [1200, 1150]) {
        const after = replaceOnAir(before, own, start, 1200)
        const next = followClips(layers, slots(before), slots(after), { played: 'a', now: zero + 1200 })

        assert.deepEqual(layerPlaces(next), [
            [1, 1010, 30],
            [2, 1180, 20],
        ])
    }
})

test('копия прошедшего ролика встаёт с элементами на том же отступе', () => {
    const [slot] = slots([clip('b', 3000, 100)]).filter(({ id }) => id === 'b')
    const own = [
        { ...layer(1, 0, 20), start: 10 },
        { ...layer(2, 0, 50, 2), start: 80 },
    ]
    const copies = copiesOver(own, slot!, ({ id }) => id + 100)

    assert.deepEqual(
        copies.map(({ id, track, start, duration }) => [id, track, start - zero, duration]),
        [
            [101, 1, 3010, 20],
            [102, 2, 3080, 20],
        ],
    )
    // Ролик пустили с середины: до LIVE его элементы уже прошли бы.
    assert.deepEqual(layerPlaces(copiesOver(own, slot!, ({ id }) => id, zero + 3020)), [
        [1, 3020, 10],
        [2, 3080, 20],
    ])
})

test('замену внутри ролика в эфире можно отменить и вернуть, пока новый не начался', () => {
    const [old, own] = [clip('x', 10 * HOUR, 2 * HOUR), clip('a', 0)]
    const { clips: after } = placeOver([old], own, 11 * HOUR)
    const air = { action: 'trim' as const, ids: ['x', 'a'] }
    const undo = { date: DAY, clips: [old], fillers: [], air }
    const redo = { date: DAY, clips: after, fillers: [], air: { ...air, redo: true } }
    const early = 10.5 * HOUR

    assert.deepEqual(airOfStep(undo, after, early), air.ids)
    assert.ok(canRevert(after, [old], { position: early, running: true, onAir: air.ids }))
    assert.deepEqual(airOfStep(redo, [old], early), air.ids)
    assert.ok(canRevert([old], after, { position: early, running: true, onAir: air.ids }))
    // Новый уже идёт: эфир молча не переключаем.
    const late = 11.5 * HOUR
    assert.deepEqual(airOfStep(undo, after, late), [])
    assert.ok(!canRevert(after, [old], { position: late, running: true }))
})

test('следующий обрезал ролик — его элементы за новым концом пропадают, а не достаются соседу', () => {
    const [own, next] = [clip('a', 5000, 600), clip('z', 1300, 600)]
    const layers = [layer(1, 5050, 30), layer(2, 5280, 60), layer(3, 5400, 60), layer(4, 1400, 60)]
    const expected = [
        [1, 1050, 30],
        [2, 1280, 20],
        [4, 1400, 60],
    ]

    assert.deepEqual(layersAfter(layers, [next, own], own, 1000), expected)
    const after = replaceOnAir([next, own], own, 1000, 1000)
    const played = followClips(layers, slots([next, own]), slots(after), { played: 'a', now: zero + 1000 })

    assert.deepEqual(layerPlaces(played), expected)
})

test('перенос не возвращает элемент, который удалили в другом окне', () => {
    const left = layer(1, 100, 30)
    const [moved, gone, copy] = [layer(1, 200, 30), layer(2, 300, 30), layer(3, 400, 30)]

    assert.deepEqual(withChanges([left], [moved, gone], [copy]), [moved, copy])
})
