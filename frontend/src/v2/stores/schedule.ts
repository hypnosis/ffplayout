import { defineStore } from 'pinia'

import { useConfig } from '@/stores/config'
import * as api from '../api'
import { clipCount, clockText, dayName, hoursMinutes, lengthText, shiftDay, timer } from '../format'
import {
    createDrafts,
    type Draft,
    mergeDraft,
    missedClips,
    reviveDraft,
    type SaveProblem,
    type StoredDraft,
} from '../drafts'
import { cardTime, createFiller, followGaps, shortestLoop, splitByRepeats } from '../gapFiller'
import { changesOver, copiesOver, followClips, layersOver, slotsOf, spansOf, withTime } from '../follow'
import {
    airAt,
    createCuts,
    jumpStart,
    nextClip,
    previousClip,
    replayOf,
    splitBySwitch,
    switchFuture,
    type Whole,
} from '../jump'
import { type Layer, layerPoint, layerTime, layerTitle, type TimeLimits } from '../layers'
import { joinChanges, type LayersStep, newLayerIds, renamePicture } from '../layerSync'
import { airRange, changedIds, placeOnAir, type Range, seekStart, startOnAir } from '../onAir'
import {
    afterRemoval,
    airOfStep,
    asksOnAir,
    canRevert,
    type ClipEdge,
    clipKey,
    clipsToProgram,
    createClip,
    earliestStart,
    fillerTitle,
    findSlot,
    firstChange,
    gapsOf,
    type HistoryStep,
    isInside,
    isLocked,
    isReservation,
    liveLength,
    MIN_CLIP_SECONDS,
    programToClips,
    programToFillers,
    renameFillers,
    renameSources,
    resizeLive,
    segments,
    slotAfter,
    whyMoved,
    snapEdge,
    snapStart,
    trimClip,
} from '../schedule'
import { fingerprint, snapshot, syncProgram, type SyncState } from '../playlistSync'
import { TEXTS } from '../texts'
import type { RibbonPoint } from '../timeline'
import type { Clip, ClipSource, DayPlaylist, GapFiller, Segment } from '../types'
import { holdWindow, openWindows, windowId } from '../windows'
import { useBroadcast } from './broadcast'
import { type HistoryMark, useHistory } from './history'
import { useLayers } from './layers'
import { usePultUi } from './ui'

/** Сегодня и ещё 13 дней: столько можно планировать и столько просматриваем, прежде чем удалить или переименовать файл. */
const HORIZON_DAYS = 14
/** Сервер принимает не больше 16 запросов в секунду на всю страницу. */
const PAUSE_MS = 100
/** Меньший сдвиг расписания зритель не заметит, когда эфир к нему вернётся. */
const SHIFT_LIMIT = 2
const CHANGED = 'Расписание изменилось, повторите'
const SHIFTED = 'Эфир идёт со сдвигом'
const NOT_SWITCHED = 'Не переключилось'
/** Через сколько повторить запись, если сервер не ответил, а поток состояния жив. */
const RETRY_MS = 5000
/** Столько раз подряд день должен остаться прежним, чтобы считать, что потерянная запись до него уже не дойдёт. */
const QUIET_READS = 3

export interface ScheduleDay extends SyncState {
    date: string
    clips: Clip[]
    /** Свои заставки, не больше одной на промежуток. */
    fillers: GapFiller[]
    channelName: string
    /** Есть правки, которых ещё нет на сервере. */
    dirty: boolean
    saving: boolean
    problem: SaveProblem
    /** Правки могли устареть: перед записью прошедшее и то, что в эфире, берём с сервера. */
    aged: boolean
    /** Правка меняет то, что в эфире: пока она свежая, это не берём с сервера. */
    touchesAir: boolean
    /** Правки элементов, которые поехали за роликами. На сервер они уходят после дня. */
    follows: LayersStep['layers']
    /** Правки лежат в браузере и переживут закрытие вкладки. */
    stored: boolean
    /**
     * Каким день был до ролика, который ставят под LIVE. Есть, пока сервер не ответил. В черновик такая правка не
     * попадает: через минуту она уже ни к чему.
     */
    trial: { clips: Clip[]; fillers: GapFiller[]; saved: string; history: HistoryMark } | null
}

/** Каким станет день после правки. */
export interface DayChange {
    date: string
    clips: Clip[]
    fillers?: GapFiller[]
    air?: HistoryStep['air']
}

export interface ScheduleUse {
    date: string
    /** Ролик или заставка, где стоит файл. */
    clip: Pick<Segment, 'name' | 'start'>
}

const pause = () => new Promise((resolve) => setTimeout(resolve, PAUSE_MS))
const saves = new Map<string, Promise<boolean>>()
const loads = new Map<string, Promise<ScheduleDay | null>>()
/** Меняется при смене канала, чтобы прежние ответы не попали в новое расписание. */
let session = 0
const drafts = createDrafts(windowId)
const cuts = createCuts()
/** Вопросы о версии дня и слоёв идут по одному. */
let versionAsked: Promise<unknown> = Promise.resolve()

holdWindow()

