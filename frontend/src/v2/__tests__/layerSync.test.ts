import assert from 'node:assert/strict'
import test from 'node:test'

import { createLayerDrafts } from '../drafts.ts'
import { blankPicture, type Layer, type LayerRecord, pictureLook, present, textLook, toAppointment } from '../layers.ts'
import {
    airProblem,
    removeCommand,
    recordOf,
    leaverOf,
    joinCommand,
    alongWith,
    awaitsFile,
    changesOf,
    clearCommand,
    diffLayers,
    drawCommand,
    expiredLayers,
    forgetInSteps,
    idlePictures,
    isEdited,
    isOutdated,
    joinSteps,
    keepEmptied,
    type LayerCommand,
    type LayersState,
    mergeServer,
    newestChanges,
    pendingTasks,
    readLayers,
    refusalText,
    renameCommand,
    renameInSteps,
    renamePicture,
    retryStale,
    returnLayers,
    reverseLayers,
    revertLayers,
    samePicture,
    scheduleCommand,
    settleForeign,
    stampChanges,
    takeChanges,
    taskFor,
} from '../layerSync.ts'
import { createClip } from '../schedule.ts'

const DAY_START = 6 * 3600
const picture = { source: '00-assets/overlays/a.png', position: [10, 20], size: [100, 50] } as const
const placed = { source: picture.source, position: [10, 20] as [number, number], size: [100, 50] as [number, number] }
const layer = (id: number, start = 100, changes: Partial<Layer> = {}): Layer => ({
    id,
    track: 1,
    name: 'Слой 1',
    start,
    duration: 30,
    look: textLook(),
    ...changes,
})
const empty = (layers: Layer[] = []): LayersState => ({ layers, base: {}, sent: {} })

/** Сервер в памяти: принимает команды и отвечает списком слоёв, поля в котором идут по алфавиту. */
function createServer() {
    const records = new Map<number, LayerRecord>()
    const sorted = (value: unknown): unknown =>
        value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(
                  Object.entries(value)
                      .sort(([a], [b]) => a.localeCompare(b))
                      .map(([key, item]) => [key, sorted(item)]),
              )
            : value

    return {
        run(command: LayerCommand) {
            const { layer: id } = command

            if (command.action === 'clear') records.delete(id)
            else if (command.action === 'schedule') records.get(id)!.appointments = command.appointments
            else {
                const settings = { ...command.settings, action: 'take', at: 0, layer: id }
                const { appointments = [] } = records.get(id) ?? {}

                records.set(id, { layer: id, name: command.name, settings, appointments })
            }
        },
        records: () => sorted([...records.values()].map(sorted)) as LayerRecord[],
        read: () => readLayers([...records.values()].map(sorted) as LayerRecord[], DAY_START),
    }
}

/** Отправляет все правки, пока не останется ни одной, и возвращает, какими командами. */
function sync(state: LayersState, server: ReturnType<typeof createServer>, now = 0) {
    const actions: string[] = []

    for (let step = 0; step < 50; step++) {
        const [next] = pendingTasks(state)
        if (!next) return actions
        const { id, task } = next
        const want = state.layers.find((item) => item.id === id)!
        const seen = state.base[id]
        const drawn = () => (want.missing ? blankPicture(want.look) : placed)
        const build = () => {
            if (task === 'clear') return { target: id, ...removeCommand(id, state.base, DAY_START) }
            if (task === 'rename') return { target: id, ...renameCommand(want, seen!) }
            if (task === 'schedule') return { target: id, ...scheduleCommand(want, seen!, DAY_START, state.base) }
            const leaver = leaverOf(want, state, now)
            if (leaver !== null) return { target: leaver, ...removeCommand(leaver, state.base, DAY_START) }
            const joined = seen ? null : joinCommand(want, drawn(), state.base, DAY_START)
            const taken = !seen && Object.values(state.base).some((item) => recordOf(item) === id)

            return { target: id, ...(joined ?? drawCommand(want, seen, drawn(), taken ? id + 1000 : id)) }
        }
        const { target, command, after } = build()

        server.run(command)
        actions.push(command.action)
        Object.assign(state.base, alongWith(command, state.base, target))
        if (after) state.base[target] = after
        else delete state.base[target]
    }
    throw new Error('правки не кончаются')
}

