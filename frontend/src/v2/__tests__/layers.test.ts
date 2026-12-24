import assert from 'node:assert/strict'
import test from 'node:test'

import {
    changeTracks,
    copySpot,
    cropToSpan,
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
    pictureLook,
    placeSpan,
    plateOf,
    replacePicture,
    resizeLayer,
    roomAt,
    shiftLayers,
    spotAt,
    stretchTo,
    textLook,
    toAppointment,
    toLayer,
    toSettings,
    tracksOf,
    withChanges,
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

const spans = [
    { from: 0, to: 200 },
    { from: 201, to: 260 },
    { from: 260, to: 600 },
]

test('элемент не ставится и не растягивается через границу ролика', () => {
    assert.equal(spotAt([], 1, 198, limits, spans), 195)
    assert.deepEqual(placeSpan([], { track: 1, start: 190 }, limits, spans), { start: 190, duration: 10 })
    assert.equal(roomAt([], 1, 200, limits, spans), null)
    assert.equal(firstSpot([layer(1, 50, 150)], 1, limits, spans), 201)
    assert.equal(resizeLayer(layer(1, 100, 30), 'end', 400, [], limits, { spans }).duration, 100)
    assert.equal(resizeLayer(layer(1, 220, 30), 'start', 100, [], limits, { spans }).start, 201)
})

test('край прилипает к границе ролика', () => {
    const borders = { spans, tolerance: 8 }
    const layers = [layer(1, 100, 30), layer(2, 140, 10)]
    const to = (shift: number) => starts(moveLayers([layers[0]!], { shift, rows: 0 }, layers, tracks, limits, borders))

    assert.equal(resizeLayer(layer(3, 100, 30), 'end', 194, [], limits, borders).duration, 100)
    assert.deepEqual(to(65), [[170, 1]])
    assert.deepEqual(to(-3), [[97, 1]])
    assert.deepEqual(to(80), [[170, 1]])
})

test('старый элемент через границу обрезается при первой правке', () => {
    const old = layer(1, 150, 80)

    assert.deepEqual(cropToSpan(old, spans), { ...old, duration: 50 })
    assert.deepEqual(moveLayers([old], { shift: -10, rows: 0 }, [old], tracks, limits, { spans }), [
        { ...old, start: 140, duration: 50 },
    ])
})

test('копия встаёт следом, потом в начало следующего ролика, а занято — дальше', () => {
    const at = (own: Layer, ...others: Layer[]) => copySpot(own, [own, ...others], limits, spans)

    assert.deepEqual(at(layer(1, 100, 30)), { start: 130, duration: 30 })
    assert.deepEqual(at(layer(1, 180, 20)), { start: 201, duration: 20 })
    assert.deepEqual(at(layer(1, 100, 100)), { start: 201, duration: 59 })
    assert.deepEqual(at(layer(1, 100, 30), layer(2, 140, 20)), { start: 160, duration: 30 })
    assert.equal(at(layer(1, 580, 20)), null)
})

test('после смены типа прежний текст возвращается', () => {
    const look = { ...textLook(), text: 'Скидка' }

    assert.equal(withKind(withKind(look, 'shape'), 'text').text, 'Скидка')
})

test('замена картинки не двигает графику, а текст становится графикой внутри кадра', () => {
    const picture = { path: 'b.png', name: 'b.png' }
    const place = { x: 85, y: -20, w: 55 }
    const graphic = { ...pictureLook({ path: 'a.png', name: 'a.png' }), ...place }

    assert.deepEqual(replacePicture(graphic, picture), { ...graphic, picture })
    const { kind, x, y, w } = replacePicture({ ...textLook(), ...place, y: 90 }, picture)

    assert.deepEqual({ kind, x, y, w }, { kind: 'graphic', x: 60, y: 65, w: 30 })
})

test('фигура под текстом и сама фигура помнятся отдельно', () => {
    const look = { ...textLook(), plate: 'none' as const, shape: 'circle' as const }
    const shape = withKind(look, 'shape')

    assert.equal(shape.shape, 'circle')
    assert.equal(plateOf(withKind(shape, 'text')), 'none')
})

test('старый текст без выбора фигуры стоит в прямоугольнике, выбранная читается обратно', () => {
    const read = (own: Layer) => {
        const settings = JSON.parse(
            JSON.stringify(toSettings(own, { source: 'a.png', position: [0, 0], size: [2, 2] })),
        )

        return toLayer({ layer: own.id, name: own.name, settings, appointments: [toAppointment(own, 0)] }, 0)!.look
    }
    const own = layer(1, 100, 30)

    // Раньше этот текст был кругом: на его вид это не влияет.
    assert.equal(plateOf(read({ ...own, look: { ...textLook(), shape: 'circle' } })), 'rect')
    assert.equal(plateOf(read({ ...own, look: { ...textLook(), plate: 'circle' } })), 'circle')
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

test('элемент короче пяти секунд не налезает на соседа и дублируется', () => {
    const [near, short] = [layer(1, 100, 50), layer(2, 150, 3)]
    const layers = [near, short]

    assert.deepEqual(resizeLayer(short, 'start', 151, layers, limits), short)
    assert.deepEqual(resizeLayer(short, 'start', 140, [short], limits), layer(2, 140, 13))
    assert.deepEqual(copySpot(short, layers, limits), { start: 153, duration: 3 })
})

test('перетаскивание меняет место, а текст и название слоя из другого окна оставляет', () => {
    const now = { ...layer(1, 100, 30), name: 'Скидки', look: { ...textLook(), text: 'Новый' } }

    assert.deepEqual(withChanges([now], [layer(1, 200, 40)]), [{ ...now, start: 200, duration: 40 }])
    assert.deepEqual(withChanges([now], [layer(1, 200, 40, 2)]), [
        { ...now, start: 200, duration: 40, track: 2, name: 'Верх' },
    ])
})

test('правка пустых слоёв не трогает чужие и не возвращает удалённые', () => {
    const track = (id: number, name = `Слой ${id}`) => ({ id, name })
    const now = [track(2), track(3)]

    assert.deepEqual(changeTracks(now, [track(2)], [track(2), track(4)]), [...now, track(4)])
    assert.deepEqual(changeTracks(now, [track(1), track(2)], [track(1)]), [track(3)])
    assert.deepEqual(changeTracks(now, [track(1), track(2)], [track(1, 'а'), track(2, 'б')]), [track(3), track(2, 'б')])
})