export const useSchedule = defineStore('pult-schedule', {
    state: () => ({
        channel: null as number | null,
        days: {} as Record<string, ScheduleDay>,
        /** День, который показан в середине таймлайна. `null` — таймлайн ещё не открыт. */
        shown: null as string | null,
        /** Дни на экране и рядом с ними: их загружаем и обновляем. */
        near: [] as string[],
        /** День выбранного ролика или заставки. Показанный день может быть уже другим. */
        selectedDate: null as string | null,
        selectedClip: null as string | null,
        /** Ролики, выбранные вместе с `selectedClip`. */
        alsoSelected: [] as string[],
        /** Начало выбранного промежутка с заставкой. Действует, пока не выбран ролик. */
        selectedGap: null as number | null,
        /** Сколько раз пробовали править при закрытом замке. На каждую попытку таймлайн подсвечивает замок. */
        lockedAttempts: 0,
        /** Почему день не загрузился. */
        loadErrors: {} as Record<string, string>,
        /** Жёлтый маркер: сюда «+» поставит ролик. */
        marker: null as RibbonPoint | null,
        /** Правка, которую надо показать: отменили её, а место может быть за экраном. */
        revealed: null as { date: string; start: number } | null,
        /** Когда последняя правка дошла до сервера. */
        savedAt: 0,
        /** Ролик ставят под LIVE: эфир ещё не переключился. */
        jumping: false,
    }),

    getters: {
        /** Показанный день, в него ставит «+». Пусто, пока не известно время сервера. */
        date(): string {
            return this.shown ?? useBroadcast().today ?? ''
        },
        day(): ScheduleDay | null {
            return this.days[this.date] ?? null
        },
        title(): string {
            const { today } = useBroadcast()

            return today && this.date ? dayName(this.date, today) : ''
        },
        clip(): Clip | null {
            return this.days[this.selectedDate ?? '']?.clips.find((clip) => clip.id === this.selectedClip) ?? null
        },
        /** Все выбранные ролики. */
        selectedClips(): string[] {
            const known = new Set(Object.values(this.days).flatMap(({ clips }) => clips.map(({ id }) => id)))

            return [this.selectedClip ?? '', ...this.alsoSelected].filter((id) => known.has(id))
        },
        /** Выбранная заставка. */
        gap(): Segment | null {
            if (this.selectedClip !== null || this.selectedGap === null) return null
            const day = this.days[this.selectedDate ?? '']
            const list = day ? segments(day.clips, useBroadcast().dayLength, day.fillers) : []

            return list.find((item) => item.kind === 'filler' && item.start === this.selectedGap) ?? null
        },
        /** Границы роликов и заставок для элементов. */
        spans(): TimeLimits[] {
            return spansOf(slotsOf(this.days, useBroadcast().dayLength))
        },
        /** Элементы, которые ждут записи дня. */
        held: (state): Set<number> =>
            new Set(Object.values(state.days).flatMap(({ follows }) => follows.map(({ id }) => id))),
        /** Элементы, которые едут за роликом под LIVE, пока сервер не ответил. */
        tried: (state): Set<number> =>
            new Set(
                Object.values(state.days).flatMap(({ trial, follows }) => (trial ? follows.map(({ id }) => id) : [])),
            ),
        /** Есть права на расписание, и время сервера известно. */
        canWrite(): boolean {
            const rights = useConfig().permissions?.playlists

            return useBroadcast().today !== null && (!rights || (rights.write && rights.update))
        },
        /** Правки разрешены, и замок открыт. */
        canEdit(): boolean {
            return this.editHint === undefined
        },
        /** Почему расписание сейчас нельзя менять. `undefined` — можно. */
        editHint(): string | undefined {
            return this.lockHint ?? useLayers().loadHint
        },
        /** То же для удаления роликов: элементы при нём остаются на месте, и знать их не нужно. */
        lockHint(): string | undefined {
            if (useBroadcast().today === null) return TEXTS.disconnected
            if (!this.canWrite) return TEXTS.noRights
            return usePultUi().timelineLocked ? TEXTS.locked : undefined
        },
        /** Почему эфиру сейчас нельзя дать команду. `undefined` — можно. */
        airHint(): string | undefined {
            const { online, status, canControl } = useBroadcast()

            if (!online) return TEXTS.disconnected
            if (!canControl) return TEXTS.noRights
            return status?.running && status.ingest ? 'Идёт прямой эфир, сначала отключите его' : undefined
        },
        /** День, в который ставит «+»: где стоит маркер, а без него — показанный. */
        addDate(): string {
            return this.marker?.date ?? this.date
        },
        /** Почему «+» сейчас ничего не поставит. `undefined` — можно. */
        addHint(): string | undefined {
            return this.editHint ?? (this.days[this.addDate] ? undefined : 'Расписание не загружено')
        },
        /** Последний день, на который можно планировать. */
        lastDate(): string {
            const { today } = useBroadcast()

            return today ? shiftDay(today, HORIZON_DAYS - 1) : ''
        },
        /** Есть правки, которых ещё нет на сервере. */
        unsaved: (state) => Object.values(state.days).some((day) => day.dirty || day.saving),
        /** Есть правки, которые пропадут вместе с вкладкой: браузер не смог их сохранить. */
        atRisk: (state) => Object.values(state.days).some((day) => (day.dirty || day.saving) && !day.stored),
        /** Почему правки не записались. */
        problem: (state): SaveProblem => {
            const problems = Object.values(state.days).map((day) => day.problem)

            return problems.includes('link') ? 'link' : problems.includes('refused') ? 'refused' : ''
        },
    },

    actions: {
        /** Вызывает только V2View при входе и смене канала. На том же канале несохранённые дни остаются. */
        open(channel: number) {
            if (channel === this.channel) {
                const unsaved = Object.entries(this.days).filter(([, day]) => day.dirty || day.saving)

                this.days = Object.fromEntries(unsaved)
                useHistory().keepDays(Object.keys(this.days))
                this.shown = null
                this.near = []
                this.loadErrors = {}
                this.selectClip(null)
                return
            }
            session++
            loads.clear()
            saves.clear()
            this.$reset()
            useHistory().$reset()
            this.channel = channel
        },

        /** День, где лежит ролик. */
        dateOf(id: string) {
            return Object.values(this.days).find(({ clips }) => clips.some((clip) => clip.id === id))?.date ?? this.date
        },

        clipsOf(date: string): Clip[] {
            return this.days[date]?.clips ?? []
        },

        fillersOf(date: string): GapFiller[] {
            return this.days[date]?.fillers ?? []
        },

        /** Клипы и заставки дня по порядку. */
        segmentsOf(date: string): (Clip | Segment)[] {
            const day = this.days[date]

            return day ? segments(day.clips, useBroadcast().dayLength, day.fillers) : []
        },

        /** Загружает день один раз. Свежую версию берёт `refresh`. */
        async load(date: string): Promise<ScheduleDay | null> {
            if (this.days[date]) return this.days[date]
            const own = session
            const request =
                loads.get(date) ??
                api
                    .getPlaylist(this.channel!, date)
                    .then((playlist) => {
                        if (own !== session) return null
                        // Пока день загружался, его могли взять из черновика.
                        return this.days[date] ?? this.accept(playlist)
                    })
                    .finally(() => own === session && loads.delete(date))

            loads.set(date, request)
            try {
                const day = await request

                if (own === session) delete this.loadErrors[date]
                return day
            } catch (error) {
                if (own === session) this.loadErrors[date] = api.errorText(error)
                return null
            }
        },

        parse({ program }: DayPlaylist) {
            const { storageRoot, dayLength } = useBroadcast()
            const clips = programToClips(program, storageRoot)

            return { clips, fillers: programToFillers(program, storageRoot, clips, dayLength) }
        },

        accept(playlist: DayPlaylist): ScheduleDay {
            const { date } = playlist

            this.days[date] = {
                date,
                ...this.parse(playlist),
                saved: snapshot(playlist),
                sent: null,
                channelName: playlist.channel || useConfig().channels[useConfig().i]?.name || '',
                dirty: false,
                saving: false,
                problem: '',
                aged: false,
                touchesAir: false,
                follows: [],
                stored: false,
                trial: null,
            }
            return this.days[date]
        },

        /**
         * Берёт из браузера неотправленные правки: свои и тех окон, которые уже закрыты. Правки открытого окна
         * отправит оно само. Прошедшие дни убирает.
         */
        async takeDrafts() {
            const own = session
            const open = await openWindows()
            const { online, today } = useBroadcast()
            const { channel } = this
            if (own !== session || channel === null || !online || !today || !this.canWrite) return
            // Без настроек канала не взять элементы, а они должны прийти вместе с днём.
            if (useConfig().playoutConfigChannel !== channel) return

            const taken: string[] = []
            const late: LayersStep['layers'] = []

            for (const { owner, draft } of drafts.list(channel)) {
                const { date } = draft
                const day = this.days[date]

                if (owner !== windowId && open.has(owner)) continue
                if (day?.dirty || day?.saving) continue
                if (date < today) {
                    late.push(...(draft.follows ?? []))
                    drafts.remove(channel, date, owner)
                    continue
                }
                this.takeDraft(reviveDraft(draft))
                if (this.days[date]!.stored && owner !== windowId) drafts.remove(channel, date, owner)
                taken.push(date)
            }
            // Элементы берём до записи дня: не примут его — вернём и их.
            useLayers().takeDrafts(open)
            // Прошедший день уже не записать: его ролики остались на месте.
            this.giveBack(late)
            taken.forEach((date) => void this.save(date))
        },
        /** Окна, правки дней которых лежат в браузере и ещё не взяты: их элементы ждут этих дней. */
        waitingOwners(): Set<string> {
            const isTaken = ({ owner, draft }: StoredDraft) => {
                const day = this.days[draft.date]

                return owner === windowId && !!(day?.dirty || day?.saving)
            }
            const left = this.channel === null ? [] : drafts.list(this.channel).filter((item) => !isTaken(item))

            return new Set(left.flatMap(({ owner, draft }) => (draft.follows?.length ? [owner] : [])))
        },

        takeDraft({ date, clips, fillers, saved, sent, channelName, follows = [] }: Draft) {
            this.days[date] = {
                date,
                clips,
                fillers,
                saved,
                sent,
                channelName,
                dirty: true,
                saving: false,
                problem: '',
                aged: true,
                touchesAir: false,
                follows,
                stored: false,
                trial: null,
            }
            useHistory().forgetDay(date)
            this.keepDraft(this.days[date])
        },

        keepDraft(day: ScheduleDay) {
            const { date, clips, fillers, saved, sent, channelName, follows } = day
            if (day.trial) {
                day.stored = false
                return
            }

            day.stored = drafts.write(this.channel!, {
                date,
                clips,
                fillers,
                saved,
                sent,
                channelName,
                follows,
                savedAt: Date.now(),
            })
        },

        /** Подхватывает правки, сделанные в другом окне. День с несохранёнными правками не трогает. */
        async refresh(date: string) {
            try {
                await this.reread(date)
            } catch {
                // О потере связи уже сообщает строка состояния.
            }
        },

        /** То же, но с ошибкой, если узнать свежую версию не вышло. */
        async reread(date: string): Promise<ScheduleDay> {
            const day = this.days[date]
            if (!day) {
                const loaded = await this.load(date)

                if (!loaded) throw new Error(this.loadErrors[date] || 'расписание не загружено')
                return loaded
            }
            if (day.dirty || day.saving) return day
            const own = session
            const playlist = await api.getPlaylist(this.channel!, date)
            const untouched = own === session && this.days[date] === day && !day.dirty && !day.saving

            if (untouched && snapshot(playlist) !== day.saved) this.replaceDay(playlist)
            return this.days[date] ?? day
        },

        /** Берёт день с сервера вместо своего. Элементы, которые поехали за своими роликами, возвращаются. */
        replaceDay(playlist: DayPlaylist) {
            const follows = this.days[playlist.date]?.follows ?? []

            this.accept(playlist)
            // Шаги отмены описывают прежнюю версию дня.
            useHistory().forgetDay(playlist.date)
            this.giveBack(follows)
        },

        /** Элементы поедут на сервер после этих дней. Каждый ждёт тот день, где стоит он или стоял. */
        hold(dates: readonly string[], changes: LayersStep['layers']) {
            const dayOf = (layer: Layer | null) => layer && layerPoint(layer.start).date
            const own = changes.map((change) => {
                const days = dates.filter((date) => [dayOf(change.before), dayOf(change.after)].includes(date))

                return { change, days: days.length ? days : dates.slice(0, 1) }
            })

            for (const date of dates) {
                const day = this.days[date]!

                day.follows = joinChanges(
                    day.follows,
                    own.flatMap(({ change, days }) => (days.includes(date) ? [change] : [])),
                )
            }
        },
        /** Возвращает элементы: день, которого они ждали, не записан. */
        giveBack(changes: LayersStep['layers']) {
            if (!changes.length) return
            const ids = new Set(changes.map(({ id }) => id))

            for (const day of Object.values(this.days)) day.follows = day.follows.filter(({ id }) => !ids.has(id))
            useLayers().giveBack(changes)
        },

        selectClip(id: string | null) {
            this.selectedClip = id
            this.selectedDate = id === null ? null : this.dateOf(id)
            this.selectedGap = null
            this.alsoSelected = []
        },
        /** Добавляет ролик к выбранным или убирает из них. */
        toggleClip(id: string) {
            const { selectedClips } = this
            const [first, ...others] = selectedClips.includes(id)
                ? selectedClips.filter((item) => item !== id)
                : [id, ...selectedClips]

            this.selectClip(first ?? null)
            this.alsoSelected = others
        },
        selectGap(start: number, date: string) {
            this.selectClip(null)
            this.selectedDate = date
            this.selectedGap = start
        },

        /** Раньше этого времени в этот день ставить нельзя. */
        earliest(date: string) {
            const { today, position, running, dayLength, status, current } = useBroadcast()

            if (!today || position === null || date < today) return dayLength
            if (date > today) return 0
            const loop = status?.running && current?.kind === 'filler' ? status.media.out - status.media.in : 0

            return Math.min(dayLength, earliestStart(this.clipsOf(date), position, running === true, loop))
        },
        isLocked(clip: Segment, day?: string) {
            const { today, position, running } = useBroadcast()
            const date = day ?? this.date

            if (!today || position === null || date < today) return true
            return date === today && isLocked(clip, position, running === true)
        },
        /** Куда встанет ролик, если отпустить его на `wanted`. `null` — места нет. */
        slotFor(wanted: number, duration: number, ignoreId?: string, day?: string) {
            const date = day ?? this.date
            const from = this.earliest(date)

            return findSlot(wanted, duration, this.clipsOf(date), { from, length: useBroadcast().dayLength, ignoreId })
        },
        /** То же с притягиванием к соседям и пяти минутам. `tolerance` — сколько секунд в 8 пикселях. */
        snappedSlotFor(wanted: number, duration: number, tolerance: number, date: string, ignoreId?: string) {
            const start = snapStart(wanted, duration, this.clipsOf(date), tolerance, ignoreId)

            return this.slotFor(start, duration, ignoreId, date)
        },

        /** Куда «+» поставит ролик такой длины. `null` — места нет. */
        addSlot(duration: number) {
            const { marker, addDate } = this
            const from = this.earliest(addDate)
            if (!marker) return this.slotFor(from, duration, undefined, addDate)

            return slotAfter(marker.seconds, duration, this.clipsOf(addDate), {
                from,
                length: useBroadcast().dayLength,
            })
        },
        /** Подпись «+» для ролика такой длины. */
        addPlace(duration: number) {
            const { marker, addDate } = this
            if (!marker) return 'На ближайшее свободное место'
            const start = this.addSlot(duration)
            if (start === null) return 'После маркера в этом дне нет места'
            const { today } = useBroadcast()
            const day = addDate === today ? '' : `${dayName(addDate, today ?? '')}, `
            const time = this.markerText(start)

            return start === marker.seconds
                ? `На маркер: ${day}${time}`
                : `${this.whyMoved(duration)}, встанет на ${day}${time}`
        },
        /** Почему ролик не встанет ровно на маркер. */
        whyMoved(duration: number) {
            const { today, position, dayLength } = useBroadcast()
            const { date, seconds } = this.marker!

            return whyMoved(seconds, duration, this.clipsOf(date), {
                position: date === today ? position! : 0,
                length: dayLength,
            })
        },
        /** Время с секундами, если они не нулевые. */
        markerText(seconds: number) {
            const text = clockText(useBroadcast().dayStart + seconds)

            return text.endsWith(':00') ? text.slice(0, -3) : text
        },

        /** Допустимая длина прямого эфира, ближайшая к `wanted`. */
        lengthFor(clip: Clip, wanted: number, day?: string) {
            const date = day ?? this.dateOf(clip.id)

            return liveLength(clip, wanted, this.clipsOf(date), useBroadcast().dayLength)
        },

        /** Ставит ролик на `wanted` в день `day`, а без них — на маркер или на ближайшее свободное место. */
        add(media: ClipSource, wanted?: number, day?: string): Clip | null {
            const { marker } = this
            const date = day ?? this.addDate
            if (!this.checkEdit(undefined, date)) return null
            const start =
                wanted === undefined
                    ? this.addSlot(media.duration)
                    : this.slotFor(wanted, media.duration, undefined, date)

            if (media.duration <= 0) {
                usePultUi().say('Не удалось узнать длину ролика', true)
                return null
            }
            if (start === null) {
                const where = wanted === undefined && marker ? 'После маркера в этом дне' : 'В этом дне'

                usePultUi().say(`${where} нет свободных ${lengthText(media.duration)}`)
                return null
            }
            if (wanted === undefined && marker && start !== marker.seconds)
                usePultUi().say(`${this.whyMoved(media.duration)}, поставлено на ${this.markerText(start)}`)
            const clip = createClip(media, start)
            if (!this.change([...this.clipsOf(date), clip], date)) return null
            this.selectClip(clip.id)
            return clip
        },

        /** Двигает ролик на ближайшее к `wanted` свободное место и возвращает, куда он встал. */
        move(id: string, wanted: number, day?: string): number | null {
            const date = day ?? this.dateOf(id)
            const clip = this.clipsOf(date).find((item) => item.id === id)
            if (!clip || !this.checkEdit(clip, date)) return null
            const start = this.slotFor(wanted, clip.duration, id, date)

            if (start === null || start === clip.start) return start
            return this.patch({ ...clip, start }, date) ? start : null
        },

        /** Меняет длину прямого эфира, до следующего ролика или конца дня. */
        resize(id: string, duration: number, day?: string) {
            const date = day ?? this.dateOf(id)
            const clip = this.clipsOf(date).find((item) => item.id === id)
            if (!clip || clip.kind !== 'live' || !this.checkEdit(clip, date)) return
            const length = this.lengthFor(clip, duration, date)

            if (length !== clip.duration) this.patch(resizeLive(clip, length), date)
        },

        /** Каким станет ролик, если его край поставить на `wanted`. */
        trimmed(clip: Clip, edge: ClipEdge, wanted: number, day?: string) {
            const date = day ?? this.dateOf(clip.id)
            const from = this.earliest(date)
            const { position, plannedPosition, dayLength: length } = useBroadcast()
            const endAfter = this.isOnAir(clip, date) ? Math.max(position!, plannedPosition!) + MIN_CLIP_SECONDS : 0

            return trimClip(clip, edge, wanted, this.clipsOf(date), { from, length, endAfter })
        },
        snappedTrim(clip: Clip, edge: ClipEdge, wanted: number, tolerance: number) {
            return this.trimmed(clip, edge, snapEdge(wanted, this.clipsOf(this.dateOf(clip.id)), tolerance, clip.id))
        },
        /** Обрезает ролик с одного края или возвращает обрезанное. */
        trim(id: string, edge: ClipEdge, wanted: number, day?: string) {
            const date = day ?? this.dateOf(id)
            const clip = this.clipsOf(date).find((item) => item.id === id)
            if (clip?.kind === 'clip' && edge === 'end' && this.isOnAir(clip, date))
                return void this.trimOnAir(id, wanted, date)
            if (!clip || clip.kind !== 'clip' || !this.checkEdit(clip, date)) return
            const next = this.trimmed(clip, edge, wanted, date)

            if (next.in !== clip.in || next.out !== clip.out) this.patch(next, date)
        },

        /** Меняет конец ролика, который идёт в эфире. Если эфир при этом прыгнет на другое место, сперва спрашивает. */
        async trimOnAir(id: string, wanted: number, date: string) {
            const ui = usePultUi()
            const broadcast = useBroadcast()
            const find = () => this.clipsOf(date).find((item) => item.id === id && this.isOnAir(item, date))
            const planned = (clip: Clip) => {
                const place = broadcast.plannedPosition! - clip.start

                return place >= 0 && place < clip.duration ? clip.in + place : null
            }
            let clip = find()
            if (!clip || !this.checkLayers() || !this.checkRemove(clip, date)) return
            if (this.trimmed(clip, 'end', wanted, date).out === clip.out) return

            if (Math.abs(broadcast.shift) > SHIFT_LIMIT) {
                const now = clip
                if (planned(now) === null) return ui.say(SHIFTED)
                const agreed = await ui.ask({
                    title: () => this.seekTitle(this.airPlace(now, now.start), planned(now) ?? now.out),
                    yes: 'Перемотать',
                })
                if (!agreed) return
                clip = find()
                if (!clip) return ui.say(CHANGED)
                if (!this.checkRemove(clip, date)) return
                if (planned(clip) === null) return ui.say(SHIFTED)
            }
            const next = this.trimmed(clip, 'end', wanted, date)

            this.changeAir(
                this.clipsOf(date).map((item) => (item.id === id ? next : item)),
                date,
            )
        },

        seekTitle: (from: number, to: number) => `Перемотать эфир с ${timer(from)} на ${timer(to)}?`,

        /** Какое место файла в эфире, если ролик начинается в `start`. */
        airPlace(clip: Clip, start: number) {
            return Math.min(clip.out, clip.in + (useBroadcast().position ?? 0) - start)
        },
        /** Где может стоять начало ролика, чтобы он шёл сейчас. `null` — в эфир его не поставить. */
        airRange(clip: Clip, date: string): Range | null {
            const { today, plannedPosition, running, current, shift, dayLength: length } = useBroadcast()
            const free = this.isOnAir(clip, date) || current?.kind === 'filler'
            if (clip.kind !== 'clip' || date !== today || !running || !free || this.airHint) return null
            const range = airRange(clip, this.clipsOf(date), { position: plannedPosition!, length })

            return range && { from: range.from + shift, to: range.to + shift }
        },
        /** Куда встанет начало ролика, если тащить его по эфиру. `null` — это обычный сдвиг. */
        snappedAirStart(clip: Clip, wanted: number, tolerance: number, date: string): number | null {
            const range = this.airRange(clip, date)
            const position = useBroadcast().position!

            if (this.isOnAir(clip, date))
                return range ? seekStart(clip, wanted, position, tolerance, range) : clip.start
            return range && startOnAir(clip, wanted, this.clipsOf(date), { position, tolerance, range })
        },

        /** Перематывает ролик в эфире на место `wanted` в файле, после вопроса. */
        async seek(id: string, wanted: () => number, date: string) {
            const find = () => this.clipsOf(date).find((item) => item.id === id && this.isOnAir(item, date))
            const clip = find()
            if (!clip || !this.checkLayers() || !this.checkRemove(clip, date)) return
            const plan = this.airPlan(clip, date, wanted)
            if (!plan()) return this.refuseAir()
            const agreed = await usePultUi().ask({
                title: () => this.seekTitle(this.airPlace(clip, clip.start), plan()?.place ?? wanted()),
                yes: 'Перемотать',
            })

            if (agreed) await this.playNow(clip, date, plan, () => find() === clip)
        },

        /** Пускает будущий ролик вместо заставки, после вопроса. Без `start` — с начала, иначе он как будто уже идёт. */
        async startNow(id: string, start: number | null, date: string) {
            const find = () => this.clipsOf(date).find((item) => item.id === id)
            const clip = find()
            if (!clip || !this.checkEdit(clip, date)) return
            const whole = this.airPlan(clip, date, () => clip.in)
            const partial = this.airPlan(clip, date, () => this.airPlace(clip, start ?? 0))
            const fits = () => (whole()?.place ?? Infinity) <= clip.in + 0.001
            if (start === null ? !fits() : !partial()) return this.refuseAir()
            const beginning = { text: start === null ? 'Начать' : 'С начала', plan: whole }
            const middle = { text: () => `С ${timer(partial()?.place ?? clip.in)}`, plan: partial }
            const choices = start === null ? [beginning] : [middle, ...(fits() ? [beginning] : [])]
            const option = await usePultUi().choose({
                title: 'Начать ролик сейчас?',
                options: choices.map(({ text }) => text),
            })
            if (option === null) return
            const { plan } = choices[option]!

            await this.playNow(clip, date, plan, () => find() === clip && (plan === partial || fits()))
        },

        /** Что получится, если сейчас пустить ролик с места `wanted`. Место и время каждый раз новые. */
        airPlan(clip: Clip, date: string, wanted: () => number) {
            return () => {
                const range = this.airRange(clip, date)
                const { position, shift } = useBroadcast()
                if (!range) return null
                const start = Math.min(range.to, Math.max(range.from, clip.in + position! - wanted()))

                return { place: this.airPlace(clip, start), start: Math.round((start - shift) * 1000) / 1000 }
            }
        },

        /** `same` — ролик всё ещё можно пустить так, как обещали. */
        async playNow(clip: Clip, date: string, plan: () => { start: number } | null, same: () => boolean) {
            if (!(await this.readyToSwitch(date))) return
            const next = plan()

            // Пока спрашивали, эфир ушёл дальше, а расписание могло измениться.
            if (!this.checkEdit(undefined, date)) return
            if (!same() || !next) return this.refuseAir()
            const clips = placeOnAir(this.clipsOf(date), clip, next.start)
            const air = { action: 'play' as const, ids: changedIds(this.clipsOf(date), clips) }

            await this.switchAir({ date, clips, air }, this.followed([{ date, clips }], { played: clip.id }))
        },

        refuseAir() {
            const shifted = Math.abs(useBroadcast().shift) > SHIFT_LIMIT

            usePultUi().say(this.airHint ?? (shifted ? SHIFTED : CHANGED))
        },

        /** Обрезает ролик в эфире: сервер берёт правку сразу, с перерывом в доли секунды. */
        changeAir(clips: Clip[], date: string) {
            const air = { action: 'trim' as const, ids: changedIds(this.clipsOf(date), clips) }
            const next = [{ date, clips, air }]

            if (this.changeDays(next, this.followed(next))) void this.followSchedule(date)
        },

        /** Прежние правки дня записаны, и под LIVE можно ставить ролик. Не записались — сообщает. */
        async readyToSwitch(date: string): Promise<boolean> {
            const day = this.days[date]
            if (this.jumping || !day) return false
            if ((!day.dirty && !day.saving) || (await this.save(date))) return true

            usePultUi().say(`${NOT_SWITCHED}: прежние правки расписания не сохранены`, true)
            return false
        },
        /**
         * Ставит ролик под LIVE. Пока сервер не ответил, день и элементы больше не меняются, а если он не записал день,
         * возвращаются целиком. `false` — не переключилось, причину уже показали.
         */
        async switchAir(next: DayChange, layers: Layer[] | null): Promise<boolean> {
            if (!this.fits(layers)) return false
            const own = session
            const day = this.days[next.date]!

            const { clips, fillers, saved } = day

            useLayers().keepDropped(layers)
            day.trial = { clips, fillers, saved, history: useHistory().mark() }
            if (!this.changeDays([next], layers)) {
                day.trial = null
                return false
            }
            this.jumping = true
            try {
                return await this.followSchedule(next.date)
            } finally {
                if (own === session) this.jumping = false
            }
        },
        /** Сервер не подтвердил ролик под LIVE. Узнаёт, записан ли день; нет — возвращает всё, как было. */
        async settleTrial(day: ScheduleDay, error: unknown): Promise<boolean> {
            const { date } = day
            const channel = this.channel!
            const own = session
            const { saved } = day.trial!
            // Сервер отказал сам — он закончил. Ответ потерялся — может ещё дописывать.
            let quiet = api.isUnreachable(error) ? QUIET_READS : 1

            // Без `sent` серверу ничего не отправляли, и спрашивать не о чем. `saved` меняется, если выбрали «Мою».
            while (day.sent !== null || day.saved !== saved) {
                try {
                    const current = await api.getPlaylist(channel, date)
                    if (own !== session) return false
                    if (fingerprint(current.program) === day.sent) {
                        day.saved = snapshot(current)
                        day.sent = null
                        return true
                    }
                    if (snapshot(current) !== saved) {
                        this.replaceDay(current)
                        usePultUi().fail(NOT_SWITCHED, error)
                        return false
                    }
                    day.problem = ''
                    if (--quiet <= 0) break
                } catch {
                    if (own !== session) return false
                    day.problem = 'link'
                    quiet = QUIET_READS
                }
                await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
                if (own !== session) return false
            }
            this.cancelTrial(day)
            usePultUi().fail(NOT_SWITCHED, error)
            return false
        },
        /**
         * Канал, на котором надо остаться, пока эфир переключается, `null` — переходить можно. Сервер не отвечает —
         * спрашивает: ждать его можно долго. `visible` — пульт на экране.
         */
        async keepChannel(next: number | undefined, visible: boolean): Promise<number | null> {
            const { channel } = this
            if (!this.jumping || channel === null || next === undefined || next === channel) return null
            const ui = usePultUi()
            const lost = Object.values(this.days).some(({ trial, problem }) => trial && problem === 'link')

            if (!visible || !lost) {
                ui.say(TEXTS.switching)
                return channel
            }
            const leave = await ui.ask({
                title: 'Уйти без сохранения?',
                text: 'Расписание и элементы не сохранены.',
                yes: 'Уйти',
                danger: true,
            })

            return leave ? null : channel
        },
        /** Возвращает день, элементы и отмену к тому, что было до ролика под LIVE. */
        cancelTrial(day: ScheduleDay) {
            const { clips, fillers, history } = day.trial!

            Object.assign(day, { clips, fillers, sent: null, dirty: false, aged: false, touchesAir: false })
            day.problem = ''
            day.trial = null
            this.giveBack(day.follows)
            useHistory().restore(history)
        },

        // «Следующий» и «Предыдущий»

        /** Какой ролик кнопка поставит под LIVE. `null` — такого нет. */
        jumpClip(way: 'next' | 'back'): { clip: Clip; date: string } | null {
            const { today, plannedPosition, dayLength } = useBroadcast()
            if (!today || plannedPosition === null) return null
            const clips = this.clipsOf(today)
            const clip = way === 'next' ? nextClip(clips, plannedPosition) : previousClip(clips, plannedPosition)
            if (clip) return { clip, date: today }
            if (way === 'next') return null
            // Сразу после полуночи прошлый ролик лежит во вчерашнем дне.
            const yesterday = shiftDay(today, -1)
            const last = previousClip(this.clipsOf(yesterday), dayLength)

            return last && { clip: last, date: yesterday }
        },
        /** Почему кнопка не поставит ролик, хотя он есть. `undefined` — причины нет. */
        jumpHint(way: 'next' | 'back'): string | undefined {
            const { loadHint } = useLayers()
            if (loadHint) return loadHint
            // Бронь эфира держит своё время: ведущий выйдет к нему.
            return way === 'next' && this.jumpClip(way)?.clip.kind === 'live' ? TEXTS.nextIsLive : undefined
        },
        canJump(way: 'next' | 'back'): boolean {
            const { today, running } = useBroadcast()
            const allowed = running === true && !this.airHint && this.canWrite && !!this.days[today!]

            return allowed && !!this.jumpClip(way) && !this.jumpHint(way)
        },

        /** Каким ролик был, пока его не оборвали кнопкой. Браузер не помнит — таким, какой он сейчас. */
        wholeOf(clip: Clip, date: string): Whole {
            const known = cuts.find(this.channel!, date, clip)
            if (known) return known
            const { layers } = useLayers()
            const start = layerTime({ date, seconds: clip.start })

            return {
                in: clip.in,
                out: clip.out,
                layers: layersOver(layers, slotsOf(this.days, useBroadcast().dayLength), clip.id).map((layer) => ({
                    ...layer,
                    start: layer.start - start,
                })),
            }
        },

        /**
         * Ставит ролик под LIVE: следующий сдвигает, прошлый повторяет копией. То, что шло, обрывается, остальные
         * ролики на месте.
         */
        async jump(way: 'next' | 'back') {
            const ui = usePultUi()
            const above = useLayers()
            const date = useBroadcast().today
            if (!date || !this.canJump(way) || !(await this.readyToSwitch(date))) return
            const { today, plannedPosition, dayLength } = useBroadcast()
            const found = this.jumpClip(way)
            // Пока записывались прежние правки, эфир ушёл дальше.
            if (this.jumping || today !== date || !found || !this.canJump(way)) return
            const clips = this.clipsOf(date)
            const start = jumpStart(plannedPosition!)
            const whole = way === 'back' ? this.wholeOf(found.clip, found.date) : null
            const placed = whole
                ? replayOf(
                      { ...found.clip, in: whole.in, out: whole.out, duration: whole.out - whole.in },
                      start,
                      clips,
                      dayLength,
                  )
                : { ...found.clip, start }
            if (!placed) return ui.say('До следующего ролика слишком мало времени')

            const next = placeOnAir(clips, placed, start)
            const followed = this.followed([{ date, clips: next }], { played: placed.id })
            const slot = this.slotsAfter([{ date, clips: next }]).find(({ id }) => id === placed.id)!
            const names = new Map(above.tracks.map(({ id, name }) => [id, name]))
            const copies = above.blockHint
                ? []
                : copiesOver(whole?.layers ?? [], slot, newLayerIds()).map((layer) => ({
                      ...layer,
                      // Слой с тех пор могли удалить: с копией он появится снова.
                      name: names.get(layer.track) ?? layer.name,
                  }))
            const broken = clips.find((clip) => clip.start < start && clip.start + clip.duration > start)
            const rest = broken && next.find(({ id }) => id === broken.id)
            const brokenWhole = broken && this.wholeOf(broken, date)
            const air = { action: 'jump' as const, ids: changedIds(clips, next) }

            const own = session
            const switched = await this.switchAir({ date, clips: next, air }, followed && [...followed, ...copies])
            if (!switched || own !== session) return
            if (rest && brokenWhole) cuts.remember(this.channel!, date, rest, brokenWhole)
            if (whole && placed.out < whole.out) cuts.remember(this.channel!, date, placed, whole)
        },

        /** Удаляет ролики после вопроса. `false` — не удалены, причину уже показали. */
        async remove(...ids: string[]): Promise<boolean> {
            const ui = usePultUi()
            const find = () =>
                ids.flatMap((id) => {
                    const date = this.dateOf(id)

                    return this.clipsOf(date).flatMap((clip) => (clip.id === id ? [{ clip, date }] : []))
                })
            const canRemove = (list: ReturnType<typeof find>) =>
                list.every(({ clip, date }) => this.checkRemove(clip, date))
            const airedOf = (list: ReturnType<typeof find>) =>
                list.find(({ clip, date }) => this.lockReason(clip, date) === TEXTS.onAir)
            const targets = find()
            const [first] = targets
            if (!first || !canRemove(targets)) return false
            const aired = airedOf(targets)
            const many = targets.length > 1
            const title = many ? `Удалить ${clipCount(targets.length)}?` : `Удалить «${first.clip.name}»?`
            const subject = many ? `«${aired?.clip.name}» сейчас в эфире.` : 'Сейчас в эфире.'
            const text = aired ? `${subject} ${this.afterRemoval(aired.clip, aired.date, ids)}` : undefined

            if (!(await ui.ask({ title, text, yes: TEXTS.remove, danger: true }))) return false
            // Пока спрашивали, ролик мог начаться или кончиться, а расписание — измениться.
            const left = find()
            const same = left.length === targets.length
            if (!same) ui.say(CHANGED)
            if (!same || !canRemove(left)) return false
            if (airedOf(left)?.clip.id !== aired?.clip.id) {
                ui.say(CHANGED)
                return false
            }
            const dates = [...new Set(left.map(({ date }) => date))]

            const next = dates.map((date): DayChange => {
                const clips = this.clipsOf(date).filter(({ id }) => !ids.includes(id))
                const air = { action: 'remove' as const, ids: changedIds(this.clipsOf(date), clips) }

                return { date, clips, ...(aired?.date === date && { air }) }
            })
            const { loadHint, shown } = useLayers()
            if (!this.changeDays(next, loadHint ? [...shown] : this.followed(next))) return false
            if (aired) void this.followSchedule(aired.date)
            this.selectClip(null)
            useHistory().offer(many ? `Удалено: ${clipCount(targets.length)}` : 'Ролик удалён')
            return true
        },
        /** Что пойдёт в эфир, если убрать из него ролик, а с ним и остальные `ids`. */
        afterRemoval(clip: Clip, date: string, ids: string[] = []) {
            const { plannedPosition, dayLength, airDays } = useBroadcast()
            const clips = this.clipsOf(date).filter(({ id }) => id === clip.id || !ids.includes(id))
            // Чтобы сервер бросил ролик, эфир возвращают к расписанию, и сдвиг пропадает.
            const { segment, end } = afterRemoval({ clips, fillers: this.fillersOf(date) }, clip.id, {
                position: plannedPosition ?? 0,
                days: airDays,
                length: dayLength,
            })

            if (segment && segment.kind !== 'filler' && !isReservation(segment)) return `Пойдёт «${segment.name}».`
            if (end === null) return 'Пойдёт заставка.'
            return `До ${this.timeText(end)}${end >= dayLength ? ' завтра' : ''} пойдёт заставка.`
        },
        /**
         * Сервер доигрывает то, что начал. Возврат к расписанию заставляет его взять новый список сразу. `false` — день
         * не записан.
         */
        async followSchedule(date: string): Promise<boolean> {
            const broadcast = useBroadcast()

            if (!(await this.save(date))) return false
            if (broadcast.running && !(await broadcast.reset()))
                usePultUi().say('Расписание изменено, но эфир доиграет начатое', true)
            return true
        },

        /** Место в дне, до которого всё уже вышло по часам. */
        clockIn(date: string) {
            const { today, plannedPosition, dayLength } = useBroadcast()

            return date === today ? plannedPosition! : date < today! ? dayLength : 0
        },
        /**
         * Отмена «Следующий» и «Предыдущий» делит ролики в эфире на куски. Запоминает, какими они были целиком. Звать,
         * пока элементы ещё на местах.
         */
        rememberSplit({ date, clips: target }: HistoryStep) {
            const now = this.clipsOf(date)
            const known = (clip: Clip) => cuts.find(this.channel!, date, clip)

            for (const { piece, origin, past } of splitBySwitch(now, target, this.clockIn(date))) {
                // Начало этого ролика уже вышло и стоит в дне куском, который оборвала кнопка.
                const begun = now.find(({ source, start }) => source === origin.source && start === origin.start)
                const whole = past
                    ? this.wholeOf(origin, date)
                    : (known(origin) ?? (begun && known(begun)) ?? { in: origin.in, out: origin.out, layers: [] })

                cuts.remember(this.channel!, date, piece, whole)
            }
        },
        /** Возвращает будущее, каким оно было до «Следующий» или «Предыдущий». Показанное не меняется. */
        revertJump(step: HistoryStep, onAir: string[]) {
            const day = this.days[step.date]!
            const at = this.clockIn(step.date)
            const clips = switchFuture(day.clips, step.clips, at)
            const covers = ({ start, end }: { start: number; end: number }) => start < at && end > at
            const gap = gapsOf(clips, useBroadcast().dayLength).find(covers)
            const running = gap && step.fillers.find(covers)
            const past = day.fillers.filter(({ start }) => start < at && !(running && start === gap.start))
            const future = step.fillers.filter(({ start }) => start >= at)

            this.store(
                day,
                clips,
                [...past, ...(running ? [{ ...running, start: gap.start, end: gap.end }] : []), ...future],
                onAir.length > 0,
            )
            if (onAir.length) void this.followSchedule(step.date)
        },
        /** Возвращает день к списку из шага истории. `onAir` — ролики, которые при этом меняются в эфире. */
        revert(step: HistoryStep, onAir: string[]) {
            if (step.air?.action === 'jump') return this.revertJump(step, onAir)
            const day = this.days[step.date]!
            const reached = this.reached(step.date)
            // Идущую заставку отмена не меняет: для неё есть отдельная кнопка.
            const started = (filler: GapFiller) => filler.start < reached
            const fillers = [...day.fillers.filter(started), ...step.fillers.filter((filler) => !started(filler))]

            this.revealed = { date: step.date, start: firstChange(day, step) }
            this.store(day, step.clips, fillers, onAir.length > 0)
            if (onAir.length) void this.followSchedule(step.date)
        },
        /** До какого места день уже вышел в эфир. */
        reached(date: string) {
            const { today, position, dayLength } = useBroadcast()

            return date === today ? position! : date < today! ? dayLength : 0
        },
        /** Ролики, которые шаг менял в эфире, если это до сих пор в эфире. */
        changedOnAir(step: HistoryStep): string[] {
            const { today, position } = useBroadcast()

            if (step.air?.action === 'jump' && step.date === today) {
                const now = this.clipsOf(step.date)
                const at = this.clockIn(step.date)

                return airAt(now, at) === airAt(switchFuture(now, step.clips, at), at) ? [] : step.air.ids
            }
            return step.date === today ? airOfStep(step, this.clipsOf(step.date), position!) : []
        },
        /** Надо ли спросить перед отменой, которая меняет эфир. */
        asksBeforeRevert: (step: HistoryStep) => asksOnAir(step, Math.abs(useBroadcast().shift) > SHIFT_LIMIT),
        canRevert({ date, clips, air }: HistoryStep, onAir: string[]) {
            if (air?.action === 'jump') return date === useBroadcast().today
            const options = { position: this.reached(date), from: this.earliest(date), onAir }

            return canRevert(this.clipsOf(date), clips, options)
        },
        /** Что пойдёт в эфир после отмены. */
        airAfterUndo({ clips }: HistoryStep) {
            const position = useBroadcast().plannedPosition!
            const clip = clips.find((item) => item.start <= position && item.start + item.duration > position)

            return clip?.kind === 'clip' ? `Эфир с ${timer(clip.in + position - clip.start)}.` : 'Пойдёт заставка.'
        },

        /** Ролик сразу после промежутка, который начинается в `start`. */
        clipAfter(start: number, day?: string): Clip | null {
            const date = day ?? this.date
            const gap = gapsOf(this.clipsOf(date), useBroadcast().dayLength).find((item) => item.start === start)

            return this.clipsOf(date).find((clip) => clip.start === gap?.end) ?? null
        },

        /**
         * Ставит в промежуток свою заставку, `null` возвращает общую. Идущую меняет только с `now`: такая правка сразу
         * видна зрителям, и отмена её не касается.
         */
        setFiller(start: number, media: ClipSource | null, { date = '', now = false } = {}): boolean {
            const day = this.days[date || this.date]
            if (!this.checkEdit(undefined, day?.date) || !day) return false
            const gap = gapsOf(day.clips, useBroadcast().dayLength).find((item) => item.start === start)
            const segment = this.segmentsOf(day.date).find((item) => item.kind === 'filler' && item.start === start)
            const refuse = (reason: string) => {
                usePultUi().say(reason, true)
                return false
            }

            if (now && !useBroadcast().online) return refuse(TEXTS.disconnected)
            if (!gap || !segment) return refuse('Этого промежутка больше нет')
            if (this.isLocked(segment, day.date) && !(now && this.isOnAir(segment, day.date))) {
                return refuse('Эта заставка уже идёт или прошла')
            }
            const others = day.fillers.filter((filler) => filler.start !== start)
            const shortest = shortestLoop(gap, others)

            if (media && createFiller(media, gap).loop < shortest) {
                const length = lengthText(gap.end - gap.start)

                return refuse(
                    Number.isFinite(shortest)
                        ? `«${media.name}» слишком короткий: на ${length} нужен ролик от ${shortest} с`
                        : 'В этом дне слишком много коротких заставок. Замените одну из них роликом длиннее.',
                )
            }
            const fillers = media ? [...others, createFiller(media, gap)] : others

            if (now) this.store(day, day.clips, fillers, true)
            else this.change(day.clips, day.date, { fillers })
            return true
        },

        /** Меняет картинку «Начало в…» на новую для того же места. В отмену не попадает: её вызвал сдвиг ролика. */
        replaceCard(date: string, old: GapFiller, media: ClipSource) {
            const day = this.days[date]
            const filler = day?.fillers.find((item) => item.start === old.start && item.source === old.source)

            if (!day || !filler || !this.canWrite) return
            const others = day.fillers.filter((item) => item !== filler)

            this.store(day, day.clips, [...others, createFiller(media, filler)])
        },

        /** Эфир сейчас внутри этого отрезка. */
        isOnAir({ start, duration }: Segment, day?: string) {
            const { today, position, running } = useBroadcast()

            if (!running || position === null || (day ?? this.date) !== today) return false
            return position >= start && position < start + duration
        },

        /** Время суток для секунд от начала эфирного дня. */
        timeText(position: number) {
            return hoursMinutes(useBroadcast().dayStart + position)
        },

        /** Можно ли править день или ролик. Если нет, сообщает почему. */
        /** Почему ролик уже не поменять. Пусто — поменять можно. */
        lockReason(clip: Clip, date: string) {
            const { today, position } = useBroadcast()

            if (position === null || !this.isLocked(clip, date)) return ''
            return date === today && clip.start + clip.duration > position ? TEXTS.onAir : TEXTS.past
        },
        /** Почему ролик не убрать. `undefined` — можно, в том числе из эфира. */
        removeHint(clip: Clip, date: string): string | undefined {
            const { position } = useBroadcast()
            const reason = this.lockReason(clip, date)

            if (this.lockHint || position === null) return this.lockHint ?? TEXTS.disconnected
            if (reason !== TEXTS.onAir) return reason || undefined
            return this.airHint
        },
        checkRemove(clip: Clip, date: string) {
            const onAir = this.lockReason(clip, date) === TEXTS.onAir
            if (!this.checkEdit(onAir ? undefined : clip, date, { removing: true })) return false
            const hint = this.removeHint(clip, date)

            if (hint) usePultUi().say(hint)
            return !hint
        },
        checkEdit(clip?: Clip, day?: string, { removing = false } = {}) {
            const date = day ?? this.date
            const ui = usePultUi()

            if (!this.canWrite) {
                ui.say(this.editHint!, true)
                return false
            }
            if (ui.timelineLocked) {
                this.lockedAttempts++
                return false
            }
            if (!this.days[date]) {
                ui.say('Расписание не загружено', true)
                return false
            }
            if (!removing && !this.checkLayers()) return false
            if (this.jumping) {
                ui.say(TEXTS.switching)
                return false
            }
            if (clip && this.isLocked(clip, date)) {
                const onAir = this.lockReason(clip, date) === TEXTS.onAir

                ui.say(!onAir ? TEXTS.past : clip.kind === 'live' ? 'Это время уже идёт' : 'Эта запись в эфире')
                return false
            }
            return true
        },

        /** Известны ли элементы, которые поедут за роликами. Нет — сообщает. */
        checkLayers(): boolean {
            const { loadHint } = useLayers()

            if (loadHint) usePultUi().say(loadHint, true)
            return !loadHint
        },

        patch(clip: Clip, date: string) {
            const clips = this.clipsOf(date).map((item) => (item.id === clip.id ? clip : item))

            return this.change(clips, date)
        },

        /** Ролики и заставки, если дни станут такими. */
        slotsAfter(next: readonly DayChange[]) {
            const days = { ...this.days, ...Object.fromEntries(next.map((day) => [day.date, day])) }

            return slotsOf(days, useBroadcast().dayLength)
        },
        /**
         * Элементы на новых местах, если дни станут такими: они едут за своими роликами. `null` — два элемента съехались
         * на одном слое. `played` — ролик, который ставят под LIVE.
         */
        followed(
            next: readonly DayChange[],
            { played, layers }: { played?: string; layers?: readonly Layer[] } = {},
        ): Layer[] | null {
            const above = useLayers()
            const list = layers ?? above.shown
            if (above.blockHint || !list.length) return [...list]

            return followClips(list, slotsOf(this.days, useBroadcast().dayLength), this.slotsAfter(next), {
                played,
                now: above.now ?? undefined,
            })
        },

        /** Любая правка дня: запоминает шаг для отмены и сразу сохраняет. `false` — элементам нет места. */
        change(
            clips: Clip[],
            date: string,
            { fillers, air }: { fillers?: GapFiller[]; air?: HistoryStep['air'] } = {},
        ): boolean {
            const next = [{ date, clips, fillers, air }]

            return this.days[date] !== undefined && this.changeDays(next, this.followed(next))
        },
        /** Помещаются ли элементы на новых местах. Нет — сообщает. */
        fits(layers: Layer[] | null): layers is Layer[] {
            const above = useLayers()
            if (layers) return above.hasRoom(layers.filter((layer) => !above.shown.includes(layer)))

            usePultUi().say(TEXTS.layersMeet)
            return false
        },
        /** Правит дни и элементы над ними одним шагом отмены. `layers` — все элементы на новых местах. */
        changeDays(next: readonly DayChange[], layers: Layer[] | null): boolean {
            const above = useLayers()

            if (!this.fits(layers)) return false
            const moved = next.flatMap(({ date, clips }) => this.movedTimes(date, clips))

            above.keepDropped(layers)
            useHistory().group(() => {
                for (const { date, air } of next) {
                    const { clips, fillers } = this.days[date]!

                    useHistory().push({ day: { date, clips, fillers, ...(air && { air }) } })
                }
                above.follow(
                    layers,
                    next.map(({ date }) => date),
                )
            })
            for (const { date, clips, fillers, air } of next) {
                const day = this.days[date]!

                this.store(day, clips, fillers ?? day.fillers, air !== undefined)
            }
            this.remindTime(moved)
            return true
        },

        /** Прежнее время роликов, которые теперь начнутся в другую минуту. */
        movedTimes(date: string, clips: readonly Clip[]) {
            const now = new Map(clips.map(({ id, start }) => [id, this.timeText(start)]))

            return this.clipsOf(date).flatMap(({ id, start }) => {
                const time = this.timeText(start)

                return now.has(id) && now.get(id) !== time ? [{ date, time }] : []
            })
        },
        /** Напоминает о надписи, в которой осталось прежнее время ролика. */
        remindTime(moved: readonly { date: string; time: string }[]) {
            const above = useLayers()
            if (above.now === null || above.blockHint) return

            for (const { date, time } of moved) {
                const own = above.shown.filter(({ start }) => layerPoint(start).date === date)
                const layer = withTime(own, time, above.now)
                if (!layer) continue
                const { id, look } = layer

                usePultUi().offer(`В надписи «${layerTitle(look)}» старое время ролика`, {
                    label: 'Изменить надпись',
                    run: () => {
                        above.revealed = { id }
                        above.openCard(id)
                    },
                })
                return
            }
        },

        /** `touchesAir` — правка меняет то, что сейчас в эфире. */
        store(day: ScheduleDay, clips: Clip[], fillers: GapFiller[], touchesAir = false) {
            const { online } = useBroadcast()
            const gaps = gapsOf(clips, useBroadcast().dayLength)

            day.clips = clips
            // «Начало в…» без ролика впереди ничего не значит.
            const { kept, extra } = splitByRepeats(
                followGaps(fillers, gaps).filter(
                    ({ source, end }) => !cardTime(source) || clips.some((clip) => clip.start === end),
                ),
            )

            day.fillers = kept
            for (const { name, start } of extra) {
                usePultUi().say(
                    `«${name}» слишком короткий для такого промежутка. С ${this.timeText(start)} снова общая заставка.`,
                    true,
                )
            }
            day.dirty = true
            day.touchesAir ||= touchesAir
            day.aged ||= !online
            this.keepDraft(day)
            if (online) void this.save(day.date)
        },

        /**
         * Сохраняет правки дня. Правки, сделанные во время сохранения, уходят следующим кругом. `false` — на сервере не
         * наша версия.
         */
        save(date: string): Promise<boolean> {
            const day = this.days[date]
            if (!day) return Promise.resolve(false)
            const running = saves.get(date)
            if (day.saving && running) return running
            const saving = this.write(day)

            saves.set(date, saving)
            return saving
        },

        async write(day: ScheduleDay): Promise<boolean> {
            const { date } = day
            const channel = this.channel!
            const own = session
            const broadcast = useBroadcast()
            const wasDirty = day.dirty
            /** Человек выбрал свою версию: она важнее того, что идёт. */
            let force = false
            /** У ролика в эфире другой конец: сервер узнает о нём только по команде. */
            let follow = false
            const build = (current: DayPlaylist) => {
                if (day.aged && date === broadcast.today) {
                    const merged = this.mergeWith(current, day, force)
                    if (!merged) return null

                    follow ||= merged.cut
                    day.clips = merged.clips
                    day.fillers = merged.fillers
                    this.giveBack(merged.stayed)
                }
                day.dirty = false
                return clipsToProgram(day.clips, day.fillers)
            }

            day.saving = true
            day.problem = ''
            try {
                while (day.dirty) {
                    if (day.aged && broadcast.today === null) throw new TypeError('время сервера неизвестно')
                    if (day.aged && date < broadcast.today!) {
                        const playlist = await api.getPlaylist(channel, date)
                        if (own !== session) return false
                        drafts.remove(channel, date)
                        this.replaceDay(playlist)
                        return false
                    }
                    const theirs = await syncProgram(build, day, {
                        read: () => api.getPlaylist(channel, date),
                        write: (program) => {
                            // Сюда уже записано, что отправляем: после сбоя свою версию надо узнать.
                            if (own === session) this.keepDraft(day)
                            return api.savePlaylist(channel, date, day.channelName, program).catch((error) => {
                                // 409 — на сервере уже ровно такой список.
                                if (!api.isStatus(error, 409)) throw error
                            })
                        },
                    })
                    if (own !== session) return false
                    if (!theirs) continue

                    day.dirty = true
                    const choice = await this.askVersion(day, theirs)
                    if (own !== session) return false
                    if (choice === null && !day.trial) {
                        day.problem = 'refused'
                        day.aged = true
                        return false
                    }
                    if (choice !== 'mine') {
                        if (day.trial) usePultUi().say(NOT_SWITCHED)
                        drafts.remove(channel, date)
                        this.replaceDay(theirs)
                        return false
                    }
                    day.saved = snapshot(theirs)
                    day.sent = null
                    day.aged ||= !day.touchesAir
                    force = true
                }
                this.written(day)
                if (wasDirty) this.savedAt = Date.now()
                if (follow && broadcast.running) void broadcast.reset()
                return true
            } catch (error) {
                if (own !== session) return false
                if (day.trial) {
                    if (!(await this.settleTrial(day, error))) return false
                    this.written(day)
                    this.savedAt = Date.now()
                    return true
                }
                day.dirty = true
                day.aged = true
                day.touchesAir = false
                if (broadcast.online && !api.isUnreachable(error)) {
                    day.problem = 'refused'
                    usePultUi().fail('Расписание не сохранено', error)
                    return false
                }
                day.problem = 'link'
                // Без потока состояния сохранение повторит V2View, когда связь вернётся.
                setTimeout(() => {
                    if (own === session && broadcast.online && day.problem === 'link') void this.save(date)
                }, RETRY_MS)
                return false
            } finally {
                day.saving = false
            }
        },

        /** День записан: черновик больше не нужен, а элементы, которые его ждали, можно отправлять. */
        written(day: ScheduleDay) {
            day.aged = day.touchesAir = false
            day.problem = ''
            day.trial = null
            drafts.remove(this.channel!, day.date)
            if (!day.follows.length) return
            day.follows = []
            useLayers().release()
        },

        /** Правки поверх того, что по версии сервера уже вышло или идёт. `null` — вместе не помещаются. */
        mergeWith(current: DayPlaylist, day: ScheduleDay, force: boolean) {
            const { position, running, dayLength: length } = useBroadcast()
            const server = this.parse(current)
            const place = position ?? 0
            const merged = mergeDraft(server, day, { position: place, running: running === true, length, force })
            const onAir = server.clips.find(
                (clip) => running && isLocked(clip, place, true) && !isLocked(clip, place, false),
            )

            const missed = merged ? missedClips(server, day, { position: place, running: running === true }) : []
            const ids = new Set(missed.map(({ id }) => id))
            if (missed.length) {
                const names = missed.map(({ name }) => `«${name}»`).join(', ')

                usePultUi().say(`Не поставлено: ${names}. Это время уже прошло`, true)
            }
            return (
                merged && {
                    ...merged,
                    /** Элементы роликов, которые не поставлены. */
                    stayed: changesOver(day.follows, slotsOf(this.days, length), ids),
                    cut: !!onAir && !merged.clips.some((clip) => clipKey(clip) === clipKey(onAir)),
                }
            )
        },

        /** Какую версию дня оставить. `null` — закрыли без выбора. */
        askVersion(day: ScheduleDay, theirs: DayPlaylist) {
            return this.askWhich('Расписание изменилось на сервере', () => {
                this.revealed = { date: day.date, start: firstChange(day, this.parse(theirs)) }
            })
        },
        /** Спрашивает, чью версию оставить. `show` показывает на таймлайне, о чём вопрос. */
        askWhich(title: string, show: () => void): Promise<'mine' | 'theirs' | null> {
            const ask = async () => {
                // Пульт закрыли, показать вопрос негде.
                if (!useBroadcast().online) return null
                show()
                const option = await usePultUi().choose({
                    title,
                    text: 'Какую версию оставить?',
                    options: ['Мою', 'С сервера'],
                    noCancel: true,
                })

                return option === null ? null : option === 0 ? 'mine' : 'theirs'
            }
            const answer = versionAsked.then(ask)

            versionAsked = answer
            return answer
        },

        /** Повторяет сохранение дней, которые не удалось записать. */
        retrySave() {
            for (const day of Object.values(this.days)) if (day.dirty) void this.save(day.date)
        },

        /** Дожидается записи всех правок. `false` — что-то записать не вышло. */
        async flush() {
            const unsaved = Object.values(this.days).filter((day) => day.dirty || day.saving)

            await Promise.all(unsaved.map((day) => this.save(day.date)))
            return !this.unsaved
        },

        /** Дни, на которые можно планировать. */
        horizon(): string[] {
            const { today } = useBroadcast()
            if (!today) throw new Error('время сервера неизвестно')

            return Array.from({ length: HORIZON_DAYS }, (_, offset) => shiftDay(today, offset))
        },

        /** Где стоит ещё не вышедший файл или папка, по свежему расписанию с сервера. */
        async usesOf(path: string): Promise<ScheduleUse[]> {
            const dates = this.horizon()
            const uses: ScheduleUse[] = []
            // Пока правка не записана, сервер играет прежний список, и ответ был бы неверным.
            if (!(await this.flush())) throw new Error('правки расписания ещё не сохранены')

            for (const date of dates) {
                await this.reread(date)
                const { today, position } = useBroadcast()

                for (const item of this.segmentsOf(date)) {
                    const over = date === today && item.start + item.duration <= (position ?? 0)
                    const name = item.kind === 'filler' ? fillerTitle(item) : item.name

                    if (!over && isInside(item.source, path)) uses.push({ date, clip: { name, start: item.start } })
                }
                await pause()
            }
            return uses
        },

        /** Стоит ли файл заставкой в загруженных днях или в отмене. */
        usesNow(source: string) {
            const lists = [...Object.values(this.days), ...useHistory().days]

            return lists.some(({ fillers }) => fillers.some((filler) => filler.source === source))
        },

        /** Все файлы, которые ещё могут понадобиться эфиру или отмене, по свежему расписанию с сервера. */
        async sourcesInUse(): Promise<Set<string>> {
            if (!(await this.flush())) throw new Error('правки расписания ещё не сохранены')
            for (const date of this.horizon()) {
                await this.reread(date)
                await pause()
            }
            const lists = [...Object.values(this.days), ...useHistory().days]

            const sources = lists.flatMap(({ clips, fillers }) => [...clips, ...fillers].map(({ source }) => source))

            return new Set([...sources, ...useLayers().sources()])
        },

        /** Меняет путь во всех днях, где он стоит, и в отмене. Звать после переименования на сервере. */
        async renameSource(from: string, to: string) {
            const { today } = useBroadcast()

            try {
                for (const date of this.horizon()) {
                    if (this.days[date]) continue
                    if (!(await this.load(date))) throw new Error(this.loadErrors[date] || 'расписание не загружено')
                    await pause()
                }
            } finally {
                // Не переключится — день вернётся к прежнему списку, и путь надо менять уже в нём.
                await Promise.all(Object.values(this.days).map((day) => day.trial && this.save(day.date)))
                useHistory().renameSource(from, to)
                cuts.rename(this.channel!, from, to)
                for (const day of Object.values(this.days)) {
                    day.follows = day.follows.map(({ id, before, after }) => ({
                        id,
                        before: renamePicture(before, from, to),
                        after: renamePicture(after, from, to),
                    }))
                    if (![...day.clips, ...day.fillers].some((item) => isInside(item.source, from))) continue
                    day.clips = renameSources(day.clips, from, to)
                    day.fillers = renameFillers(day.fillers, from, to)
                    if (today && day.date < today) continue
                    day.dirty = true
                    this.keepDraft(day)
                    await this.save(day.date)
                }
            }
        },

        /** Убирает удалённый файл или папку из отмены. Звать после удаления на сервере. */
        forgetSource(path: string) {
            useHistory().forgetSource(path, (date) => ({
                clips: this.clipsOf(date),
                fillers: this.fillersOf(date),
            }))
        },
    },
})