test('новый слой сначала записывается, потом получает время, и сервер возвращает ровно его', () => {
    const server = createServer()
    const state = empty([layer(1)])

    assert.deepEqual(sync(state, server), ['save', 'schedule'])
    assert.deepEqual(server.read()[1]!.layer, layer(1))
    const merged = mergeServer(state, server.read())
    assert.deepEqual([merged.changed, merged.foreign, pendingTasks(merged)], [[], {}, []])
})

test('перенос по времени не перезаписывает слой, название не меняет настройки', () => {
    const server = createServer()
    const state = empty([layer(1)])
    sync(state, server)
    const { settings } = state.base[1]!

    state.layers = [layer(1, 200)]
    assert.deepEqual(sync(state, server), ['schedule'])
    state.layers = [layer(1, 200, { name: 'Скидка' })]
    assert.equal(taskFor(state.layers[0], state.base[1]), 'rename')
    assert.deepEqual(sync(state, server), ['save'])
    assert.equal(state.base[1]!.settings, settings)
    assert.deepEqual(server.read()[1]!.layer, layer(1, 200, { name: 'Скидка' }))
    state.layers = [layer(1, 200, { name: 'Скидка', track: 2 })]
    assert.equal(taskFor(state.layers[0], state.base[1]), 'draw')
    state.layers = []
    assert.deepEqual(sync(state, server), ['clear'])
    assert.deepEqual(server.read(), {})
})

test('удаления уходят раньше новых слоёв', () => {
    const state = empty([layer(1)])
    sync(state, createServer())
    state.layers = [layer(2)]

    assert.deepEqual(pendingTasks(state), [
        { id: 1, task: 'clear' },
        { id: 2, task: 'draw' },
    ])
})

test('слой без своих правок становится как на сервере, свои правки остаются', () => {
    const server = createServer()
    const state = empty([layer(1), layer(2, 200, { track: 2 })])
    sync(state, server)
    server.run(scheduleCommand(layer(1, 300), state.base[1]!, DAY_START).command)
    state.layers = [layer(1), layer(2, 250, { track: 2 }), layer(3, 400)]
    const merged = mergeServer(state, server.read())

    assert.deepEqual(
        merged.layers.map(({ id, start }) => [id, start]),
        [
            [1, 300],
            [2, 250],
            [3, 400],
        ],
    )
    assert.deepEqual([merged.changed, merged.foreign], [[1], {}])
})

test('слой изменили и здесь, и на сервере: выбирает человек', () => {
    const server = createServer()
    const state = empty([layer(1), layer(2, 200, { track: 2 })])
    sync(state, server)
    server.run(scheduleCommand(layer(1, 300), state.base[1]!, DAY_START).command)
    server.run(clearCommand(2).command)
    state.layers = [layer(1, 500), layer(2, 600, { track: 2 })]
    const merged = mergeServer(state, server.read())

    assert.deepEqual(Object.keys(merged.foreign), ['1', '2'])
    assert.deepEqual(merged.layers, state.layers)
    const theirs = settleForeign(merged, merged.foreign, 'theirs')
    assert.deepEqual([theirs.layers, pendingTasks(theirs)], [[layer(1, 300)], []])
    const mine = settleForeign(merged, merged.foreign, 'mine')
    assert.deepEqual(sync(mine, server), ['schedule', 'save', 'schedule'])
    assert.deepEqual(server.read()[1]!.layer, layer(1, 500))
})

test('ответ на свою команду потерялся: это не чужая правка', () => {
    const server = createServer()
    const state = empty([layer(1)])
    const { command, after } = drawCommand(layer(1), undefined, placed)

    server.run(command)
    const unknown = mergeServer(state, server.read())
    assert.deepEqual(Object.keys(unknown.foreign), ['1'])
    const known = mergeServer({ ...state, sent: { 1: after } }, server.read())
    assert.deepEqual([known.foreign, pendingTasks(known)], [{}, [{ id: 1, task: 'schedule' }]])
})

