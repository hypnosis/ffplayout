import assert from 'node:assert/strict'
import test from 'node:test'

import {
    changesOver,
    copiesOver,
    fitInto,
    followClips,
    layersOver,
    slotOf,
    slotsOf,
    spansOf,
    withTime,
} from '../follow.ts'
import { type Layer, layerTime, textLook } from '../layers.ts'
import type { Clip } from '../types.ts'

const DAY = '2026-12-23'
const NEXT = '2026-12-24'
const LENGTH = 86400
const zero = layerTime({ date: DAY, seconds: 0 })
const clip = (id: string, start: number, duration: number, from = 0): Clip => ({
    id,
    kind: 'clip',
    name: id,
    source: `${id}.mp4`,
    start,
    duration,
    in: from,
    out: from + duration,
    raw: { source: `${id}.mp4`, in: from, out: from + duration, duration: 1000 },
})
/** Время — секунды от начала дня. */
const layer = (id: number, start: number, duration: number, track = 1): Layer => ({
    id,
    track,
    name: '',
    start: zero + start,
    duration,
    look: textLook(),
})
const slots = (...clips: Clip[]) => slotsOf({ [DAY]: { clips } }, LENGTH)
const places = (list: readonly Layer[] | null) => list?.map(({ id, start, duration }) => [id, start - zero, duration])

test('заставка тянется через полночь одним куском', () => {
    const list = slotsOf({ [DAY]: { clips: [clip('a', 0, 80000)] }, [NEXT]: { clips: [clip('b', 100, 50)] } }, LENGTH)

    assert.deepEqual(
        list.slice(0, 3).map(({ id, start, end }) => [id, start - zero, end - zero]),
        [
            ['a', 0, 80000],
            [null, 80000, LENGTH + 100],
            ['b', LENGTH + 100, LENGTH + 150],
        ],
    )
})

test('границы для элементов — целые секунды внутри ролика', () => {
    const [, first] = spansOf(slots(clip('a', 100.3, 50.4)))

    assert.deepEqual(first, { from: zero + 101, to: zero + 150 })
})

test('элемент через границу принадлежит ролику, над которым его больше', () => {
    const list = slots(clip('a', 100, 100), clip('b', 200, 100))

    assert.equal(slotOf(layer(1, 180, 50), list)?.id, 'b')
    assert.deepEqual(
        layersOver([layer(1, 180, 50), layer(2, 110, 20)], list, 'a').map(({ id }) => id),
        [2],
    )
})

test('ролик двигают — его элементы едут с ним, остальные стоят', () => {
    const before = slots(clip('a', 100, 100), clip('b', 500, 100))
    const after = slots(clip('a', 300, 100), clip('b', 500, 100))

    assert.deepEqual(places(followClips([layer(1, 120, 30), layer(2, 510, 30)], before, after)), [
        [1, 320, 30],
        [2, 510, 30],
    ])
})

test('ролик удалили — элементы на месте', () => {
    const layers = [layer(1, 120, 30)]

    assert.deepEqual(followClips(layers, slots(clip('a', 100, 100)), slots()), layers)
})

test('обрезка: на всю длину тянется, короткий стоит, не влез — обрезается', () => {
    const before = slots(clip('a', 100, 100))
    const layers = [layer(1, 100, 100), layer(2, 110, 20, 2), layer(3, 130, 60, 3)]

    assert.deepEqual(places(followClips(layers, before, slots(clip('a', 100, 60)))), [
        [1, 100, 60],
        [2, 110, 20],
        [3, 130, 30],
    ])
    assert.deepEqual(places(followClips(layers, before, slots(clip('a', 100, 200)))), [
        [1, 100, 200],
        [2, 110, 20],
        [3, 130, 60],
    ])
})

test('обрезали начало: короткий элемент стоит над тем же кадром', () => {
    const before = slots(clip('a', 100, 100))

    assert.deepEqual(places(followClips([layer(1, 150, 20)], before, slots(clip('a', 130, 70, 30)))), [[1, 150, 20]])
})

test('заставка меняет длину вместе с элементом на всю длину', () => {
    const before = slots(clip('a', 0, 100), clip('b', 200, 100))
    const layers = [layer(1, 100, 100), layer(2, 110, 20, 2)]

    assert.deepEqual(places(followClips(layers, before, slots(clip('a', 0, 100), clip('b', 300, 100)))), [
        [1, 100, 200],
        [2, 110, 20],
    ])
})

test('элементы съехались на одном слое — места нет', () => {
    const before = slots(clip('a', 100, 100))
    const layers = [layer(1, 100, 30), layer(2, 400, 30)]

    assert.equal(followClips(layers, before, slots(clip('a', 390, 100))), null)
    assert.ok(followClips([layers[0]!, { ...layers[1]!, track: 2 }], before, slots(clip('a', 390, 100))))
})

