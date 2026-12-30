import { defineStore } from 'pinia'
import { watch } from 'vue'

import { useConfig } from '@/stores/config'
import * as api from '../api'
import { createLayerDrafts, type SaveProblem } from '../drafts'
import { drawLayer, fitHeight, type LayerBox, PictureGone } from '../layerPicture'
import {
    blankPicture,
    changeTracks,
    copySpot,
    cropToSpan,
    isCrowded,
    isOver,
    isOverlayName,
    type Layer,
    layerCount,
    type LayerLook,
    type LayerPlace,
    layerPoint,
    type LayersStatus,
    layerTime,
    layerTitle,
    mainTrackName,
    MAX_NAME_LENGTH,
    moveLayers,
    newTrack,
    overlayFolder,
    pictureLook,
    placeSpan,
    type PlacedPicture,
    present,
    replacePicture,
    shiftLayers,
    showsPicture,
    type TimeLimits,
    type Track,
    tracksOf,
    withChanges,
} from '../layers'
import {
    airProblem,
    alongWith,
    awaitsFile,
    changesOf,
    contentOf,
    diffLayers,
    drawCommand,
    expiredLayers,
    idlePictures,
    isEdited,
    isOutdated,
    keepEmptied,
    type LayerChange,
    type LayersStep,
    type LayerTask,
    joinCommand,
    leaverOf,
    mergeServer,
    newestChanges,
    newLayerId,
    newLayerIds,
    pendingTasks,
    readLayers,
    recordOf,
    refusalText,
    removeCommand,
    renameCommand,
    renamePicture,
    retryStale,
    returnLayers,
    reverseLayers,
    revertLayers,
    type RevertMode,
    samePicture,
    scheduleCommand,
    type SeenLayer,
    settleForeign,
    stampChanges,
    takeChanges,
    taskFor,
} from '../layerSync'
import { baseName } from '../media'
import { serverPath, toServerPath } from '../paths'
import { isInside, relativeSource } from '../schedule'
import { TEXTS } from '../texts'
import { isLate, placeAfterLive, stageOf } from '../tracks'
import type { RibbonPoint } from '../timeline'
import { openWindows, windowId } from '../windows'
import { useBroadcast } from './broadcast'
import { useHistory } from './history'
import { useSchedule } from './schedule'
import { usePultUi } from './ui'

/** Сервер принимает не больше 16 запросов в секунду на всю страницу. */
const PAUSE_MS = 100
/** Через сколько повторить запись, если сервер не ответил, а поток состояния жив. */
const RETRY_MS = 5000
/** Столько картинка должна быть лишней до удаления: её могли загрузить в другом окне и ещё не записать в слой. */
const UNUSED_MS = 5 * 60_000
const CHANGED = 'Элементы изменились, повторите'
const TOO_LATE = 'Это время уже прошло'
/** На эти ответы сервер пишет свой английский текст. */
const REFUSALS = [400, 404, 409, 500]

/** Слой, открытый в карточке. До «Готово» его правки видны только здесь и на дорожке. */
export interface LayerCard {
    layer: Layer
    /** Каким он был, когда карточку открыли. У нового — `null`. */
    origin: Layer | null
    /** Слой только что поставили: «Отмена» его убирает. */
    fresh: boolean
    /** Картинка, которой больше нет в «Медиа». */
    gone?: string
    /** Картинку только что выбрали, под высоту кадра её ещё не подгоняли. */
    picked?: boolean
    /** Высота картинки на кадре в пикселях, когда она последний раз открылась. */
    height?: number
}

export interface LayerUse {
    id: number
    title: string
    start: RibbonPoint
}

const pause = () => new Promise((resolve) => setTimeout(resolve, PAUSE_MS))
const drafts = createLayerDrafts(windowId)
/** Меняется при смене канала, чтобы прежние ответы не попали в новые слои. */
let session = 0
/** Растёт с каждой командой: ответ, который запросили до неё, уже устарел. */
let commands = 0
let writing: Promise<boolean> = Promise.resolve(true)
let sweeping: Promise<void> | null = null
let stopWaiting: (() => void) | undefined
/** Свои правки этого канала из браузера уже взяты: после возврата на канал их нет в памяти. */
let ownTaken = true
let reloadTimer: ReturnType<typeof setTimeout> | undefined
/** Когда последний раз искали лишние картинки. */
let tidiedAt = 0
/** С какого времени картинка нигде не стоит. */
let unusedSince: Record<string, number> = {}
/** Неотправленные правки и когда их сделали. */
let stamped: LayerChange[] = []
/** Дорожки удалось записать в браузер. Нет — они есть только в памяти, и перечитывать нечего. */
let tracksStored = true
/** Слои, которые не удалось перерисовать под этот размер кадра. */
const unfit = new Set<string>()
/** Какой картинкой нарисован слой с таким видом. */
const drawn = new Map<string, string>()

/** Путь картинки для сервера: он отрезает имя корневой папки и файл из одноимённой папки не нашёл бы. */
const sourceOf = (path: string, root: string) => (serverPath(path, root) === path ? path : toServerPath(path, root))

const tracksKey = (channel: number) => `pult-tracks-${channel}`

function readTracks(channel: number): { kept: Track[]; mainName: string | null } {
    try {
        const { kept, mainName } = JSON.parse(localStorage.getItem(tracksKey(channel)) ?? '{}')

        return {
            kept: Array.isArray(kept) ? kept.filter((track) => track?.id > 0 && typeof track.name === 'string') : [],
            mainName: typeof mainName === 'string' ? mainName : null,
        }
    } catch {
        return { kept: [], mainName: null }
    }
}

function writeTracks(channel: number, tracks: { kept: Track[]; mainName: string | null }) {
    try {
        localStorage.setItem(tracksKey(channel), JSON.stringify(tracks))
        return true
    } catch {
        // Хранилище закрыто: дорожки проживут до закрытия вкладки.
        return false
    }
}

/** Снова включает показ заглушек `ids` на канале, с которого ушли: и в его черновике, и на сервере. */
async function showAgain(
    channel: number,
    ids: readonly number[],
    dayStart: number,
    known: Readonly<Record<number, SeenLayer>>,
) {
    const draft = drafts.list(channel).find(({ owner }) => owner === windowId)?.draft

    if (draft) {
        const changes = draft.changes.map((change) =>
            change.want && ids.includes(change.id) ? { ...change, want: present(change.want) } : change,
        )
        drafts.write(channel, { ...draft, changes })
    }
    const run = async () => {
        const status = await api.getLayers(channel)
        const server = readLayers(status.layers, dayStart, known)
        const hidden = Object.values(server).filter(({ layer }) => layer.missing && ids.includes(layer.id))
        let { revision } = status

        for (const seen of hidden) {
            const { command, after } = scheduleCommand(present(seen.layer), seen, dayStart, server)

            server[seen.layer.id] = after

            revision = (await api.layerCommand(channel, revision, command)).revision
            await pause()
        }
    }

    await retryStale(
        run,
        async () => undefined,
        (error) => api.isStatus(error, 409),
    )
}