test('чужие слои и слои без показа не показываются, старые остатки убираются', () => {
    const HOUR = 3600_000
    const clock = Date.parse('2026-12-23')
    const [old, recent] = [(clock - 2 * HOUR) * 1000, (clock - HOUR / 2) * 1000]
    const server = createServer()
    for (const id of [old, recent]) server.run(drawCommand(layer(id), undefined, placed).command)
    const now = 30 * 86400
    const gone = layer(5, now - 7 * 86400 - 30)
    const kept = layer(6, now - 7 * 86400 - 29)
    for (const item of [gone, kept]) sync(empty([item]), server)
    const foreign = { layer: 7, name: '', settings: { source: 'logo.png' }, appointments: [toAppointment(gone, 0)] }
    const records = [...(Object.values(server.records()) as LayerRecord[]), foreign]
    const options = { now, clock, dayStart: DAY_START, skip: new Set<number>() }

    assert.deepEqual(expiredLayers(records, options).sort(), [5, old].sort())
    assert.deepEqual(expiredLayers(records, { ...options, skip: new Set([5]) }), [old])
    assert.deepEqual(
        mergeServer(empty(), readLayers(records, DAY_START)).layers.map(({ id }) => id),
        [5, 6],
    )
})

test('черновик закрытого окна продолжает с того же места и не трогает свои правки', () => {
    const items = new Map<string, string>()
    const storage = {
        get length() {
            return items.size
        },
        key: (index: number) => [...items.keys()][index] ?? null,
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => void items.set(key, value),
        removeItem: (key: string) => void items.delete(key),
    } as Storage
    const server = createServer()
    const before = empty([layer(1), layer(2, 200, { track: 2 })])
    sync(before, server)
    before.layers = [layer(1, 300), layer(3, 400)]
    createLayerDrafts('w1', () => storage).write(1, { changes: changesOf(before), savedAt: 1 })
    storage.setItem('pult-layers-draft|1|layers|w2', '{"changes":1}')

    const mine = createLayerDrafts('w3', () => storage)
    const [stored, ...rest] = mine.list(1)
    assert.deepEqual([stored!.owner, rest.length], ['w1', 0])
    const fresh = mergeServer(empty(), server.read())
    const taken = mergeServer(takeChanges(fresh, stored!.draft.changes), server.read())
    assert.deepEqual(taken.foreign, {})
    sync(taken, server)
    assert.deepEqual(
        Object.values(readLayers(server.records(), DAY_START, taken.base)).map(({ layer: { id, start } }) => [
            id,
            start,
        ]),
        [
            [1, 300],
            [3, 400],
        ],
    )

    // Окно, уже прочитавшее сервер, знает тот же показ под своим номером: двойника не остаётся.
    const other = mergeServer(empty(), server.read())
    const again = takeChanges(
        other,
        changesOf({ ...taken, layers: taken.layers.map((item) => ({ ...item, track: 3 })) }),
    )
    assert.deepEqual(again.layers.map(({ id }) => id).sort(), [1, 3])

    mine.remove(1, 'w1')
    assert.equal(items.size, 0)
})

test('на один элемент из черновиков берётся самая новая правка', () => {
    const change = (id: number, start: number, at?: number) => ({ id, want: layer(id, start), seen: null, at })
    const starts = (changes: { want: Layer | null }[]) => changes.map(({ want }) => want?.start)
    // Второе окно закрыли позже, но элемент 1 оно меняло раньше первого.
    const drafts = [
        { changes: [change(1, 500, 40)], savedAt: 40 },
        { changes: [change(1, 300, 20), change(2, 700, 60)], savedAt: 60 },
    ]

    assert.deepEqual(starts(newestChanges(drafts, [])), [500, 700])
    assert.deepEqual(starts(newestChanges([...drafts].reverse(), [])), [500, 700])
    // Своя правка новее одной чужой и старее другой.
    assert.deepEqual(starts(newestChanges(drafts, [change(1, 900, 50), change(2, 900, 50)])), [700])
    // В черновике без времени правок есть только время записи.
    assert.deepEqual(starts(newestChanges([{ changes: [change(1, 100)], savedAt: 10 }], [])), [100])

    const taken = takeChanges(empty([layer(1, 900), layer(2, 200)]), [change(1, 500, 40)])
    assert.deepEqual(starts(taken.layers.map((want) => ({ want }))), [200, 500])
})