test('«Следующий»: элементы следующего едут под LIVE, над пропущенным пропадают, дальше стоят', () => {
    const [a, b, c] = [clip('a', 100, 100), clip('b', 300, 50), clip('c', 400, 50)]
    const before = slots(a, b, c)
    const after = slots({ ...a, duration: 40.5, out: 40.5 }, { ...b, start: 140.5 }, c)
    const layers = [
        layer(1, 130, 60), // идёт на LIVE
        layer(2, 150, 20, 2), // остаток прерванного
        layer(3, 210, 80), // над заставкой
        layer(4, 300, 20), // над следующим
        layer(5, 405, 20), // дальше
    ]

    assert.deepEqual(places(followClips(layers, before, after, { played: 'b' })), [
        [1, 130, 11],
        [4, 141, 20],
        [5, 405, 20],
    ])
})

test('ролик под LIVE перескочил через чужой: элементы чужого остаются', () => {
    const [b, c] = [clip('b', 300, 50), clip('c', 600, 100)]
    const layers = [layer(1, 320, 30), layer(2, 200, 20), layer(3, 295, 20, 2), layer(4, 400, 20), layer(5, 610, 20)]
    const moved = followClips(layers, slots(b, c), slots({ ...c, start: 150 }, b), { played: 'c' })

    assert.deepEqual(places(moved), [
        [1, 320, 30],
        [3, 295, 20],
        [4, 400, 20],
        [5, 160, 20],
    ])
})

test('ролик пустили с середины: показанное до LIVE остаётся', () => {
    const b = clip('b', 600, 200)
    const layers = [layer(1, 120, 20), layer(2, 170, 60), layer(3, 300, 20)]
    const moved = followClips(layers, slots(b), slots({ ...b, start: 100 }), { played: 'b', now: zero + 200 })

    assert.deepEqual(places(moved), [
        [1, 120, 20],
        [2, 170, 30],
    ])
})

test('перемотка и «С середины»: прошлое элементов обрезано по LIVE, показанному они не мешают', () => {
    const [a, b] = [clip('a', 0, 100), clip('b', 100, 200)]
    const layers = [layer(1, 70, 30), layer(2, 100, 60), layer(3, 160, 40), layer(4, 105, 10, 2), layer(5, 120, 10, 2)]
    const after = slots({ ...a, duration: 60 }, { ...b, start: 60 })

    // Второй ещё идёт, четвёртый до перемотки показал пять секунд, пятый не вышел.
    assert.deepEqual(places(followClips(layers, slots(a, b), after, { played: 'b', now: zero + 110 })), [
        [1, 70, 30],
        [2, 110, 10],
        [3, 120, 40],
        [4, 105, 5],
    ])
    const filler = [layer(1, 120, 30), layer(2, 600, 100)]

    assert.deepEqual(
        places(
            followClips(filler, slots({ ...b, start: 600 }), slots({ ...b, start: 100 }), {
                played: 'b',
                now: zero + 150.5,
            }),
        ),
        [
            [1, 120, 30],
            [2, 151, 49],
        ],
    )
})

test('дробный сдвиг: длина элементов прежняя', () => {
    const b = clip('b', 300, 100)
    const layers = [layer(1, 300, 30), layer(2, 370, 30), layer(3, 340, 30, 2), layer(4, 370, 30, 2)]

    assert.deepEqual(places(followClips(layers, slots(b), slots({ ...b, start: 150.3 }), { played: 'b' })), [
        [1, 151, 30],
        [2, 220, 30],
        [3, 191, 30],
        // Перед ним вплотную другой элемент: встать раньше некуда.
        [4, 221, 29],
    ])
})

test('ролик не поставлен: находим правки его элементов, остальные не трогаем', () => {
    const list = slots(clip('a', 100, 100), clip('b', 300, 100))
    const change = (id: number, from: number, to: number) => ({
        id,
        before: layer(id, from, 20),
        after: layer(id, to, 20),
    })
    const changes = [change(1, 700, 110), change(2, 800, 320), { ...change(3, 900, 0), after: null }]

    assert.deepEqual(changesOver(changes, list, new Set(['a'])), [changes[0]])
    assert.deepEqual(changesOver(changes, list, new Set()), [])
})

test('повтор: копии стоят от начала ролика, лишнее обрезается', () => {
    const over = [layer(1, 0, 20), layer(2, 30, 30), layer(3, 80, 10)].map((item) => ({
        ...item,
        start: item.start - zero,
    }))
    const slot = slots(clip('r', 200, 50)).find(({ id }) => id === 'r')!
    let id = 10

    assert.deepEqual(places(copiesOver(over, slot, () => id++)), [
        [10, 200, 20],
        [11, 230, 20],
    ])
})

test('остаток короче пяти секунд встаёт у края ролика', () => {
    const [, slot] = slots(clip('a', 100, 50))

    assert.deepEqual(places([fitInto(layer(1, 147, 20), slot!)]), [[1, 145, 5]])
})

test('старое время ищем в надписи целиком', () => {
    const say = (text: string): Layer => ({ ...layer(1, 100, 30), look: { ...textLook(), text } })

    assert.ok(withTime([say('Начало в 9:05')], '09:05', zero))
    assert.ok(withTime([say('В 19.00!')], '19:00', zero))
    assert.equal(withTime([say('Счёт 119:001')], '19:00', zero), undefined)
    assert.equal(withTime([say('Начало в 19:00')], '19:00', zero + 500), undefined)
})