/** Слои над эфиром: дорожки, выбор, карточка и обмен с сервером. */
export const useLayers = defineStore('pult-layers', {
    state: () => ({
        channel: null as number | null,
        /** Ширина и высота кадра эфира в пикселях. */
        canvas: [1920, 1080] as [number, number],
        /** Слои, какими они должны быть. Без правок открытой карточки. */
        layers: [] as Layer[],
        /** Слои, какими их последний раз видели на сервере. */
        base: {} as Record<number, SeenLayer>,
        /** Чем станут слои после отправленных команд, на которые нет ответа. */
        sent: {} as Record<number, SeenLayer | null>,
        /** Слои со своими правками, которые на сервере изменил кто-то другой. */
        foreign: {} as Record<number, SeenLayer | null>,
        /** Почему сервер не показывает элемент. */
        errors: {} as Record<number, string>,
        /** Версия слоёв на сервере. `null` — перед записью её надо узнать. */
        revision: null as number | null,
        /** Слои хотя бы раз загрузились. */
        loaded: false,
        saving: false,
        /** Чем кончилась последняя запись. */
        failure: '' as SaveProblem,
        /** Среди неотправленных правок есть сделанные без связи: о чужих изменениях надо спросить. */
        offline: false,
        /** Правки лежат в браузере и переживут закрытие вкладки. */
        stored: false,
        /** Взяты правки закрытого окна, и их ещё не отправляли. */
        drafted: false,
        /** Дорожки, которые помнит браузер. */
        kept: [] as Track[],
        /** Своё название «Эфира». */
        mainName: null as string | null,
        selected: [] as number[],
        card: null as LayerCard | null,
        /** Открыт список картинок: для нового слоя на этом месте или для слоя в карточке. */
        picker: null as LayerPlace | 'replace' | null,
        /** В списке картинок идёт загрузка: закрыть его значит её оборвать. */
        uploading: false,
        /** Слой, который надо показать: его изменила отмена, а место может быть за экраном. */
        revealed: null as { id: number } | null,
        /** Почему слои не загрузились. */
        loadError: '',
        savedAt: 0,
    }),

    getters: {
        /** Слои на экране: с правками открытой карточки и с её новым слоем. */
        shown: ({ layers, card }): Layer[] =>
            card ? [...layers.filter(({ id }) => id !== card.layer.id), card.layer] : layers,
        /** Дорожки сверху вниз, без «Эфира». */
        tracks: ({ layers, kept }): Track[] => tracksOf(layers, kept),
        mainTitle: ({ mainName }): string => mainTrackName(mainName),
        /** Почему слои сейчас нельзя менять. `undefined` — можно. */
        editHint(): string | undefined {
            return useSchedule().editHint ?? this.blockHint
        },
        /** Почему элементов в этом эфире быть не может: сервер не обрабатывает видео. */
        blockHint: ({ channel }): string | undefined => {
            const { playoutConfigChannel, playoutSaved } = useConfig()

            return playoutConfigChannel === channel && playoutSaved.processing?.stream_copy
                ? TEXTS.noGraphics
                : undefined
        },
        /** Почему ролики пока нельзя трогать: элементы над ними неизвестны и не поедут следом. `undefined` — можно. */
        loadHint(): string | undefined {
            if (this.loaded || this.blockHint) return undefined
            return this.loadError ? TEXTS.layersMissing : TEXTS.layersLoading
        },
        /** Время эфира на оси `layerTime`: при сдвиге расписания сервер показывает элементы пульта по нему. */
        now: (): number | null => {
            const { today, position } = useBroadcast()

            return today === null || position === null ? null : layerTime({ date: today, seconds: position })
        },
        /** Где можно ставить слои: от LIVE до конца ленты. */
        limits(): TimeLimits | null {
            const { today, dayLength } = useBroadcast()
            if (this.now === null || today === null) return null

            return {
                from: this.now,
                to: layerTime({ date: useSchedule().lastDate, seconds: dayLength }),
            }
        },
        /** Слои, которые на сервере ещё не такие, как нужно. */
        pending: ({ layers, base }): { id: number; task: LayerTask }[] => pendingTasks({ layers, base }),
        unsaved(): boolean {
            return this.saving || this.pending.length > 0
        },
        atRisk(): boolean {
            return this.unsaved && !this.stored
        },
        problem: ({ failure }): SaveProblem => failure,
    },

    actions: {
        /** Вызывает только V2View при входе и смене канала. */
        open(channel: number) {
            if (channel === this.channel) {
                this.selected = []
                this.card = this.picker = null
            } else {
                session++
                sweeping = null
                tidiedAt = 0
                unusedSince = {}
                stamped = []
                ownTaken = false
                drawn.clear()
                unfit.clear()
                tracksStored = true
                this.$reset()
                this.channel = channel
                Object.assign(this, readTracks(channel))
            }
            // Время слоя считается от начала эфирного дня, а оно приходит с настройками канала.
            stopWaiting?.()
            stopWaiting = watch(
                () => useConfig().playoutConfigChannel === channel,
                (ready) => ready && void this.refresh(),
                { immediate: true },
            )
        },

        /** Свежие слои с сервера и черновики закрытых окон. Слои с неотправленными правками не трогает. */
        async refresh() {
            const { channel } = this
            if (channel === null || this.saving || useConfig().playoutConfigChannel !== channel) return
            const own = session
            const before = commands

            try {
                const [status, open] = await Promise.all([api.getLayers(channel), openWindows()])
                if (own !== session || this.saving || before !== commands) return
                const taken = this.takeDrafts(open)

                this.accept(status)
                this.loadError = ''
                if (taken || this.drafted || this.outdated().length) void this.save()
                else this.sweep(status)
            } catch (error) {
                // О потере связи уже сообщает строка состояния.
                if (own !== session || this.loaded) return
                this.loadError = api.errorText(error)
                // Без элементов ролики не двигаются, поэтому обычного обновления не ждём.
                clearTimeout(reloadTimer)
                reloadTimer = setTimeout(() => own === session && !this.loaded && void this.refresh(), RETRY_MS)
            }
        },

        /**
         * Берёт из браузера неотправленные правки окон, которые уже закрыты, а после смены канала — и свои. Правки
         * другого открытого окна отправит оно само.
         * `true` — было что взять.
         */
        takeDrafts(open: Set<string>): boolean {
            const { online, today } = useBroadcast()
            const channel = this.channel!
            if (!online || !today || !useSchedule().canWrite || useConfig().playoutConfigChannel !== channel)
                return false
            const waiting = useSchedule().waitingOwners()
            const left = drafts
                .list(channel)
                .filter(({ owner }) => (owner === windowId ? !ownTaken : !open.has(owner)) && !waiting.has(owner))
            if (!waiting.has(windowId)) ownTaken = true

            if (!left.length) return false
            const drafted = left.map(({ draft }) => draft)
            const taken = newestChanges(drafted, stamped)
            const ids = taken.map(({ id }) => id)

            Object.assign(this, takeChanges(this, taken))
            stamped = [...stamped.filter(({ id }) => !ids.includes(id)), ...taken]
            this.forget(ids)
            if (taken.length) this.offline = this.drafted = true
            this.keepDraft()
            if (this.stored) left.forEach(({ owner }) => owner !== windowId && drafts.remove(channel, owner))
            return taken.length > 0
        },

        keepDraft() {
            const now = Date.now()

            stamped = stampChanges(changesOf(this), stamped, now)
            const { tried } = useSchedule()
            const changes = stamped.filter(({ id }) => !tried.has(id))
            const kept = changes.length > 0 && drafts.write(this.channel!, { changes, savedAt: now })

            if (!changes.length) drafts.remove(this.channel!)
            this.stored = kept && changes.length === stamped.length
        },

        /** Накладывает ответ сервера на слои пульта. */
        accept({ revision, canvas, layers: records }: LayersStatus) {
            const { changed, ...next } = mergeServer(this, this.read(records))

            Object.assign(this, next)
            this.revision = revision
            this.canvas = canvas
            this.loaded = true
            if (!this.pending.length) this.offline = false
            const failed = new Map(records.map(({ layer, error }) => [layer, error]))
            this.errors = Object.fromEntries(
                Object.values(this.base).flatMap((seen) => {
                    const error = failed.get(recordOf(seen))
                    const text = !seen.layer.missing && error ? airProblem(error) : ''

                    return text ? [[seen.layer.id, text]] : []
                }),
            )
            for (const { layer, settings } of Object.values(this.base)) {
                if (!layer.missing) this.remember(layer.look, settings.source)
            }
            this.forget(changed)
        },

        /** Элементы из ответа сервера с теми номерами, под которыми пульт их уже знает. */
        read(records: LayersStatus['layers']) {
            return readLayers(records, useBroadcast().dayStart, this.base, this.sent)
        },

        /** Слои изменились не здесь: шаги отмены описывают прежние. Открытая карточка остаётся со своими правками. */
        forget(changed: number[]) {
            if (!changed.length) return

            useHistory().forgetLayers(changed)
            this.selected = this.selected.filter((id) => this.shown.some((layer) => layer.id === id))
        },

        remember(look: LayerLook, source: unknown) {
            if (typeof source === 'string') {
                drawn.set(contentOf(look), relativeSource(source, useBroadcast().storageRoot))
            }
        },

        /** Отправляет правки. Сделанные во время отправки уходят следующим кругом. `false` — записалось не всё. */
        save(): Promise<boolean> {
            if (!this.saving) writing = this.write()
            return writing
        },

        async write(): Promise<boolean> {
            const channel = this.channel!
            const own = session
            const broadcast = useBroadcast()
            const refused = new Map<number, unknown>()
            const repeated = new Set<number>()
            const isPast = (layer: Layer) => isOver(layer, this.now ?? -Infinity)
            let wrote = false

            this.saving = true
            this.drafted = false
            this.failure = ''
            try {
                await sweeping
                while (own === session) {
                    if (this.revision === null) {
                        const status = await api.getLayers(channel)
                        if (own !== session) return false
                        this.accept(status)
                    }
                    if (Object.keys(this.foreign).length) {
                        const choice = this.offline ? await this.askVersion() : 'mine'
                        if (own !== session) return false
                        if (choice === null) {
                            this.failure = 'refused'
                            return false
                        }
                        this.settle(choice)
                        repeated.clear()
                    }
                    const { held } = useSchedule()
                    const ready = this.pending.filter(({ id }) => !refused.has(id) && !held.has(id))
                    // Вышедшие элементы подождут: остальным надо успеть в эфир.
                    const urgent = ready.find(({ id }) => !this.layers.some((item) => item.id === id && isPast(item)))
                    const [redraw] = this.outdated().filter((id) => !refused.has(id))
                    const next = urgent ?? (redraw === undefined ? ready[0] : { id: redraw, task: 'draw' as const })
                    if (!next) break
                    const { id } = next

                    try {
                        await this.push(id, next.task)
                        if (own !== session) return false
                        wrote = true
                        repeated.delete(id)
                    } catch (error) {
                        if (own !== session) return false
                        if (!broadcast.online || api.isUnreachable(error)) throw error
                        const seen = this.revision
                        if (api.isStatus(error, 409)) {
                            const status = await api.getLayers(channel)
                            if (own !== session) return false
                            delete this.sent[id]
                            this.accept(status)
                            // Версия устарела — это не отказ, но дважды подряд за чужими правками не гонимся.
                            if (status.revision !== seen && !repeated.has(id)) {
                                repeated.add(id)
                                continue
                            }
                            if (/limit/i.test((error as Error).message) && (await this.makeRoom())) {
                                await pause()
                                continue
                            }
                            if (own !== session) return false
                        }
                        delete this.sent[id]
                        refused.set(id, error)
                        if (id === redraw) unfit.add(`${id} ${this.canvas}`)
                    }
                    await pause()
                }
                if (own !== session) return false
                this.keepDraft()
                if (wrote) this.savedAt = Date.now()
                const [error] = refused.values()
                if (!refused.size) {
                    this.offline &&= this.pending.length > 0
                    return true
                }
                this.fail(error)
                return false
            } catch (error) {
                if (own !== session) return false
                // Дошла ли команда, неизвестно: перед следующей узнаем, что на сервере.
                this.revision = null
                if (broadcast.online && !api.isUnreachable(error)) {
                    this.fail(error)
                    return false
                }
                this.failure = 'link'
                this.offline = true
                setTimeout(() => {
                    if (own === session && broadcast.online && this.failure === 'link') void this.save()
                }, RETRY_MS)
                return false
            } finally {
                if (own === session) this.saving = false
            }
        },

        fail(error: unknown) {
            const status = REFUSALS.find((code) => api.isStatus(error, code))
            const reason = status ? new Error(refusalText(status, (error as Error).message)) : error

            this.failure = 'refused'
            usePultUi().fail('Элементы не сохранены', reason)
        },

        /** Делает для слоя одну команду. */
        async push(id: number, task: LayerTask) {
            const own = session
            const channel = this.channel!
            const want = this.layers.find((layer) => layer.id === id)!
            const seen = this.base[id]
            const { dayStart } = useBroadcast()
            // Команда может касаться не этого элемента: соседу по слою сервера сначала надо с него уйти.
            const build = async () => {
                if (task === 'clear') return { target: id, ...removeCommand(id, this.base, dayStart) }
                try {
                    if (task === 'draw') {
                        const leaver = leaverOf(want, this, this.now ?? -Infinity)
                        if (leaver !== null) return { target: leaver, ...removeCommand(leaver, this.base, dayStart) }
                        const { storageRoot } = useBroadcast()
                        const past = seen && isOver(want, this.now ?? -Infinity)
                        const same = past && samePicture(want, seen, storageRoot)
                        if (same) {
                            const picture = { ...same, source: sourceOf(same.source, storageRoot) }

                            return { target: id, ...drawCommand(want, seen, picture) }
                        }
                        const picture = want.missing ? blankPicture(want.look) : await this.picture(want.look)
                        const joined = seen ? null : joinCommand(want, picture, this.base, dayStart)
                        if (joined) return { target: id, ...joined }
                        // Свой номер занят слоем, с которого элемент ушёл: там остались другие.
                        const taken = !seen && Object.values(this.base).some((item) => recordOf(item) === id)

                        return { target: id, ...drawCommand(want, seen, picture, taken ? newLayerId() : id) }
                    }
                    if (task === 'rename') return { target: id, ...renameCommand(want, seen!) }
                    // Показ включаем, только когда картинка на месте.
                    if (seen!.layer.missing && !want.missing) await this.picture(want.look)
                    return { target: id, ...scheduleCommand(want, seen!, dayStart, this.base) }
                } catch (error) {
                    if (error instanceof PictureGone) return null
                    throw error
                }
            }
            const built = await build()
            if (own !== session) return
            // Файл удалили: элемент становится заглушкой, её запишет следующая команда.
            if (!built) {
                this.layers = this.layers.map((layer) => (layer === want ? { ...layer, missing: true } : layer))
                this.keepDraft()
                return
            }
            const { target, command, after } = built

            // После сбоя свою команду надо узнать, поэтому сперва запоминаем, что отправляем.
            this.sent[target] = after
            this.keepDraft()
            commands++
            const { revision } = await api.layerCommand(channel, this.revision!, command)
            if (own !== session) return
            this.revision = revision
            delete this.sent[target]
            delete this.errors[target]
            Object.assign(this.base, alongWith(command, this.base, target))
            if (after) this.base[target] = after
            else delete this.base[target]
            this.keepDraft()
        },

        /** Рисует слой и загружает картинку, если такой на сервере ещё нет. */
        async picture(look: LayerLook): Promise<PlacedPicture> {
            const channel = this.channel!
            const folder = overlayFolder(channel)
            const { storageRoot } = useBroadcast()
            const { canvas } = this
            const { file, position, size } = await drawLayer(look, canvas, (path) =>
                api.getPreviewUrl(channel, path).catch((error) => {
                    throw api.isStatus(error, 404) ? new PictureGone(baseName(path)) : error
                }),
            )
            const path = file ? `${folder}/${file.name}` : look.picture!.path

            if (file) {
                await api.createFolder(channel, folder)
                if (!(await api.listFileNames(channel, folder)).includes(file.name)) {
                    await api.uploadFile(channel, folder, file).done
                }
            }
            this.remember(look, path)
            return { source: sourceOf(path, storageRoot), position, size, canvas }
        },

        /** Идущие и будущие слои, нарисованные под прежний размер кадра: их пора записать заново. */
        outdated(): number[] {
            const { now, canvas } = this
            const allowed = useBroadcast().online && useSchedule().canWrite && !this.blockHint
            if (now === null || !allowed) return []

            return this.layers
                .filter((layer) => !layer.missing && !isOver(layer, now) && !unfit.has(`${layer.id} ${canvas}`))
                .filter((layer) => {
                    const seen = this.base[layer.id]

                    return seen && isOutdated(seen, canvas) && !taskFor(layer, seen)
                })
                .map(({ id }) => id)
        },

        /** Чью версию изменившихся слоёв оставить. `null` — закрыли без выбора. */
        askVersion() {
            return useSchedule().askWhich('Элементы изменились на сервере', () => {
                const id = Object.keys(this.foreign).map(Number).at(-1)

                if (id !== undefined && this.layers.some((layer) => layer.id === id)) this.revealed = { id }
            })
        },
        settle(choice: 'mine' | 'theirs') {
            const ids = Object.keys(this.foreign).map(Number)

            Object.assign(this, settleForeign(this, this.foreign, choice))
            this.foreign = {}
            this.keepDraft()
            if (choice === 'theirs') this.forget(ids)
        },

        /** Повторяет отправку правок, которые не удалось записать. */
        retrySave() {
            if (this.pending.length) void this.save()
        },
        /** Дожидается записи всех правок. `false` — что-то записать не вышло. */
        async flush(): Promise<boolean> {
            if (useSchedule().held.size) await useSchedule().flush()
            if (this.unsaved) await this.save()
            return !this.unsaved
        },

        /** Убирает давно прошедшие слои, остатки сбоев и лишние картинки. Правки человека идут вперёд. */
        sweep({ layers: records }: LayersStatus) {
            const { online, dayStart } = useBroadcast()
            const { channel, now } = this
            const allowed = online && useSchedule().canWrite && !this.blockHint
            if (channel === null || now === null || sweeping || this.saving || !allowed) return
            const own = session
            const stopped = () => own !== session || this.saving
            const skip = this.waiting()
            const expired = expiredLayers(records, { now, clock: Date.now(), dayStart, skip, known: this.base })
            const run = async () => {
                for (const id of expired) {
                    if (stopped() || this.revision === null) return
                    await this.drop(id)
                    if (own !== session) return
                    await pause()
                }
                await this.tidyPictures(stopped)
            }
            const current: Promise<void> = run()
                // Лишнее эфиру не мешает: уберём в следующий раз.
                .catch(() => undefined)
                .finally(() => {
                    if (sweeping === current) sweeping = null
                })

            sweeping = current
        },

        /** Слои с неотправленными правками, своими и других окон. */
        waiting(): Set<number> {
            const changes = drafts.list(this.channel!).flatMap(({ draft }) => draft.changes)

            return new Set([...this.pending, ...changes].map(({ id }) => id))
        },
        /** Убирает слой с сервера без шага отмены. */
        async drop(id: number) {
            const own = session

            commands++
            const { command } = removeCommand(id, this.base, useBroadcast().dayStart)
            const { revision } = await api.layerCommand(this.channel!, this.revision!, command)
            if (own !== session) return
            this.revision = revision
            this.layers = this.layers.filter((layer) => layer.id !== id)
            delete this.base[id]
            this.forget([id])
        },
        /** На сервере нет места: убирает самый старый из вышедших слоёв. `false` — убирать нечего или не вышло. */
        async makeRoom(): Promise<boolean> {
            const own = session
            const isStale = (error: unknown) => own === session && api.isStatus(error, 409)
            const reread = async () => {
                const status = await api.getLayers(this.channel!)
                if (own === session) this.accept(status)
            }

            try {
                return await retryStale(async () => own === session && (await this.dropOldest()), reread, isStale)
            } catch (error) {
                if (!isStale(error)) throw error
                this.revision = null
                return false
            }
        },
        async dropOldest(): Promise<boolean> {
            const now = this.now ?? -Infinity
            const waiting = this.waiting()
            const [oldest] = this.layers
                .filter((layer) => {
                    const seen = this.base[layer.id]?.layer

                    return seen && isOver(seen, now) && isOver(layer, now) && !waiting.has(layer.id)
                })
                .filter(({ id }) => id !== this.card?.layer.id)
                .sort((a, b) => a.start - b.start)
            if (!oldest) return false

            await this.drop(oldest.id)
            return true
        },

        /** Удаляет картинки пульта, которых давно нет ни в слоях, ни в черновиках, ни в отмене. */
        async tidyPictures(stopped: () => boolean) {
            const channel = this.channel!
            const now = Date.now()
            if (stopped() || now - tidiedAt < UNUSED_MS) return

            tidiedAt = now
            const folder = overlayFolder(channel)
            const names = await api.listFileNames(channel, folder)
            const idleOf = async (files: string[]) => {
                const { layers: records } = await api.getLayers(channel)

                return stopped() ? [] : idlePictures(files, records, this.sources(), useBroadcast().storageRoot)
            }
            const unused = await idleOf(names.filter(isOverlayName).map((name) => `${folder}/${name}`))
            if (stopped()) return

            unusedSince = Object.fromEntries(unused.map((file) => [file, unusedSince[file] ?? now]))
            for (const file of unused) {
                if (now - unusedSince[file]! < UNUSED_MS) continue
                // Пока удаляли соседние, эту могли поставить снова, здесь или в другом окне.
                const idle = await idleOf([file])
                if (stopped()) return
                delete unusedSince[file]
                if (!idle.length) continue
                await api.removePath(channel, file)
                await pause()
            }
        },

        /** Все файлы, которые нужны слоям, их черновикам и отмене. */
        sources(): Set<string> {
            const { storageRoot } = useBroadcast()
            const changes = this.channel === null ? [] : drafts.list(this.channel).flatMap(({ draft }) => draft.changes)
            const layers = [...this.shown, ...this.layers, ...useHistory().layers, ...changes.map(({ want }) => want)]
            const seen = [...Object.values(this.base), ...changes.flatMap(({ seen, sent }) => [seen, sent])]

            return new Set(
                [
                    ...layers.flatMap((layer) =>
                        layer ? [layer.look.picture?.path, drawn.get(contentOf(layer.look))] : [],
                    ),
                    ...seen.map((item) => item && relativeSource(String(item.settings.source ?? ''), storageRoot)),
                ].filter((source): source is string => !!source),
            )
        },

        /** Можно ли править. Нельзя — сообщает почему, как `checkEdit` у расписания. */
        checkEdit(): boolean {
            const ui = usePultUi()
            const schedule = useSchedule()

            if (!schedule.canWrite) {
                ui.say(schedule.editHint!, true)
                return false
            }
            if (ui.timelineLocked) {
                schedule.lockedAttempts++
                return false
            }
            if (schedule.jumping) {
                ui.say(TEXTS.switching)
                return false
            }
            if (this.blockHint || !this.loaded) {
                ui.say(this.blockHint ?? this.loadHint!, true)
                return false
            }
            return true
        },

        /** Хватит ли в эфире места элементам на новых местах. Не хватит — сообщает. */
        hasRoom(changed: readonly Layer[]): boolean {
            const ids = new Set(changed.map(({ id }) => id))
            const next = [...this.shown.filter(({ id }) => !ids.has(id)), ...changed]
            if (!isCrowded(next, this.layers, ids)) return true

            usePultUi().say(TEXTS.crowded)
            return false
        },

        select(ids: number[]) {
            this.selected = ids
        },

        /** Одна правка слоёв и дорожек: шаг отмены, черновик и отправка. */
        commit(layers: Layer[], { kept, mainName }: { kept?: Track[]; mainName?: string } = {}) {
            const step: LayersStep = {
                layers: diffLayers(this.layers, layers),
                ...(kept && { tracks: { before: this.kept, after: kept } }),
                ...(mainName !== undefined && { mainName: { before: this.mainName, after: mainName } }),
            }
            if (!step.layers.length && !kept && mainName === undefined) return

            useHistory().push({ layers: step })
            this.put(layers, kept, mainName)
        },
        /** Берёт из браузера дорожки, какими их оставило последнее окно. Вызывают перед каждой правкой дорожек. */
        syncTracks() {
            if (tracksStored) Object.assign(this, readTracks(this.channel!))
        },
        put(layers: Layer[], kept?: Track[], mainName?: string | null) {
            this.syncTracks()
            this.kept = kept ?? keepEmptied(this.kept, this.tracks, layers)
            this.layers = layers
            if (mainName !== undefined) this.mainName = mainName
            tracksStored = writeTracks(this.channel!, { kept: this.kept, mainName: this.mainName })
            this.keepDraft()
            if (!this.pending.length) return
            if (useBroadcast().online) void this.save()
            else this.offline = true
        },

        reverted(changes: LayersStep['layers'], mode: RevertMode) {
            const now = this.now ?? -Infinity

            return revertLayers(this.layers, changes, now, { onAir: mode === 'air' })
        },
        /** Почему шаг нельзя отменить: слой уже вышел, его место занято или в эфире тесно. Пусто — можно. */
        revertProblem({ layers }: LayersStep, mode: RevertMode): '' | 'aired' | 'busy' | 'crowded' {
            const next = this.reverted(layers, mode)

            return typeof next === 'string' ? next : ''
        },
        /** Шаг, который вернёт слои к тому, что есть сейчас. */
        reverse(step: LayersStep): LayersStep {
            return reverseLayers(step, this)
        },
        /**
         * Возвращает слои из шага истории. Если ролики при этом стоят, выбирает слои и показывает последний. `date` —
         * день, ролики которого вернутся вместе с ними.
         */
        revert({ layers, tracks, mainName }: LayersStep, mode: RevertMode, date?: string) {
            const next = this.reverted(layers, mode)
            if (typeof next === 'string') return
            const ids = layers.filter(({ before }) => before).map(({ id }) => id)
            const last = ids.at(-1)

            if (date) useSchedule().hold([date], diffLayers(this.shown, next))
            this.syncTracks()
            this.put(next, tracks && changeTracks(this.kept, tracks.after, tracks.before), mainName?.before)
            if (mode !== 'layers') {
                this.selected = this.selected.filter((id) => next.some((layer) => layer.id === id))
                return
            }
            this.selected = ids
            if (last !== undefined) this.revealed = { id: last }
        },

        addTrack() {
            if (!this.checkEdit()) return
            this.syncTracks()
            this.commit(this.layers, { kept: [...this.kept, newTrack(this.tracks)] })
            this.selected = this.card ? this.selected : []
        },
        /** Имя обрезается до 60 знаков, пустое не сохраняется. */
        renameTrack(id: number, name: string) {
            const title = name.trim().slice(0, MAX_NAME_LENGTH)
            const track = this.tracks.find((item) => item.id === id)
            if (!title || !track || title === track.name || !this.checkEdit()) return
            const rename = <T extends Layer | Track>(item: T, own: number) =>
                own === id ? { ...item, name: title } : item
            this.syncTracks()
            const isKept = this.kept.some((item) => item.id === id)

            this.commit(
                this.layers.map((layer) => rename(layer, layer.track)),
                { kept: isKept ? this.kept.map((item) => rename(item, item.id)) : undefined },
            )
            if (!this.card) return
            const { layer, origin } = this.card

            this.card = {
                ...this.card,
                layer: rename(layer, layer.track),
                origin: origin && rename(origin, origin.track),
            }
        },
        renameMain(name: string) {
            const title = name.trim().slice(0, MAX_NAME_LENGTH)
            if (!title || title === this.mainTitle || !this.checkEdit()) return

            this.commit(this.layers, { mainName: title })
        },
        /** Пустую убирает сразу, со слоями — после вопроса. */
        async removeTrack(id: number) {
            const find = () => this.tracks.find((track) => track.id === id)
            const count = () => this.shown.filter(({ track }) => track === id).length
            const track = find()
            if (!track || !this.checkEdit()) return
            if (count()) {
                const title = `Удалить «${track.name}»?`
                const text = () => `На слое ${layerCount(count())}.`

                if (!(await usePultUi().ask({ title, text, yes: TEXTS.remove, danger: true }))) return
                if (!this.checkEdit()) return
                if (!find()) return usePultUi().say(CHANGED)
            }
            if (this.card?.layer.track === id) this.card = this.picker = null
            this.syncTracks()
            this.commit(
                this.layers.filter((layer) => layer.track !== id),
                { kept: this.kept.filter((item) => item.id !== id) },
            )
            this.selected = this.selected.filter((item) => this.shown.some((layer) => layer.id === item))
            useHistory().offer('Слой удалён')
        },

        /** Ставит новый слой и открывает его карточку. На сервер он уйдёт после «Готово». */
        create(place: LayerPlace, look: LayerLook) {
            const { limits } = this
            const track = this.tracks.find(({ id }) => id === place.track)
            if (!track || !this.checkEdit() || !limits || !this.closeCard()) return
            const span = placeSpan(this.layers, place, limits, useSchedule().spans)
            if (!span) return usePultUi().say('Здесь нет свободного места')
            const layer: Layer = { id: newLayerId(), track: track.id, name: track.name, ...span, look }
            if (!this.hasRoom([layer])) return

            usePultUi().withdraw()
            this.card = { layer, origin: null, fresh: true, picked: look.kind === 'graphic' }
            this.selected = [layer.id]
        },
        /** Меняет место и длину слоёв одним шагом и добавляет копии `added`. Слой из открытой карточки меняется в ней. */
        change(layers: readonly Layer[], added: readonly Layer[] = []) {
            if (!this.checkEdit() || !this.hasRoom([...layers, ...added])) return
            const { card, limits } = this
            // Пока элемент тащили, он мог выйти.
            const late = layers.some((layer) => {
                const now = this.shown.find(({ id }) => id === layer.id)

                return now && limits && isLate(now, layer, limits.from)
            })
            if (late) return usePultUi().say(TOO_LATE)
            const edited = card && layers.find(({ id }) => id === card.layer.id)

            if (edited) card.layer = withChanges([card.layer], [edited])[0]!
            this.commit(
                withChanges(
                    this.layers,
                    layers.filter((layer) => layer !== edited),
                    added,
                ),
            )
            if (!added.length) return
            const known = new Set(this.shown.map(({ id }) => id))
            this.selected = [...layers, ...added].map(({ id }) => id).filter((id) => known.has(id))
        },
        /** Ставит элементы на места, куда их увезли ролики этих дней. На сервер они уйдут после дней. */
        follow(next: Layer[], dates: readonly string[]) {
            useSchedule().hold(dates, diffLayers(this.shown, next))
            this.commit(this.carried(next))
            this.selected = this.selected.filter((id) => this.shown.some((layer) => layer.id === id))
        },
        /** Элемент открытой карточки сейчас уберут: сохраняет её правки отдельным шагом, чтобы отмена вернула и их. */
        keepDropped(next: readonly Layer[]) {
            if (this.card && !next.some(({ id }) => id === this.card!.layer.id)) this.keepCard()
        },
        /** День записан: элементы, которые его ждали, можно отправлять. */
        release() {
            this.keepDraft()
            this.retrySave()
        },
        /** Возвращает элементы, которые поехали за роликами: день на сервере не изменился. */
        giveBack(changes: LayersStep['layers']) {
            const { card } = this

            if (card) {
                // Карточку могли двигать и дальше: её место само по себе, место элемента само по себе.
                const own = changes.filter(({ id }) => id === card.layer.id)
                const [layer] = returnLayers([card.layer], own)
                const [origin = null] = card.origin ? returnLayers([card.origin], own) : []

                this.card = layer ? { ...card, layer, origin } : null
                if (!layer) this.picker = null
            }
            this.put(returnLayers(this.layers, changes))
            this.forget(changes.map(({ id }) => id))
        },
        /** Элементы на новых местах без правок открытой карточки. Сама она едет вместе со своим элементом. */
        carried(next: readonly Layer[]): Layer[] {
            const { card } = this
            const place = card && next.find(({ id }) => id === card.layer.id)
            const moved = <T extends Layer | null>(layer: T): T =>
                layer && place ? { ...layer, start: place.start, duration: place.duration } : layer

            if (card && place) this.card = { ...card, layer: moved(card.layer), origin: moved(card.origin) }
            else if (card) this.card = this.picker = null
            return next.flatMap((layer) => {
                if (layer.id !== card?.layer.id) return [layer]
                const stored = this.layers.find(({ id }) => id === layer.id)

                return stored ? [moved(stored)] : []
            })
        },
        /** Дублирует элементы: каждая копия встаёт следом за своим на том же слое. */
        duplicate(ids: readonly number[]) {
            const { limits } = this
            if (!limits || !this.checkEdit() || !this.closeCard()) return
            const sources = this.layers.filter(({ id }) => ids.includes(id)).sort((a, b) => a.start - b.start)
            const newId = newLayerIds()
            const copies: Layer[] = []

            for (const layer of sources) {
                const spot = copySpot(layer, [...this.layers, ...copies], limits, useSchedule().spans)
                if (!spot) return usePultUi().say('Здесь нет свободного места')
                copies.push({ ...layer, ...spot, id: newId() })
            }
            if (this.addCopies(copies)) this.revealed = { id: copies.at(-1)!.id }
        },
        /** Ставит готовые копии одним шагом и выбирает их. */
        addCopies(copies: Layer[]): boolean {
            if (!copies.length || !this.checkEdit() || !this.hasRoom(copies)) return false

            this.commit([...this.layers, ...copies])
            this.selected = copies.map(({ id }) => id)
            return true
        },
        /** Элемент уже вышел: удалить и обрезать его нельзя, а поставить снова можно. */
        isPast(layer: Layer) {
            return this.limits !== null && stageOf(layer, this.limits.from) === 'past'
        },
        /** Спрашивает и удаляет слои одним шагом, потом предлагает «Вернуть». `true` — удалены. */
        async remove(ids: number[]): Promise<boolean> {
            // Новый элемент ещё нигде не записан, удалять нечего.
            if (this.card?.fresh && ids.every((id) => id === this.card!.layer.id)) {
                this.cancelCard()
                return true
            }
            const ui = usePultUi()
            const find = () => this.shown.filter(({ id }) => ids.includes(id))
            const targets = find()
            if (!targets.length || !this.checkEdit()) return false
            if (targets.some((layer) => this.isPast(layer))) {
                ui.say(TEXTS.past)
                return false
            }
            const name = targets.length > 1 ? layerCount(targets.length) : `«${layerTitle(targets[0]!.look)}»`

            if (!(await ui.ask({ title: `Удалить ${name}?`, yes: TEXTS.remove, danger: true }))) return false
            if (!this.checkEdit()) return false
            if (find().length !== targets.length) {
                ui.say(CHANGED)
                return false
            }
            // Правки карточки остаются отдельным шагом, чтобы «Вернуть» отдала слой с ними.
            if (this.card && !ids.includes(this.card.layer.id)) {
                if (!this.closeCard()) return false
            } else if (this.card?.fresh) this.card = this.picker = null
            else this.keepCard()
            const left = this.layers.filter(({ id }) => !ids.includes(id))
            const count = this.layers.length - left.length

            this.selected = []
            if (!count) return true
            this.commit(left)
            useHistory().offer(count > 1 ? `Удалено: ${layerCount(count)}` : 'Элемент удалён')
            return true
        },

        openCard(id: number) {
            if (this.card?.layer.id === id || !this.checkEdit() || !this.closeCard()) return
            const layer = this.layers.find((item) => item.id === id)
            if (!layer) return
            if (isOver(layer, this.now!)) return usePultUi().say(TEXTS.past)

            usePultUi().withdraw()
            const { kind, picture } = layer.look

            // Текст и фигуру пульт нарисует заново, картинку должен выбрать человек.
            if (layer.missing && kind === 'graphic') {
                this.card = { layer, origin: layer, fresh: false, gone: picture?.path }
                this.picker = 'replace'
            } else this.card = { layer: present(layer), origin: present(layer), fresh: false }
            this.selected = [id]
        },
        /** Правка в карточке, до «Готово» никуда не уходит. */
        editCard(look: LayerLook) {
            const { card } = this
            if (!card) return
            const { layer } = card
            const missing = layer.missing && look.kind === 'graphic' && look.picture?.path === layer.look.picture?.path
            const turned = look.kind === 'graphic' && layer.look.kind !== 'graphic'
            const picked = card.picked || turned
            const height = turned ? undefined : card.height

            this.card = { ...card, picked, height, layer: { ...(missing ? layer : present(layer)), look } }
        },
        /** Картинка открылась и встала в `box`: только что выбранную и слишком высокую уменьшает под кадр. */
        fitPicked(box: LayerBox) {
            const { card } = this
            if (card?.layer.look.kind !== 'graphic') return
            const { picked, height } = card

            card.height = box.size[1]
            if (!picked) return
            card.picked = false
            const look = fitHeight(card.layer.look, box, this.canvas, height)
            if (look !== card.layer.look) this.editCard(look)
        },
        /** «Готово». Без своих правок только закрывает: элемент мог измениться в другом окне. */
        saveCard() {
            const { card, limits } = this
            if (card && !isEdited(card)) return this.cancelCard()
            if (!card || !this.checkEdit() || !limits) return
            const ui = usePultUi()
            const { spans } = useSchedule()
            let layer = cropToSpan(card.layer, spans)
            const rest = this.layers.filter(({ id }) => id !== layer.id)
            const row = rest.filter(({ track }) => track === layer.track)

            if (isOver(layer, this.now!)) {
                if (!card.fresh) return ui.say(TOO_LATE)
                // Новый элемент писали дольше, чем он стоит: встаёт сразу за LIVE.
                const shift = placeAfterLive(layer, limits).start - layer.start
                const next = shiftLayers([layer], { shift, rows: 0 }, rest, this.tracks, limits, spans)
                if (!next) return ui.say('Здесь нет свободного места')
                layer = next[0]!
            } else if (row.some((item) => item.start < layer.start + layer.duration && !isOver(item, layer.start))) {
                // Пока карточка была открыта, место могли занять в другом окне.
                const moved = moveLayers([layer], { shift: 0, rows: 0 }, rest, this.tracks, limits, { spans })
                if (!moved) return ui.say('Здесь нет свободного места')
                layer = moved[0]!
            }
            if (!this.hasRoom([layer])) return
            this.card = { ...card, layer }
            this.keepCard()
        },
        /** Закрывает карточку и запоминает её правки. */
        keepCard() {
            const { card } = this
            if (!card) return
            if (!isEdited(card)) return this.cancelCard()

            this.card = this.picker = null
            const stored = this.layers.find(({ id }) => id === card.layer.id)
            // Вместо заглушки встаёт новый элемент: прежний записан на сервере без места в кадре.
            const revived = stored?.missing && !card.layer.missing
            // Дорожку могли переименовать в другом окне.
            const name = this.tracks.find(({ id }) => id === card.layer.track)?.name ?? card.layer.name
            const layer = { ...card.layer, name, ...(revived && { id: newLayerId() }) }

            if (revived) {
                this.selected = this.selected.map((id) => (id === stored.id ? layer.id : id))
                this.commit([...this.layers.filter(({ id }) => id !== stored.id), layer])
                return
            }
            this.commit(
                stored ? this.layers.map((item) => (item.id === layer.id ? layer : item)) : [...this.layers, layer],
            )
        },
        /** Сохраняет открытую карточку перед другим действием. `false` — сохранить её нельзя. */
        closeCard(): boolean {
            if (this.uploading) {
                usePultUi().say(TEXTS.uploading)
                return false
            }
            this.saveCard()
            return this.card === null
        },
        /** «Отмена»: возвращает как было, новый слой убирает без вопроса. */
        cancelCard() {
            if (this.card?.fresh) this.selected = []
            this.card = this.picker = null
        },
        /** Закрывает список картинок, если в нём ничего не загружают. */
        closePicker() {
            if (!this.uploading) this.picker = null
        },
        /** Картинка выбрана в списке: ставит новый слой или меняет картинку в карточке. */
        pickPicture(picture: NonNullable<LayerLook['picture']>) {
            const { picker, card } = this

            this.picker = null
            if (picker === 'replace') {
                if (!card) return
                const look = replacePicture(card.layer.look, picture)
                const height = card.layer.look.kind === 'graphic' ? card.height : undefined

                this.card = { ...card, layer: { ...present(card.layer), look }, gone: undefined, picked: true, height }
            } else if (picker) {
                const { limits } = this

                this.create(limits ? placeAfterLive(picker, limits) : picker, pictureLook(picture))
            }
        },

        /** Файл из этой папки или сам файл нужен элементу. `source` — картинка элемента на сервере. */
        usesFile(layer: Layer, source: unknown, path: string) {
            const file = typeof source === 'string' ? relativeSource(source, useBroadcast().storageRoot) : ''

            return !layer.missing && (showsPicture(layer.look, path) || (!!file && isInside(file, path)))
        },
        /** Где ещё не вышедшие элементы показывают этот файл или файлы из этой папки, по свежему ответу сервера. */
        async usesOf(path: string): Promise<LayerUse[]> {
            // Пока правка с этим файлом не записана, ответ сервера был бы неверным. Остальные правки не мешают.
            const waiting = () => awaitsFile(this, (layer, source) => this.usesFile(layer, source, path))

            if (waiting()) await this.flush()
            if (waiting()) throw new Error('правки элементов ещё не сохранены')
            const own = session
            const before = commands
            const status = await api.getLayers(this.channel!)
            const { now } = this
            if (now === null) throw new Error('время сервера неизвестно')

            if (own === session && before === commands && !this.saving) this.accept(status)
            const { card } = this
            const uses = Object.values(this.read(status.layers))
                .filter(({ layer, settings }) => !isOver(layer, now) && this.usesFile(layer, settings.source, path))
                .map(({ layer }) => layer)

            if (card && this.usesFile(card.layer, '', path) && !uses.some(({ id }) => id === card.layer.id)) {
                uses.push(card.layer)
            }
            return uses
                .sort((a, b) => a.start - b.start)
                .map(({ id, look, start }) => ({ id, title: layerTitle(look), start: layerPoint(start) }))
        },

        /**
         * Перед удалением файла убирает из эфира элементы, которым он нужен: на слое остаются заглушки. Возвращает
         * действие, которое вернёт всё назад, если файл не удалился.
         */
        async hidePicture(path: string): Promise<() => void> {
            const own = session
            const channel = this.channel!
            const { dayStart } = useBroadcast()
            const known = { ...this.base }
            const now = this.now ?? -Infinity
            const ids = this.layers
                .filter(
                    (layer) => !isOver(layer, now) && this.usesFile(layer, this.base[layer.id]?.settings.source, path),
                )
                .map(({ id }) => id)
            const mark = (missing: boolean) => {
                const change = (layer: Layer): Layer => (missing ? { ...layer, missing: true } : present(layer))

                if (ids.length) this.put(this.layers.map((layer) => (ids.includes(layer.id) ? change(layer) : layer)))
                if (!this.card) return
                const { layer, origin } = this.card
                const shows = (item: Layer) => showsPicture(item.look, path)

                this.card = {
                    ...this.card,
                    layer: shows(layer) ? change(layer) : layer,
                    origin: origin && shows(origin) ? change(origin) : origin,
                    ...(shows(layer) && { gone: missing ? layer.look.picture?.path : undefined }),
                }
            }

            // На другом канале у элементов бывают те же номера, поэтому там возвращаем показ мимо хранилища.
            const restore = async () => {
                if (own === session) return mark(false)
                await showAgain(channel, ids, dayStart, known).catch((error) =>
                    usePultUi().fail('Элементы не сохранены', error),
                )
            }

            mark(true)
            if (ids.length) await this.flush()
            if (own !== session) {
                await restore()
                throw new Error('канал переключили')
            }
            if (ids.some((id) => this.base[id] && !this.base[id].layer.missing)) {
                mark(false)
                throw new Error('картинка стоит на слое, а убрать её из эфира не вышло')
            }
            return () => void restore()
        },

        /** Меняет путь картинки в элементах после переименования файла или папки. Не записалось — бросает ошибку. */
        async renamePicture(from: string, to: string) {
            const own = session
            const now = this.now ?? -Infinity
            const next = this.layers.map((layer) => (isOver(layer, now) ? layer : renamePicture(layer, from, to)))
            const ids = next.filter((layer, index) => layer !== this.layers[index]).map(({ id }) => id)

            if (this.card) {
                const { layer, origin } = this.card

                this.card = {
                    ...this.card,
                    layer: renamePicture(layer, from, to),
                    origin: renamePicture(origin, from, to),
                }
            }
            if (ids.length) {
                this.put(next)
                await this.flush()
                if (own !== session) return
            }
            const wrong = ids.some((id) => {
                const want = this.layers.find((layer) => layer.id === id)

                return want && taskFor(want, this.base[id])
            })
            if (wrong) throw new Error('элементы на слоях не обновились')
            // Вышедшие ставят снова, путь нужен и им. Их запись никого не держит.
            const all = this.layers.map((layer) => renamePicture(layer, from, to))
            if (all.some((layer, index) => layer !== this.layers[index])) this.put(all)
        },
    },
})