test('время правки не меняется, пока не изменится сама правка', () => {
    const known = stampChanges(changesOf(empty([layer(1), layer(2)])), [], 10)
    const next = stampChanges(changesOf(empty([layer(1), layer(2, 300), layer(3)])), known, 20)

    assert.deepEqual(
        next.map(({ id, at }) => [id, at]),
        [
            [1, 10],
            [2, 20],
            [3, 20],
        ],
    )
})

test('файл ждёт только правок, которые на него ссылаются', () => {
    const uses = (path: string) => (item: Layer, source: unknown) => item.look.picture?.path === path || source === path
    const card = (id: number, path: string) => layer(id, 100, { look: pictureLook({ path, name: path }) })
    const seen = { layer: card(1, 'a.png'), settings: { source: 'a.png' } }
    const moved = { ...empty([card(1, 'b.png'), card(2, 'c.png')]), base: { 1: seen } }

    for (const path of ['a.png', 'b.png', 'c.png']) assert.equal(awaitsFile(moved, uses(path)), true)
    assert.equal(awaitsFile(moved, uses('d.png')), false)
    // Удаление ещё не дошло до сервера, а записанный элемент не мешает.
    assert.equal(awaitsFile({ ...empty(), base: { 1: seen } }, uses('a.png')), true)
    assert.equal(awaitsFile({ ...empty([seen.layer]), base: { 1: seen } }, uses('a.png')), false)
})

test('лишняя картинка та, которой нет ни на сервере, ни у пульта', () => {
    const files = ['o/1/a.png', 'o/1/b.png', 'o/1/c.png']
    const record = { layer: 1, name: '', settings: { source: '/data/media/o/1/a.png' } }

    assert.deepEqual(idlePictures(files, [record], new Set(['o/1/b.png']), '/data/media'), ['o/1/c.png'])
})

test('элемент без файла записывается заглушкой и в эфир не выходит', () => {
    const server = createServer()
    const gone = layer(1, 100, { look: pictureLook({ path: 'a.png', name: 'a.png' }), missing: true })

    server.run(drawCommand(gone, undefined, blankPicture(gone.look)).command)
    const [drawn] = Object.values(readLayers(server.records(), DAY_START))
    assert.equal(taskFor(gone, drawn), 'schedule')
    server.run(scheduleCommand(gone, drawn!, DAY_START).command)
    const [shown] = Object.values(readLayers(server.records(), DAY_START))
    assert.equal(taskFor(gone, shown), null)
    assert.equal(server.records()[0]!.appointments![0]!.enabled, false)
})

test('карточка без своих правок не изменена', () => {
    const origin = layer(1)

    assert.equal(isEdited({ layer: { ...origin, look: { ...origin.look } }, origin }), false)
    assert.equal(isEdited({ layer: { ...origin, look: { ...origin.look, text: 'Другой' } }, origin }), true)
    assert.equal(isEdited({ layer: origin, origin: null }), true)
})

test('отказ сервера показать элемент написан словами', () => {
    assert.match(airProblem('manual layer limit exceeded (32)'), /уже идут 32 элемента/)
    assert.match(airProblem('graphics pixel byte budget exceeded'), /памяти/)
    assert.match(airProblem('No such file'), /картинку/)
    assert.equal(airProblem('Graphics preparation busy; retry shortly'), '')
})

test('отмена возвращает только слои шага, возврат отмены повторяет правку', () => {
    const before = [layer(1), layer(2, 200)]
    const after = [layer(1, 300), layer(3, 400)]
    const step = { layers: diffLayers(before, after) }
    const now = [...after, layer(4, 500)]
    const reverse = reverseLayers(step, { layers: now, mainName: null })
    const undone = revertLayers(now, step.layers, 0) as Layer[]
    const sorted = (layers: Layer[]) => [...layers].sort((a, b) => a.id - b.id)

    assert.deepEqual(sorted(undone), [layer(1), layer(2, 200), layer(4, 500)])
    assert.deepEqual(sorted(revertLayers(undone, reverse.layers, 0) as Layer[]), now)
})

test('отменить нельзя: место занято или слой уже вышел', () => {
    const moved = diffLayers([layer(1)], [layer(1, 300)])

    assert.equal(revertLayers([layer(1, 300), layer(2, 120)], moved, 0), 'busy')
    assert.equal(revertLayers([layer(1, 300)], moved, 130), 'aired')
    assert.equal(typeof revertLayers([layer(1, 300), layer(2, 130)], moved, 129), 'object')
    // Удалённый слой вернуть можно, даже если его время кончилось, пока плашка была на экране.
    assert.deepEqual(revertLayers([], diffLayers([layer(1)], []), 500), [layer(1)])
})

