import assert from 'node:assert/strict'
import test from 'node:test'

import { type LayerBox, shapeBox, type Size } from '../layerPicture.ts'
import {
    type Layer,
    type LayerLook,
    moveLayers,
    pictureLook,
    resizeLayer,
    shapeLook,
    snapInside,
    snappedTo,
    snapTargets,
    stretchLine,
    stretchTo,
    textLook,
} from '../layers.ts'
import {
    type FrameBox,
    frameTargets,
    isLine,
    snapEnd,
    snapMove,
    snapResize,
    toFrameBox,
} from '../panels/layer/placement.ts'
import { snapsOf } from '../snap.ts'

const limits = { from: 50, to: 900 }
const spans = [
    { from: 0, to: 400 },
    { from: 400, to: 900 },
]
const borders = { spans, tolerance: 8 }
const tracks = [
    { id: 2, name: 'Верх' },
    { id: 1, name: 'Низ' },
]
const layer = (id: number, start: number, duration: number, track = 1): Layer => ({
    id,
    track,
    name: tracks.find((item) => item.id === track)!.name,
    start,
    duration,
    look: textLook(),
})
const starts = (list: Layer[] | null) => list?.map(({ start }) => start)

test('побеждает ближайшая цель, дальше допуска не прилипает', () => {
    assert.equal(snapsOf([10, 30], [14, 28], 5)[0]!.target, 28)
    assert.deepEqual(snapsOf([10], [16], 5), [])
})

// Время

test('перенос: любой край прилипает к элементу на другом слое', () => {
    const own = layer(1, 100, 30)
    const layers = [own, layer(2, 200, 50, 2)]
    const to = (shift: number) => starts(moveLayers([own], { shift, rows: 0 }, layers, tracks, limits, borders))

    assert.deepEqual(to(96.6), [200])
    assert.deepEqual(to(64), [170])
    assert.deepEqual(to(155), [250])
    assert.deepEqual(to(120.4), [220])
})

test('группа прилипает целиком и сохраняет расстояния', () => {
    const group = [layer(1, 100, 30), layer(2, 140, 30)]
    const layers = [...group, layer(3, 300, 50, 2)]

    assert.deepEqual(starts(moveLayers(group, { shift: 157, rows: 0 }, layers, tracks, limits, borders)), [260, 300])
})

test('занятое место, граница ролика и LIVE важнее прилипания', () => {
    const own = layer(1, 100, 30)
    // Ближняя цель — начало элемента на другом слое, но там встать мешает сосед.
    const layers = [own, layer(2, 200, 50), layer(3, 172, 20, 2)]

    assert.deepEqual(starts(moveLayers([own], { shift: 71, rows: 0 }, layers, tracks, limits, borders)), [170])
    assert.deepEqual(
        starts(moveLayers([own], { shift: -58, rows: 0 }, [own, layer(4, 20, 27, 2)], tracks, limits, borders)),
        [50],
    )
    assert.equal(resizeLayer(layer(5, 350, 30), 'end', 404, [layer(6, 405, 30, 2)], limits, borders).duration, 50)
})

test('край прилипает к элементу на другом слое, но элемент не короче 5 секунд', () => {
    const own = layer(1, 100, 30)
    const layers = [own, layer(2, 103, 44, 2)]

    assert.equal(resizeLayer(own, 'end', 142.3, layers, limits, borders).duration, 47)
    assert.equal(resizeLayer(own, 'end', 104, layers, limits, borders).duration, 5)
})

test('копия прилипает и к оригиналу', () => {
    const own = layer(1, 100, 30)
    const copy = { ...own, id: 9 }

    assert.deepEqual(starts(moveLayers([copy], { shift: 33, rows: 0 }, [own], tracks, limits, borders)), [130])
})

test('новое место прилипает концом, но не выходит из свободного', () => {
    const room = { from: 50, to: 200 }

    assert.deepEqual(stretchTo(80, 131, room, [133], 8), { start: 80, end: 133 })
    assert.deepEqual(stretchTo(80, 198, room, [203], 8), { start: 80, end: 200 })
    assert.deepEqual(stretchTo(80, 82, room, [83], 8), { start: 80, end: 85 })
    assert.equal(snapInside(52, room, [49, 57], 8), 57)
})

