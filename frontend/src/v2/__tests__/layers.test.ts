import assert from 'node:assert/strict'
import test from 'node:test'

import {
    firstSpot,
    isCrowded,
    type Layer,
    layerCount,
    type LayerRecord,
    layerTime,
    layerPoint,
    moveLayers,
    newTrack,
    OVERLAY_FOLDER,
    overlayFolder,
    placeSpan,
    resizeLayer,
    shiftLayers,
    spotAt,
    stretchTo,
    textLook,
    toAppointment,
    toLayer,
    toSettings,
    tracksOf,
    withKind,
} from '../layers.ts'

const limits = { from: 50, to: 600 }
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
const starts = (list: Layer[] | null) => list?.map(({ start, track }) => [start, track])

test('время слоя переходит через сутки', () => {
    const late = layerTime({ date: '2026-12-31', seconds: 86390 })

    assert.deepEqual(layerPoint(late + 20), { date: '2027-01-01', seconds: 10 })
})

test('слой после полуночи получает следующую дату и читается обратно', () => {
    const dayStart = 6 * 3600
    const own = { ...layer(7, layerTime({ date: '2026-12-23', seconds: 19 * 3600 }), 30, 2) }
    const appointment = toAppointment(own, dayStart)
    const settings = toSettings(own, { source: 'a.png', position: [0, 0], size: [2, 2] })

    assert.equal(appointment.date, '2026-12-24')
    assert.equal(appointment.start_time, '01:00:00')
    assert.deepEqual(toLayer({ layer: 7, name: own.name, settings, appointments: [appointment] }, dayStart), own)
})

test('чужой слой не читается', () => {
    const record: LayerRecord = { layer: 1, name: '', settings: { source: 'a.png' }, appointments: [] }

    assert.equal(toLayer(record, 0), null)
})

test('дорожки идут сверху вниз, название берётся у слоёв', () => {
    assert.deepEqual(tracksOf([layer(1, 100, 30)], [{ id: 1, name: 'Старое' }, tracks[0]!]), tracks)
    assert.deepEqual(newTrack([{ id: 5, name: 'Слой 2' }]), { id: 6, name: 'Слой 1' })
})

test('нажатие ставит слой с шагом 5 секунд, но не в занятое и не левее LIVE', () => {
    const layers = [layer(1, 100, 30)]

    assert.equal(spotAt(layers, 1, 62, limits), 60)
    assert.equal(spotAt(layers, 1, 110, limits), null)
    assert.equal(spotAt(layers, 1, 40, limits), null)
    assert.deepEqual(placeSpan(layers, { track: 1, start: 80 }, limits), { start: 80, duration: 20 })
    assert.equal(firstSpot([layer(1, 50, 30)], 1, limits), 80)
})

test('протянуть можно в обе стороны, не короче 5 секунд', () => {
    const room = { from: 50, to: 100 }

    assert.deepEqual(stretchTo(80, 61, room), { start: 60, end: 80 })
    assert.deepEqual(stretchTo(80, 300, room), { start: 80, end: 100 })
    assert.deepEqual(stretchTo(100, 100, room), { start: 95, end: 100 })
})

test('край упирается в соседа, LIVE и 5 секунд', () => {
    const layers = [layer(1, 100, 30), layer(2, 150, 30)]

    assert.equal(resizeLayer(layers[0]!, 'end', 400, layers, limits).duration, 50)
    assert.equal(resizeLayer(layers[0]!, 'end', 0, layers, limits).duration, 5)
    assert.equal(resizeLayer(layers[0]!, 'start', 0, layers, limits).start, 50)
    const live = layer(3, 20, 60)
    assert.equal(resizeLayer(live, 'start', 60, [live], limits), live)
    assert.equal(resizeLayer(live, 'end', 0, [live], limits).duration, 35)
})

test('занятое место: слой встаёт рядом', () => {
    const layers = [layer(1, 100, 30), layer(2, 200, 50)]

    assert.deepEqual(starts(moveLayers([layers[0]!], { shift: 90, rows: 0 }, layers, tracks, limits)), [[170, 1]])
    assert.deepEqual(starts(moveLayers([layers[0]!], { shift: 90, rows: 1 }, layers, tracks, limits)), [[190, 2]])
    assert.deepEqual(starts(moveLayers([layers[0]!], { shift: -500, rows: 5 }, layers, tracks, limits)), [[50, 2]])
})

test('группа сохраняет расстояние, а вместе с роликом не ищет места рядом', () => {
    const layers = [layer(1, 100, 30), layer(2, 140, 30, 2), layer(3, 200, 30)]
    const group = layers.slice(0, 2)

    assert.deepEqual(starts(moveLayers(group, { shift: 80, rows: 0 }, layers, tracks, limits)), [
        [170, 1],
        [210, 2],
    ])
    assert.equal(shiftLayers(group, { shift: 80, rows: 0 }, layers, tracks, limits), null)
})

test('после смены типа прежний текст возвращается', () => {
    const look = { ...textLook(), text: 'Скидка' }

    assert.equal(withKind(withKind(look, 'shape'), 'text').text, 'Скидка')
})

test('число элементов', () => {
    assert.deepEqual([1, 2, 5, 11, 21].map(layerCount), [
        '1 элемент',
        '2 элемента',
        '5 элементов',
        '11 элементов',
        '21 элемент',
    ])
})

test('одновременно в эфире не больше 32 элементов', () => {
    const one = (id: number, start: number, missing?: true): Layer => ({
        id,
        track: id,
        name: '',
        start,
        duration: 30,
        look: textLook(),
        ...(missing && { missing }),
    })
    const full = Array.from({ length: 32 }, (_, index) => one(index + 1, 100))
    const added = new Set([33])

    assert.equal(isCrowded([...full, one(33, 129)], full, added), true)
    // Встык и заглушка не мешают.
    assert.equal(isCrowded([...full, one(33, 130)], full, added), false)
    assert.equal(isCrowded([...full, one(33, 100, true)], full, added), false)
    assert.equal(isCrowded([...full.slice(1), one(1, 100, true), one(33, 100)], full, added), false)
    // Если тесно уже было, сдвиг в том же месте ничего не портит.
    assert.equal(isCrowded([...full, one(33, 110)], [...full, one(33, 100)], added), false)
    assert.equal(isCrowded([...full, one(33, 110)], [...full, one(33, 500)], added), true)
})

test('у каждого канала своя папка картинок', () => {
    assert.notEqual(overlayFolder(1), overlayFolder(2))
    assert.ok(overlayFolder(1).startsWith(`${OVERLAY_FOLDER}/`))
})