test('День не записан: элементы возвращаются, а свои правки в них остаются', () => {
    const before = [layer(1), layer(2, 200), layer(3, 300), layer(4, 400)]
    const after = [layer(1, 150), layer(3, 350), layer(4, 450), layer(5, 500)]
    const changes = diffLayers(before, after)
    const look = { ...textLook(), text: 'Новый' }
    const now = [layer(1, 150), layer(3, 350, { look }), layer(4, 700), layer(5, 500), layer(6, 600)]
    const byId = (layers: Layer[]) => [...layers].sort((a, b) => a.id - b.id)

    assert.deepEqual(byId(returnLayers(after, changes)), before)
    assert.deepEqual(byId(returnLayers(now, changes)), [
        layer(1),
        layer(2, 200),
        layer(3, 300, { look }),
        layer(4, 700),
        layer(6, 600),
    ])
    // Элемент успели удалить: он не воскресает.
    assert.deepEqual(returnLayers([], diffLayers([layer(1)], [layer(1, 150)])), [])
})

test('сдвиг ролика вместе со слоями — один шаг', () => {
    const day = (date: string) => ({ date, clips: [], fillers: [] })
    const [first] = joinSteps(
        [
            { day: day('2026-12-23') },
            { layers: { layers: diffLayers([layer(1)], [layer(1, 200)]) } },
            { layers: { layers: diffLayers([layer(1, 200)], [layer(1, 300)]) } },
        ],
        1,
    )

    assert.equal(first!.day!.date, '2026-12-23')
    assert.deepEqual(first!.layers!.layers, [{ id: 1, before: layer(1), after: layer(1, 300) }])
    assert.equal(first!.group, undefined)
    assert.deepEqual(
        joinSteps([{ day: day('2026-12-23') }, { day: day('2026-12-24') }], 7).map(({ group }) => group),
        [7, 7],
    )
})

test('удалённый и переименованный файл в истории', () => {
    const look = pictureLook({ path: 'Новое/a.png', name: 'a.png' })
    const layers = { layers: diffLayers([layer(1, 100, { look })], []) }
    const clip = createClip({ source: 'b.mp4', name: 'b', duration: 60, kind: 'clip' }, 0)
    const day = { date: '2026-12-23', clips: [clip], fillers: [] }
    const steps = [{ layers }, { day }]
    const state = () => ({ clips: [], fillers: [] })

    const [hidden, kept] = forgetInSteps(steps, 'Новое', state)

    // Отмена вернёт элемент заглушкой: картинки уже нет.
    assert.equal(hidden!.layers!.layers[0]!.before!.missing, true)
    assert.deepEqual(kept, { day })
    assert.deepEqual(forgetInSteps(steps, 'b.mp4', state), [{ layers }])
    assert.deepEqual(renameInSteps(steps, 'Новое/a.png', 'b.png')[0]!.layers!.layers[0]!.before!.look.picture, {
        path: 'b.png',
        name: 'b.png',
    })
})

test('опустевшая дорожка остаётся под своим названием', () => {
    const tracks = [{ id: 1, name: 'Скидка' }]

    assert.deepEqual(keepEmptied([{ id: 1, name: 'Слой 1' }], tracks, []), tracks)
    assert.deepEqual(keepEmptied([], tracks, [layer(1)]), [])
})

test('отказ сервера написан по-русски', () => {
    assert.match(refusalText(409, 'Manual layer limit exceeded (256)'), /нет места для элементов/)
    assert.match(refusalText(409, 'stream copy cannot render graphics'), /обработка видео выключена/)
    assert.doesNotMatch(refusalText(400, 'Invalid graphic settings'), /[a-z]/i)
})