test('линия видна, только когда край встал на цель рядом с указателем', () => {
    const targets = snapTargets([layer(1, 200, 50)], spans)

    assert.equal(snappedTo([197, 227], [200, 230], targets, 8), 200)
    assert.equal(snappedTo([190, 220], [190, 220], targets, 8), null)
    // Место занято, элемент ушёл далеко от указателя.
    assert.equal(snappedTo([230, 260], [250, 280], targets, 8), null)
})

test('линия у нового места стоит только на его начале или конце', () => {
    const room = { from: 50, to: 200 }
    const line = (time: number, targets: number[]) =>
        stretchLine(stretchTo(197, time, room, targets, 1), time, 197, targets, 1)

    // Место сдвинулось на 195–200: начало ушло от цели.
    assert.equal(line(199, [197]), null)
    assert.equal(line(150, [197]), 197)
    assert.equal(line(140.5, [197, 141]), 141)
})

// Кадр

const canvas: Size = [1000, 500]
const near = { x: 1.5, y: 3 }
const other: FrameBox = { left: 10, top: 20, width: 20, height: 40 }
const targets = frameTargets([other])
const rect = (change: Partial<LayerLook>): LayerLook => ({ ...shapeLook('rect'), ...change })
const boxOf = (look: LayerLook, box: LayerBox = shapeBox(look, canvas)) => toFrameBox(box, canvas)

test('перенос на кадре: края и центр прилипают по каждой оси отдельно', () => {
    const look = rect({ x: 60, y: 70, w: 10, h: 10 })
    const move = (x: number, y: number) => snapMove(look, { x, y }, boxOf(look), targets, near)

    const edge = move(-29, 0)
    assert.equal(edge.look.x, 30)
    assert.deepEqual(edge.guides, { x: 30, y: null })

    const center = move(-14, -26)
    assert.deepEqual([center.look.x, center.look.y], [45, 45])
    assert.deepEqual(center.guides, { x: 50, y: 50 })

    assert.deepEqual(move(3, 5).guides, { x: null, y: null })
})

test('направляющей нет, если до цели элемент не дошёл', () => {
    const look = rect({ x: 60, y: 70, w: 10, h: 10 })
    const far = frameTargets([{ left: 96, top: 0, width: 4, height: 4 }])
    const { look: moved, guides } = snapMove(look, { x: 36, y: 0 }, boxOf(look), far, near)

    assert.equal(moved.x, 95)
    assert.equal(guides.x, null)
})

test('размер: прямоугольник прилипает двумя сторонами, картинка сохраняет форму', () => {
    const look = rect({ x: 5, y: 4, w: 10, h: 10 })
    const both = snapResize(look, { x: 14, y: 34 }, { box: boxOf(look), width: 10 }, canvas, targets, near)

    assert.deepEqual([both.look.w, both.look.h], [25, 46])
    assert.deepEqual(both.guides, { x: 30, y: 50 })

    const picture = { ...pictureLook({ path: 'a.png', name: 'a.png' }), x: 5, y: 10, w: 10 }
    const box = { left: 5, top: 10, width: 10, height: 20 }
    const wide = snapResize(picture, { x: 14.6, y: 0 }, { box, width: 10 }, canvas, targets, near)

    assert.equal(wide.look.w, 25)
    assert.deepEqual(wide.guides, { x: 30, y: 60 })
    const tall = snapResize(picture, { x: 9.4, y: 0 }, { box, width: 10 }, canvas, targets, near)

    assert.equal(tall.look.w, 20)
    assert.deepEqual(tall.guides, { x: null, y: 50 })
})

test('конец линии прилипает, с Shift важнее 45°', () => {
    const look = shapeLook('line')
    assert.ok(isLine(look))
    const pull = (straight: boolean) => snapEnd(look, 'end', { x: 51, y: 41 }, straight, canvas, targets, near)

    assert.deepEqual([pull(false).look.line!.x2, pull(false).look.line!.y2], [50, 40])
    assert.deepEqual(pull(false).guides, { x: 50, y: 40 })
    assert.deepEqual(pull(true).guides, { x: null, y: null })
    const { x1, y1, x2, y2 } = pull(true).look.line!

    assert.ok(Math.abs(Math.abs(x2 - x1) * 10 - Math.abs(y2 - y1) * 5) < 1e-6)
})