test('картинку удалили: показ выключен одной командой, заглушка видна в других окнах и двигается', () => {
    const server = createServer()
    const look = pictureLook({ path: 'a.png', name: 'a.png' })
    const state = empty([layer(1, 100, { look })])

    sync(state, server)
    state.layers = [{ ...state.layers[0]!, missing: true }]
    assert.deepEqual(sync(state, server), ['schedule'])
    assert.equal(server.records()[0]!.appointments![0]!.enabled, false)
    const other = mergeServer(empty(), server.read())

    assert.deepEqual(other.layers, state.layers)
    assert.deepEqual(pendingTasks(other), [])
    state.layers = [{ ...state.layers[0]!, start: 500, track: 2 }]
    assert.deepEqual(sync(state, server), ['save', 'schedule'])
    assert.equal(server.read()[1]!.layer.missing, true)
    // Файл не удалился: показ включается снова.
    state.layers = state.layers.map(present)
    sync(state, server)
    assert.equal(server.records()[0]!.appointments![0]!.enabled, true)
    assert.equal(server.records()[0]!.settings.opacity, 1)
    assert.deepEqual(pendingTasks(state), [])
})

test('заглушка живёт те же 7 дней, что и остальные элементы', () => {
    const server = createServer()
    const missing = true as const

    sync(empty([layer(1, 100, { missing })]), server)
    const options = { clock: 0, dayStart: DAY_START, skip: new Set<number>() }

    assert.deepEqual(expiredLayers(server.records(), { ...options, now: 6 * 86400 }), [])
    assert.deepEqual(expiredLayers(server.records(), { ...options, now: 8 * 86400 }), [1])
})

test('своя версия элемента не возвращает название слоя, которое сменили в другом окне', () => {
    const server = createServer()
    const state = empty([layer(1), layer(2, 200, { track: 2 })])
    sync(state, server)
    for (const id of [1, 2]) server.run(renameCommand(layer(id, 0, { name: 'Скидки' }), state.base[id]!).command)
    state.layers = [layer(1, 500), layer(2, 600, { name: 'Моё', track: 2 })]
    const merged = mergeServer(state, server.read())
    const mine = settleForeign(merged, merged.foreign, 'mine')

    assert.deepEqual(mine.layers, [layer(1, 500, { name: 'Скидки' }), layer(2, 600, { name: 'Моё', track: 2 })])
})

test('отмена не убирает элемент, который уже вышел', () => {
    const added = diffLayers([], [layer(1)])

    assert.equal(revertLayers([layer(1)], added, 130), 'aired')
    assert.deepEqual(revertLayers([layer(1)], added, 129), [])
    assert.deepEqual(revertLayers([layer(1)], added, 130, { onAir: true }), [layer(1)])
})

test('сменился размер кадра: устарели только записи, в которых прежний размер есть', () => {
    const server = createServer()
    const state = empty([layer(1)])
    server.run(drawCommand(layer(1), undefined, { ...placed, canvas: [1920, 1080] }).command)
    const seen = server.read()[1]!
    sync(state, server)

    assert.deepEqual([isOutdated(seen, [1920, 1080]), isOutdated(seen, [1280, 720])], [false, true])
    assert.equal(isOutdated(state.base[1]!, [1280, 720]), false)
})

test('картинку переименовали: у вышедшего элемента меняется только путь', () => {
    const own = layer(1, 100, { look: pictureLook({ path: 'a.png', name: 'a.png' }) })
    const next = renamePicture(own, 'a.png', 'b.png')
    const seenWith = (source: string) => drawCommand(own, undefined, { ...placed, source }).after
    const root = '/data/media'

    assert.deepEqual(samePicture(next, seenWith('/data/media/a.png'), root), { ...placed, source: 'b.png' })
    assert.deepEqual(samePicture(next, seenWith(placed.source), root), placed)
    const moved = { ...next, look: { ...next.look, x: 1 } }
    assert.equal(samePicture(moved, seenWith('a.png'), root), null)
})

test('отмена не меняет вид вышедшего элемента, а название слоя возвращает', () => {
    const now = layer(1, 100, { look: { ...textLook(), text: 'Вышел такой' } })
    const edited = diffLayers([layer(1)], [now])

    assert.equal(revertLayers([now], edited, 130), 'aired')
    assert.deepEqual(revertLayers([now], edited, 129), [layer(1)])
    assert.deepEqual(revertLayers([now], edited, 130, { onAir: true }), [layer(1)])
    const named = layer(1, 100, { name: 'Имя' })
    assert.deepEqual(revertLayers([named], diffLayers([layer(1)], [named]), 130), [layer(1)])
})

test('версия сменилась: команда повторяется один раз со свежей, другие ошибки не повторяются', async () => {
    const isStale = (error: unknown) => (error as Error).message === '409'
    /** Сервер, у которого версия уходит вперёд перед первыми `races` командами. */
    const send = async (races: number, failure = '409') => {
        let [server, known, sent] = [1, 1, 0]
        const run = async () => {
            if (sent++ < races) server++
            if (known !== server) throw new Error(failure)
            return 'убран'
        }
        const result = await retryStale(run, async () => void (known = server), isStale).catch(String)

        return [result, sent]
    }

    assert.deepEqual(await send(0), ['убран', 1])
    assert.deepEqual(await send(1), ['убран', 2])
    assert.deepEqual(await send(9), ['Error: 409', 2])
    assert.deepEqual(await send(1, '500'), ['Error: 500', 1])
})

const shows = (server: ReturnType<typeof createServer>) =>
    server.records().map(({ layer: id, appointments = [] }) => [id, appointments.map((item) => item.start_time)])
/** Начала элементов после чтения сервера тем, кто ничего о нём не помнит. */
const starts = (server: ReturnType<typeof createServer>) =>
    Object.values(server.read())
        .map(({ layer: item }) => item.start)
        .sort((a, b) => a - b)

test('одинаковые элементы лежат одним слоем сервера, удаление снимает только свой показ', () => {
    const server = createServer()
    const state = empty([layer(1), layer(2, 200)])

    assert.deepEqual(sync(state, server), ['save', 'schedule', 'schedule'])
    assert.equal(server.records().length, 1)
    assert.deepEqual(starts(server), [100, 200])
    const merged = mergeServer(state, readLayers(server.records(), DAY_START, state.base))
    assert.deepEqual([merged.changed, merged.foreign, pendingTasks(merged)], [[], {}, []])

    state.layers = [layer(2, 200)]
    assert.deepEqual(sync(state, server), ['schedule'])
    assert.deepEqual(starts(server), [200])
    state.layers = []
    assert.deepEqual(sync(state, server), ['clear'])
})

test('изменили вид одного из повторов: идущий остаётся на своём слое, другой переезжает', () => {
    for (const changed of [1, 2]) {
        const server = createServer()
        const state = empty([layer(1), layer(2, 200)])
        sync(state, server)
        const look = { ...textLook(), text: 'Другой' }
        state.layers = state.layers.map((item) => (item.id === changed ? { ...item, look } : item))

        // Сейчас идёт первый: его слой не стирается.
        sync(state, server, 110)
        const texts = Object.values(server.read()).map(({ layer: item, record }) => [
            record ?? item.id,
            item.start,
            item.look.text,
        ])

        assert.deepEqual(
            texts.sort(([, a], [, b]) => Number(a) - Number(b)),
            changed === 1
                ? [
                      [1, 100, 'Другой'],
                      [2, 200, textLook().text],
                  ]
                : [
                      [1, 100, textLook().text],
                      [2, 200, 'Другой'],
                  ],
        )
        assert.deepEqual(pendingTasks(state), [])
    }
})

test('несколько показов, добавленных не пультом, видны все и при записи не теряются', () => {
    const server = createServer()
    const state = empty([layer(1)])
    sync(state, server)
    const weekly = {
        ...toAppointment(layer(1), DAY_START),
        date: null,
        weekdays: [1],
    }
    const second = { ...toAppointment(layer(1, 500), DAY_START), duration_seconds: null, end_time: '06:08:50' }
    server.run({ action: 'schedule', layer: 1, appointments: [toAppointment(layer(1), DAY_START), second, weekly] })
    const read = readLayers(server.records(), DAY_START, state.base)

    assert.deepEqual(
        Object.values(read).map(({ layer: item }) => [item.start, item.duration]),
        [
            [100, 30],
            [500, 30],
        ],
    )
    const merged = mergeServer(state, read)
    merged.layers = merged.layers.map((item) => (item.id === 1 ? { ...item, start: 300 } : item))
    sync(merged, server)
    assert.deepEqual(shows(server), [[1, ['06:08:20', '06:05:00', '06:01:40']]])
})
