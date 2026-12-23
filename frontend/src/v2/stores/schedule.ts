import { defineStore } from 'pinia'

import { useConfig } from '@/stores/config'
import * as api from '../api'
import { clipCount, clockText, dayName, daysBetween, hoursMinutes, lengthText, shiftDay, timer } from '../format'
import { type DayLink, editOf, joinEdits, keptClips, NO_EDIT, undoLinked, waitsFor } from '../dayLink'
import {
    createDrafts,
    type Draft,
    mergeDraft,
    lateClips,
    missedClips,
    reviveDraft,
    type SaveProblem,
    type StoredDraft,
} from '../drafts'
import { cardTime, createFiller, followGaps, shortestLoop, splitByRepeats } from '../gapFiller'
import {
    changesOver,
    collides,
    copiesOver,
    followClips,
    type Replaced,
    layersOver,
    slotsOf,
    spansOf,
    withTime,
} from '../follow'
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
import { diffLayers, joinChanges, type LayersStep, newLayerIds, renamePicture } from '../layerSync'
import { clipFrom, clipsOn, cutDays, homeOf, joinDays, type Joined, missingDay, startDay } from '../midnight'
import { airRange, changedIds, placeOnAir, type Range, replaceOnAir, seekStart, startOnAir } from '../onAir'
import {
    afterRemoval,
    airOfStep,
    asksOnAir,
    canRevert,
    type ClipEdge,
    clipKey,
    clipsToProgram,
    createClip,
    cutByNext,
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
    nextId,
    placeOver,
    programToClips,
    programToFillers,
    renameFillers,
    renameSources,
    resizeLive,
    segments,
    slotAfter,
    TOO_SOON,
    whyMoved,
    snapEdge,
    snapStart,
    trimClip,
} from '../schedule'
import { fingerprint, readUnchanged, snapshot, syncProgram, type SyncState } from '../playlistSync'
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
const NO_ROOM = 'Здесь нет свободного места'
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
    /** Дни, изменённые вместе с этим. Есть, пока сервер не принял их все. */
    link: DayLink | null
}

/** Каким станет день после правки. */
export interface DayChange {
    date: string
    clips: Clip[]
    fillers?: GapFiller[]
    air?: HistoryStep['air']
}

/** Ролик, который несут на ленту. */
export interface Carried {
    /** Целиком, время — от начала сегодняшнего дня. */
    clip: Clip
    /** В расписании его ещё нет: он из «Медиа» или это копия прошедшего. */
    fresh: boolean
    /** Элементы, которые встанут вместе с ним. Время от начала ролика. */
    layers: readonly Layer[]
}

/** Что станет, если ролик отпустить. */
export interface Landing {
    /** Ролик на новом месте. Не помещается до следующего — уже короче. */
    clip: Clip
    /** Все ролики, время — от начала сегодняшнего дня. */
    clips: Clip[]
    /** Ролик, который он заменит, каким тот был. */
    replaced: Clip | null
    days: DayChange[]
    /** Все элементы на новых местах. */
    layers: Layer[]
    /** Ролик встал под LIVE: с начала или с середины. */
    air?: 'start' | 'middle'
}

export interface ScheduleUse {
    date: string
    /** Ролик или заставка, где стоит файл. */
    clip: Pick<Segment, 'name' | 'start'>
}

/** Ролик не поменяли, пока спрашивали. */
const isSameClip = (one: Clip | undefined, other: Clip) => one?.id === other.id && clipKey(one) === clipKey(other)
/** День ждёт другого, который ставят под LIVE. */
function waitsTrial(days: Readonly<Record<string, ScheduleDay>>, { date, link }: ScheduleDay) {
    const first = waitsFor(link, date)

    return first !== null && !!days[first]?.trial
}
const pause = () => new Promise((resolve) => setTimeout(resolve, PAUSE_MS))
const saves = new Map<string, Promise<boolean>>()
const loads = new Map<string, Promise<ScheduleDay | null>>()
/** Записал ли сервер день, которого ждёт черновик. `undefined` — ещё выясняем. */
const verdicts = new Map<string, boolean | undefined>()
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
            return this.views[this.selectedDate ?? '']?.find((clip) => clip.id === this.selectedClip) ?? null
        },
        /** Ролики всех загруженных дней. Через полночь — одним куском. */
        joined(): Joined[] {
            return joinDays(this.days, useBroadcast().dayLength)
        },
        wholes(): Map<string, Joined> {
            return new Map(this.joined.map((whole) => [whole.clip.id, whole]))
        },
        views(): Record<string, Clip[]> {
            const { dayLength } = useBroadcast()

            return Object.fromEntries(
                Object.keys(this.days).map((date) => [date, clipsOn(this.joined, date, dayLength)]),
            )
        },
        /** Все выбранные ролики. */
        selectedClips(): string[] {
            return [this.selectedClip ?? '', ...this.alsoSelected].filter((id) => this.wholes.has(id))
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
        tried(): Set<number> {
            const days = Object.values(this.days).filter((day) => day.trial || waitsTrial(this.days, day))

            return new Set(days.flatMap(({ follows }) => follows.map(({ id }) => id)))
        },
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
        /** День, в который ставит «+»: где стоит маркер, а без него — показанный, но не раньше сегодня. */
        addDate(): string {
            const { today } = useBroadcast()

            return this.marker?.date ?? (today && this.date < today ? today : this.date)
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
                const unsaved = Object.entries(this.days).filter(([, day]) => day.dirty || day.saving || day.link)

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
            verdicts.clear()
            saves.clear()
            this.$reset()
            useHistory().$reset()
            this.channel = channel
        },

        /** День, где ролик показан и где его меняют. */
        dateOf(id: string) {
            const whole = this.wholes.get(id)

            return whole ? homeOf(whole, useBroadcast().today) : this.date
        },

        /**
         * Ролики, которые идут в этот день, целиком: вчерашний начинается с минусом, вечерний кончается после `dayLength`.
         * По частям, как у сервера, они лежат в `days`.
         */
        clipsOf(date: string): Clip[] {
            return this.views[date] ?? []
        },
        /** Ролики всех загруженных дней в секундах от начала дня `date`. */
        lineOf(date: string): Clip[] {
            const { dayLength } = useBroadcast()

            return this.joined.map((whole) => clipFrom(whole, date, dayLength))
        },
        /** Конец последнего дня, на который можно планировать, в секундах от начала дня `date`. */
        horizonEnd(date: string) {
            return (daysBetween(date, this.lastDate) + 1) * useBroadcast().dayLength
        },

        fillersOf(date: string): GapFiller[] {
            return this.days[date]?.fillers ?? []
        },

        /** Клипы и заставки дня по порядку. */
        segmentsOf(date: string): (Clip | Segment)[] {
            return this.segmentsAfter([], date)
        },
        /** То же, если дни станут такими. `own` — без роликов, которые показаны в соседнем дне. */
        segmentsAfter(next: readonly DayChange[], date: string, { own = false } = {}): (Clip | Segment)[] {
            const day = this.days[date]
            if (!day) return []
            const { dayLength, today } = useBroadcast()
            const change = next.find((item) => item.date === date)
            const fillers =
                change?.fillers ?? (change ? followGaps(day.fillers, gapsOf(change.clips, dayLength)) : day.fillers)
            const joined = next.length ? joinDays(this.daysAfter(next), dayLength) : this.joined
            const list = segments(
                next.length ? clipsOn(joined, date, dayLength) : this.clipsOf(date),
                dayLength,
                fillers,
            )
            if (!own) return list
            const guests = new Set(joined.flatMap((whole) => (homeOf(whole, today) === date ? [] : [whole.clip.id])))

            return list.filter((item) => !('id' in item && guests.has(item.id)))
        },
        /** Загруженные дни, если правка пройдёт. */
        daysAfter(next: readonly DayChange[]) {
            return { ...this.days, ...Object.fromEntries(next.map((day) => [day.date, day])) }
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
                link: null,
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

            const isBusy = (date: string) => !!(this.days[date]?.dirty || this.days[date]?.saving)
            const canTake = ({ owner, draft: { date, link } }: StoredDraft) =>
                (owner === windowId || !open.has(owner)) && ![date, ...(link?.left ?? [])].some(isBusy)
            const list = drafts.list(channel).filter(canTake)
            const taken: string[] = []
            const late: LayersStep['layers'] = []
            const missed: Clip[] = []
            const kept: Clip[] = []
            const links = new Map<string, DayLink>()
            const take = (owner: string, draft: Draft) => {
                this.takeDraft(reviveDraft(draft))
                if (this.days[draft.date]!.stored && owner !== windowId) drafts.remove(channel, draft.date, owner)
                taken.push(draft.date)
            }

            for (const { owner, draft } of list) {
                const { date, link, follows = [] } = draft
                if (date < today) continue
                const first = waitsFor(link, date)
                const before = list.find((item) => item.owner === owner && item.draft.date === first)?.draft
                /** Первый день сам уже не запишется: его ставили под LIVE, или он прошёл. */
                const alone = first !== null && (!before || first < today)
                const written = alone && this.wasWritten(owner, first, before?.sent ?? draft.needs)
                if (written === undefined) continue
                if (alone && !written) {
                    // Начала ролика на сервере нет, и продолжение не нужно.
                    const ids = new Set(link!.layers.map(({ id }) => id))
                    const clips = this.undone(date, draft.clips, link!)

                    late.push(...follows.filter(({ id }) => ids.has(id)))
                    take(owner, { ...draft, clips, follows: follows.filter(({ id }) => !ids.has(id)), link: null })
                    continue
                }
                if (!link) {
                    take(owner, draft)
                    continue
                }
                const left = link.left.filter((item) => !alone || item !== first)
                const known = left.map((item) => links.get(`${owner} ${item}`)).find(Boolean)
                const shared = Object.assign(known ?? {}, { ...link, left })

                for (const item of left) links.set(`${owner} ${item}`, shared)
                take(owner, { ...draft, link: shared })
            }
            for (const { owner, draft } of list) {
                const { date } = draft
                const isAwaited = (item: StoredDraft) =>
                    item.owner === owner && waitsFor(item.draft.link, item.draft.date) === date
                // По черновику прошедшего дня ещё узнаём, нужно ли продолжение.
                if (date >= today || drafts.list(channel).some(isAwaited)) continue
                const written = this.wasWritten(owner, date, draft.sent)
                if (written === undefined) continue
                if (!written) {
                    missed.push(...this.missedIn({ program: JSON.parse(draft.saved) }, draft))
                    kept.push(...keptClips(draft.link, date))
                }
                late.push(...(draft.follows ?? []))
                drafts.remove(channel, date, owner)
            }
            this.tellMissed(missed, kept)
            // Элементы берём до записи дня: не примут его — вернём и их.
            useLayers().takeDrafts(open)
            // Прошедший день уже не записать: его ролики остались на месте.
            this.giveBack(late)
            taken.forEach((date) => void this.save(date))
        },
        /**
         * Записал ли сервер день из закрытого окна. `undefined` — ещё неизвестно: выясняет и берёт черновики снова.
         * `sent` — отпечаток того, что окно отправило.
         */
        wasWritten(owner: string, date: string, sent: string | null | undefined): boolean | undefined {
            if (!sent) return false
            const key = `${owner} ${date} ${sent}`

            if (!verdicts.has(key)) {
                const own = session

                verdicts.set(key, undefined)
                void this.askWritten(date, sent).then((written) => {
                    if (own !== session) return
                    if (written === null) return void verdicts.delete(key)
                    verdicts.set(key, written)
                    void this.takeDrafts()
                })
            }
            return verdicts.get(key)
        },
        /** Запись закрытого окна может ещё идти, поэтому день перечитываем. `null` — сервер не ответил. */
        async askWritten(date: string, sent: string): Promise<boolean | null> {
            const channel = this.channel!
            const own = session

            for (let quiet = QUIET_READS; quiet > 0; quiet--) {
                const day = await api.getPlaylist(channel, date).catch(() => null)
                if (!day || own !== session) return null
                if (fingerprint(day.program) === sent) return true
                if (quiet > 1) await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
            }
            return false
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

        takeDraft({ date, clips, fillers, saved, sent, channelName, follows = [], link = null }: Draft) {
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
                link,
            }
            useHistory().forgetDay(date)
            this.keepDraft(this.days[date])
        },

        keepDraft(day: ScheduleDay) {
            const { date, clips, fillers, saved, sent, channelName, follows, link } = day
            const trial = waitsTrial(this.days, day)
            const needs = trial ? this.days[link!.left[0]!]!.sent : null
            // Под LIVE без ответа сервера ничего не известно. Продолжение храним, когда начало уже отправлено.
            if (day.trial || (trial && needs === null)) {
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
                link,
                needs,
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
            const playlist = await readUnchanged(
                () => api.getPlaylist(this.channel!, date),
                () => [session, this.days[date], day.dirty, day.saving, day.saved, day.clips, day.fillers],
            )

            if (playlist && snapshot(playlist) !== day.saved) this.replaceDay(playlist)
            return this.days[date] ?? day
        },

        /** Берёт день с сервера вместо своего. Элементы, которые поехали за своими роликами, возвращаются. */
        replaceDay(playlist: DayPlaylist) {
            const { date } = playlist
            const { follows = [], link = null } = this.days[date] ?? {}
            // Наша правка этого дня уже принята, а изменили его потом: остальные дни остаются.
            const accepted = !!link && !link.left.includes(date)

            if (accepted) delete link.edits[date]
            else this.rollBack(date)
            this.accept(playlist)
            // Шаги отмены описывают прежнюю версию дня.
            useHistory().forgetDay(date)
            this.giveBack(follows)
        },

        /** Дни одной правки: решение по одному будет действовать на все. Звать до правки. */
        linkDays(dates: readonly string[]) {
            if (dates.length < 2) return
            // Дни могли ещё не записаться после прошлых таких правок.
            const known = [...new Set(dates.flatMap((date) => this.days[date]?.link ?? []))]
            const edits = Object.assign({}, ...known.map((item) => item.edits))
            const link: DayLink = {
                edits: { ...Object.fromEntries(dates.map((date) => [date, NO_EDIT])), ...edits },
                left: [...new Set([...known.flatMap(({ left }) => left), ...dates])].sort(),
                layers: known.reduce<LayersStep['layers']>((all, { layers }) => joinChanges(all, layers), []),
            }

            for (const date of Object.keys(link.edits)) if (this.days[date]) this.days[date].link = link
        },
        /** Элементы, которые поехали вместе с правкой нескольких дней. */
        linkLayers(date: string, changes: LayersStep['layers']) {
            const link = this.days[date]?.link

            if (link) link.layers = joinChanges(link.layers, changes)
        },
        /** Сервер принял день: пишем следующий из той же правки. */
        acceptLinked(date: string) {
            const link = this.days[date]?.link
            if (!link) return
            link.left = link.left.filter((item) => item !== date)
            if (link.left.length) {
                for (const item of link.left) this.keepDraft(this.days[item]!)
                void this.save(link.left[0]!)
                return
            }
            for (const day of Object.values(this.days)) if (day.link === link) day.link = null
        },
        /**
         * Снимает общую правку с остальных её дней: день `date` взяли с сервера. `refused` — сервер отказал, и её
         * снимают и с него самого.
         */
        rollBack(date: string, { refused = false } = {}) {
            const link = this.days[date]?.link
            if (!link) return
            const { today } = useBroadcast()

            for (const day of Object.values(this.days)) if (day.link === link) day.link = null
            this.giveBack(link.layers)
            for (const [item, { fillers }] of Object.entries(link.edits)) {
                const day = this.days[item]
                if ((item === date && !refused) || !day || (today !== null && item < today)) continue

                this.store(day, this.undone(item, day.clips, link), [...day.fillers, ...fillers])
            }
            if (link.layers.length) useLayers().release()
        },
        /** Ролики дня без общей правки. Остальное, что с ними сделали, остаётся. */
        undone(date: string, now: readonly Clip[], link: DayLink): Clip[] {
            const { clips, whole } = undoLinked(now, link, date, (clip) => this.isLocked(clip, date))

            if (!whole) usePultUi().say(TEXTS.partlyUndone, true)
            return clips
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

        /** Раньше этого времени ставить нельзя. Секунды от начала дня `date`, вчера — с минусом. */
        earliest(date: string) {
            const { today, position, running, dayLength, status, current } = useBroadcast()
            if (!today || position === null) return Infinity
            const loop = status?.running && current?.kind === 'filler' ? status.media.out - status.media.in : 0

            return (
                earliestStart(this.clipsOf(today), position, running === true, loop) -
                daysBetween(today, date) * dayLength
            )
        },
        isLocked(clip: Segment, day?: string) {
            const { today, position, running } = useBroadcast()
            const date = day ?? this.date

            if (!today || position === null || date < today) return true
            // Начало уже вышло вчера.
            return date === today && (clip.start < 0 || isLocked(clip, position, running === true))
        },
        /** Пределы для роликов в секундах от начала дня `date`. */
        limitsOf(date: string) {
            const { dayLength } = useBroadcast()

            return { from: this.earliest(date), length: this.horizonEnd(date) + dayLength, dayLength }
        },
        /**
         * Куда встанет ролик, если отпустить его на `wanted`. `null` — места нет. Новый встаёт только в этот день, а
         * `ignoreId` может перейти и в соседний.
         */
        slotFor(wanted: number, duration: number, ignoreId?: string, day?: string) {
            const date = day ?? this.date
            const { today, dayLength } = useBroadcast()
            if (!today || date < today) return null
            const limits = this.limitsOf(date)

            return findSlot(wanted, duration, this.lineOf(date), {
                ...limits,
                ...(ignoreId === undefined
                    ? { from: Math.max(0, limits.from), before: dayLength }
                    : { before: this.horizonEnd(date), ignoreId }),
            })
        },
        /** Куда «+» поставит ролик такой длины. `null` — места нет. */
        addSlot(duration: number) {
            const { marker, addDate } = this
            const limits = this.limitsOf(addDate)
            if (!marker) return this.slotFor(Math.max(0, limits.from), duration, undefined, addDate)

            return slotAfter(marker.seconds, duration, this.lineOf(addDate), limits)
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
            const { today, position } = useBroadcast()
            const { date, seconds } = this.marker!
            const { length, dayLength } = this.limitsOf(date)

            return whyMoved(seconds, duration, this.lineOf(date), {
                position: date === today ? position! : 0,
                length,
                dayLength,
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

            return liveLength(clip, wanted, this.lineOf(date), this.limitsOf(date).length)
        },

        /** Ставит ролик на маркер, а без него — на ближайшее свободное место. */
        add(media: ClipSource): Clip | null {
            const { marker, addDate: date } = this
            if (!this.checkEdit(undefined, date)) return null
            const start = this.addSlot(media.duration)

            if (media.duration <= 0) {
                usePultUi().say('Не удалось узнать длину ролика', true)
                return null
            }
            if (start === null) {
                const where = marker ? 'После маркера в этом дне' : 'В этом дне'

                usePultUi().say(`${where} нет свободных ${lengthText(media.duration)}`)
                return null
            }
            if (marker && start !== marker.seconds)
                usePultUi().say(`${this.whyMoved(media.duration)}, поставлено на ${this.markerText(start)}`)
            const whole = createClip(media, start)
            const clip = cutByNext(whole, this.lineOf(date))
            if (!this.change([...this.clipsOf(date), clip], date)) return null
            this.tellCut(whole, clip, date)
            this.selectClip(clip.id)
            return clip
        },
        /** Сообщает, что ролик не выйдет до конца: после полуночи его время занято. */
        tellCut(whole: Clip, clip: Clip, date: string) {
            const text = this.cutText(whole, clip, this.lineOf(date))

            if (text) usePultUi().say(text)
        },
        cutText(whole: Clip, clip: Clip, clips: readonly Clip[]): string {
            const end = clip.start + clip.duration
            if (clip.duration >= whole.duration) return ''
            const next = clips.find(({ id, start }) => id !== clip.id && Math.abs(start - end) < 0.01)

            return `Оборвётся в ${this.timeText(end)}: дальше «${next?.name ?? ''}»`
        },

        /** Двигает ролик на ближайшее к `wanted` свободное место и возвращает, куда он встал. */
        move(id: string, wanted: number, day?: string): number | null {
            const date = day ?? this.dateOf(id)
            const clip = this.clipsOf(date).find((item) => item.id === id)
            if (!clip || !this.checkEdit(clip, date)) return null
            const start = this.slotFor(wanted, clip.duration, id, date)

            if (start === null || start === clip.start) return start
            const moved = cutByNext({ ...clip, start }, this.lineOf(date))
            if (!this.patch(moved, date)) return null
            this.tellCut(clip, moved, date)
            return start
        },

        /** Меняет длину прямого эфира, до следующего ролика. */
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
            const { from, length } = this.limitsOf(date)
            const { position, plannedPosition } = useBroadcast()
            const endAfter = this.isOnAir(clip, date) ? Math.max(position!, plannedPosition!) + MIN_CLIP_SECONDS : 0

            return trimClip(clip, edge, wanted, this.lineOf(date), { from, length, endAfter })
        },
        snappedTrim(clip: Clip, edge: ClipEdge, wanted: number, tolerance: number) {
            return this.trimmed(clip, edge, snapEdge(wanted, this.lineOf(this.dateOf(clip.id)), tolerance, clip.id))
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
            const cut = (clip: Clip) => {
                const next = this.trimmed(clip, 'end', wanted, date)

                return this.cut(
                    this.clipsOf(date).map((item) => (item.id === id ? next : item)),
                    date,
                )
            }
            let clip = find()
            if (!clip || !this.checkLayers() || !this.checkRemove(clip, date)) return
            const later = cut(clip)
            // Меняется только продолжение после полуночи: идущий день и эфир остаются как есть.
            if (!later.some((day) => day.date === date)) {
                if (later.length) this.changeDays(later, this.followed(later))
                return
            }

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
            const next = this.withAir(cut(clip), 'trim')

            // Сервер берёт правку сразу, с перерывом в доли секунды.
            if (this.changeDays(next, this.followed(next))) void this.followSchedule(date)
        },

        seekTitle: (from: number, to: number) => `Перемотать эфир с ${timer(from)} на ${timer(to)}?`,

        /** Какое место файла в эфире, если ролик начинается в `start`. */
        airPlace(clip: Clip, start: number) {
            return Math.min(clip.out, clip.in + (useBroadcast().position ?? 0) - start)
        },
        /** Где может стоять начало ролика, чтобы он шёл сейчас. `null` — в эфир его не поставить. */
        airRange(clip: Clip, date: string): Range | null {
            const { today, plannedPosition, running, current, shift } = useBroadcast()
            const own = this.isAired(clip)
            const reserved = this.lineOf(date).some((item) => item.kind === 'live' && this.isAired(item))
            const free = own || (!reserved && (current?.kind === 'filler' || this.airedClip() !== null))
            if (clip.kind !== 'clip' || date !== today || !running || !free || this.airHint) return null
            const range = airRange(clip, this.lineOf(date), {
                position: plannedPosition!,
                length: this.limitsOf(date).length,
                over: !own,
            })

            return range && { from: range.from + shift, to: range.to + shift }
        },
        /** Куда встанет начало ролика в эфире, если его тащить. */
        snappedAirStart(clip: Clip, wanted: number, tolerance: number, date: string): number {
            const range = this.airRange(clip, date)

            return range ? seekStart(clip, wanted, useBroadcast().position!, tolerance, range) : clip.start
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

            if (agreed) await this.playNow(clip, date, plan, () => isSameClip(find(), clip))
        },

        /**
         * Пускает ролик под LIVE, после вопроса: вместо заставки или того, что идёт. Без `start` — с начала, иначе он
         * как будто уже идёт.
         */
        async startNow(carried: Carried, start: number | null) {
            const { clip, fresh, layers } = carried
            const { today: date } = useBroadcast()
            if (!date || !this.checkEdit(fresh ? undefined : clip, date)) return
            const broken = this.airedClip()
            const whole = this.airPlan(clip, date, () => clip.in)
            const partial = this.airPlan(clip, date, () => this.airPlace(clip, start ?? 0))
            const same = () => {
                const aired = this.airedClip()

                return this.isKept(carried) && (!aired || aired.id === broken?.id)
            }
            if (start === null ? !whole() : !partial()) return this.refuseAir()
            const beginning = { text: start !== null ? 'С начала' : broken ? 'Заменить' : 'Начать', plan: whole }
            const middle = { text: () => `С ${timer(partial()?.place ?? clip.in)}`, plan: partial }
            const choices = start === null ? [beginning] : [middle, beginning]
            const option = await usePultUi().choose({
                title: broken ? 'Заменить ролик в эфире?' : 'Начать ролик сейчас?',
                options: choices.map(({ text }) => text),
            })
            if (option === null) return
            const switched = await this.playNow(clip, date, choices[option]!.plan, same, layers)

            if (switched && fresh) this.selectClip(clip.id)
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

        /**
         * `same` — ролик всё ещё можно пустить так, как обещали. `layers` — элементы, копии которых встанут с ним. `true`
         * — в эфире.
         */
        async playNow(
            clip: Clip,
            date: string,
            plan: () => { start: number } | null,
            same: () => boolean,
            layers: readonly Layer[] = [],
        ): Promise<boolean> {
            if (!(await this.readyToSwitch(date))) return false
            const next = plan()

            // Пока спрашивали, эфир ушёл дальше, а расписание могло измениться.
            if (!this.checkEdit(undefined, date)) return false
            if (!same() || !next) {
                this.refuseAir()
                return false
            }
            const line = this.lineOf(date)
            const clips = this.airListOf(clip, next.start)
            const changes = this.withAir(this.cut(clips, date, line), 'play')
            const remember = this.brokenBy(clip, clips, this.coveredAt(next.start, clip.id), this.wholeBy(clip, layers))
            const own = session
            const switched = await this.switchAir(changes, this.laidLayers({ clip, layers }, changes, { onAir: true }))

            if (switched && own === session) remember()
            return switched
        },
        /** Список, где ролик начинается под LIVE или раньше. Сам он в эфире — перемотка, иначе его обрывает следующий. */
        airListOf(clip: Clip, start: number): Clip[] {
            const { today, plannedPosition } = useBroadcast()
            const line = this.lineOf(today!)

            return this.isAired(clip)
                ? placeOnAir(line, clip, start)
                : replaceOnAir(line, clip, start, plannedPosition!)
        },
        /** Ролик, внутри которого это место, кроме `except`. Секунды от начала сегодняшнего дня. */
        coveredAt(seconds: number, except: string): Clip | null {
            const line = this.lineOf(useBroadcast().today!)

            return (
                line.find(
                    (item) => item.id !== except && item.start < seconds && item.start + item.duration > seconds,
                ) ?? null
            )
        },
        /** Каким ролик был целиком до того, как его положили. У нового элементы с собой. */
        wholeBy(clip: Clip, layers: readonly Layer[]): Whole {
            if (this.wholes.has(clip.id)) return this.wholeOf(clip, useBroadcast().today!)

            return { in: clip.in, out: clip.out, layers: [...layers] }
        },
        /**
         * Запоминает целым ролик `broken`, который оборвал другой, и сам этот ролик, если он встал не весь. Звать до
         * правки, а результат — когда она удалась. `whole` — каким был поставленный.
         */
        brokenBy(clip: Clip, next: readonly Clip[], broken: Clip | null, whole: Whole | null) {
            const date = useBroadcast().today!
            const rest = broken && next.find(({ id }) => id === broken.id)
            const brokenWhole = broken && this.wholeOf(broken, date)
            const placed = next.find(({ id }) => id === clip.id)

            return () => {
                if (rest && brokenWhole) this.rememberCut(rest, date, brokenWhole)
                if (placed && whole && placed.out < whole.out) this.rememberCut(placed, date, whole)
            }
        },

        // Ролик кладут мышью

        /** Берёт ролик с ленты. Прошедший остаётся на месте, вместо него несут копию: целиком и с его элементами. */
        take(clip: Clip, date: string): Carried {
            const { today, dayLength } = useBroadcast()
            const own = clipFrom({ clip, date }, today!, dayLength)
            if (this.lockReason(clip, date) !== TEXTS.past) return { clip: own, fresh: false, layers: [] }
            const whole = this.wholeOf(clip, date)
            const newId = newLayerIds()

            return {
                clip: { ...own, id: nextId(), in: whole.in, out: whole.out, duration: whole.out - whole.in },
                fresh: true,
                layers: whole.layers.map((layer) => ({ ...layer, id: newId() })),
            }
        },
        /** Ролик на ленте такой же, каким его взяли. Нового там и не было. */
        isKept({ clip, fresh }: Carried) {
            const { today } = useBroadcast()

            return (
                fresh ||
                (!!today &&
                    isSameClip(
                        this.lineOf(today).find(({ id }) => id === clip.id),
                        clip,
                    ))
            )
        },
        /** Куда ляжет ролик, если отпустить его на `wanted`. Строка — почему не ляжет. */
        landing(carried: Carried, wanted: number, tolerance: number): Landing | string {
            const { today, position } = useBroadcast()
            if (!today || position === null) return TEXTS.disconnected
            const { clip, fresh } = carried
            const line = this.lineOf(today)
            const range = this.airRange(clip, today)
            // До LIVE новый ролик не дотянулся даже концом — это уже прошлое.
            const reaches = range && (!fresh || wanted > range.from - tolerance)
            const air = reaches ? startOnAir(clip, wanted, line, { position, tolerance, range }) : null

            if (air !== null) {
                const clips = this.airListOf(clip, air)
                const own = clips.find(({ id }) => id === clip.id)!

                return {
                    clip: own,
                    clips,
                    replaced: this.airedClip(),
                    days: this.cut(clips, today, line),
                    layers: [],
                    air: air === position ? 'start' : 'middle',
                }
            }
            if (fresh && wanted <= position) return TEXTS.past
            return this.settle(carried, snapStart(wanted, clip.duration, line, tolerance, clip.id, true))
        },
        /** То же без прилипания и без эфира: ролик начнётся после LIVE. */
        settle(carried: Carried, wanted: number): Landing | string {
            const { clip } = carried
            const date = useBroadcast().today!
            const line = this.lineOf(date)
            const { from, length, dayLength } = this.limitsOf(date)
            const before = this.horizonEnd(date)
            const cuttable = this.cutFrom()
            const latest = Math.min(wanted, before - Math.min(MIN_CLIP_SECONDS, clip.duration))
            const free = () =>
                findSlot(latest, clip.duration, line, { from, length, dayLength, before, ignoreId: clip.id })
            const inside = cuttable !== null && wanted > useBroadcast().position!
            const start = inside ? Math.max(latest, cuttable) : latest < from ? free() : latest
            if (start === null) return NO_ROOM
            const { clips, placed, replaced } = placeOver(line, clip, start)
            const days = this.cut(clips, date, line)
            const layers = this.laidLayers(carried, days, { replaced, from: placed.start })

            return layers ? { clip: placed, clips, replaced, days, layers } : TEXTS.layersMeet
        },
        /** С какого места другой ролик может оборвать тот, что в эфире. `null` — не может, или эфир при этом прыгнет. */
        cutFrom(): number | null {
            const { position, plannedPosition, shift } = useBroadcast()
            const aired = this.airedClip()
            if (!aired || this.airHint || Math.abs(shift) > SHIFT_LIMIT) return null
            const from = Math.ceil(Math.max(position!, plannedPosition!) + MIN_CLIP_SECONDS)

            return from < aired.start + aired.duration ? from : null
        },
        /** Ролик, который сейчас в эфире, в секундах от начала сегодняшнего дня. Бронь эфира не считается. */
        airedClip(): Clip | null {
            const { today } = useBroadcast()

            return (today && this.lineOf(today).find((clip) => clip.kind === 'clip' && this.isAired(clip))) || null
        },
        /** В эфире именно этот ролик, а не новый с таким же временем. */
        isAired(clip: Clip) {
            const { today } = useBroadcast()

            return today !== null && this.wholes.has(clip.id) && this.isOnAir(clip, today)
        },
        /**
         * Все элементы, если дни станут такими, вместе с копиями, которые несёт ролик. `null` — на слое кто-то встанет
         * друг на друга.
         */
        laidLayers(
            { clip, layers }: Pick<Carried, 'clip' | 'layers'>,
            next: readonly DayChange[],
            { onAir = false, replaced, from = 0 }: { onAir?: boolean; replaced?: Clip | null; from?: number } = {},
        ): Layer[] | null {
            const followed = this.followed(next, {
                ...(onAir ? { played: clip.id } : { laid: clip.id }),
                ...(replaced && { replaced: { id: replaced.id, from: this.timeOf(from) } }),
            })
            if (!followed) return null
            const copies = this.copiesFor(clip.id, layers, next)
            const all = [...followed, ...copies]

            return copies.some((copy) => collides(copy, all)) ? null : all
        },
        /** Копии элементов над роликом `id`, когда дни станут такими. */
        copiesFor(id: string, layers: readonly Layer[], next: readonly DayChange[]): Layer[] {
            const above = useLayers()
            const slot = this.slotsAfter(next).find((item) => item.id === id)
            if (above.blockHint || !slot || !layers.length) return []
            const names = new Map(above.tracks.map((track) => [track.id, track.name]))

            return copiesOver(layers, slot, (layer) => layer.id, above.now ?? undefined).map((layer) => ({
                ...layer,
                // Слой с тех пор могли удалить: с копией он появится снова.
                name: names.get(layer.track) ?? layer.name,
            }))
        },
        /** Секунды от начала сегодняшнего дня на оси времени элементов. */
        timeOf(seconds: number) {
            const { today, dayLength } = useBroadcast()
            const shift = Math.floor(seconds / dayLength)

            return layerTime({ date: shiftDay(today!, shift), seconds: seconds - shift * dayLength })
        },
        /** Ролик отпустили. Под LIVE сперва спрашивает. */
        async put(carried: Carried, landing: Landing | string) {
            if (typeof landing === 'string') return usePultUi().say(landing)
            if (carried.fresh && !(await this.hasFile(carried.clip))) return
            const { start } = landing.clip

            if (landing.air) await this.startNow(carried, landing.air === 'start' ? null : start)
            else this.lay(carried, start)
        },
        /** Есть ли ещё файл ролика, который ставят снова. Нет — сообщает. Сервер не ответил — решит запись дня. */
        async hasFile({ kind, source }: Clip): Promise<boolean> {
            if (kind !== 'clip') return true
            try {
                await api.getFileSize(this.channel!, source)
            } catch (error) {
                if (!api.isStatus(error, 404)) return true
                usePultUi().say(TEXTS.noFile, true)
                return false
            }
            return true
        },
        /** Кладёт ролик после LIVE. На что попал — то кончается здесь. `false` — не лёг, причину уже показали. */
        lay(carried: Carried, start: number): boolean {
            const ui = usePultUi()
            const { clip, fresh } = carried
            const { today, position } = useBroadcast()
            if (!today || !this.checkEdit(fresh ? undefined : clip, today)) return false
            // Пока ролик держали, день могли поменять в другом окне: этого ролика там уже нет, или он не такой.
            const settled = !this.isKept(carried)
                ? CHANGED
                : start <= position!
                  ? TEXTS.past
                  : this.settle(carried, start)
            // Обещанное место уже не поставить: другое без спроса не ищем.
            const isMoved = typeof settled !== 'string' && Math.abs(settled.clip.start - start) > MIN_CLIP_SECONDS
            const place = isMoved ? (start < this.earliest(today) ? TOO_SOON : CHANGED) : settled

            if (typeof place === 'string') {
                ui.say(place)
                return false
            }
            const { clip: placed, clips, replaced, days, layers } = place
            // Меняется только продолжение после полуночи: идущий день и эфир остаются как есть.
            const aired = replaced && this.isAired(replaced) ? replaced : null
            const cutsAir = aired !== null && days.some(({ date }) => date === today)
            const remember = this.brokenBy(clip, clips, aired, this.wholeBy(clip, carried.layers))
            if (!days.length) return true
            if (!this.changeDays(cutsAir ? this.withAir(days, 'trim') : days, layers)) return false

            remember()
            if (cutsAir) void this.followSchedule(today)
            this.tellCut(clip, placed, today)
            this.selectClip(placed.id)
            return true
        },

        refuseAir() {
            const shifted = Math.abs(useBroadcast().shift) > SHIFT_LIMIT

            usePultUi().say(this.airHint ?? (shifted ? SHIFTED : CHANGED))
        },

        /** Отмечает правку, которая меняет то, что в эфире. */
        withAir(next: readonly DayChange[], action: NonNullable<HistoryStep['air']>['action']): DayChange[] {
            const { today } = useBroadcast()

            return next.map((change) => {
                if (change.date !== today) return change
                return { ...change, air: { action, ids: changedIds(this.days[today]!.clips, change.clips) } }
            })
        },

        /** Прежние правки дня и следующего записаны, и под LIVE можно ставить ролик. Не записались — сообщает. */
        async readyToSwitch(date: string): Promise<boolean> {
            if (this.jumping || !this.days[date]) return false
            const unsaved = [date, shiftDay(date, 1)].filter((item) => {
                const day = this.days[item]

                return day && (day.dirty || day.saving)
            })
            const saved = await Promise.all(unsaved.map((item) => this.save(item)))
            if (saved.every(Boolean)) return true

            usePultUi().say(`${NOT_SWITCHED}: прежние правки расписания не сохранены`, true)
            return false
        },
        /**
         * Ставит ролик под LIVE. Пока сервер не ответил, день и элементы больше не меняются, а если он не записал день,
         * возвращаются целиком. Продолжение после полуночи уходит вторым. `false` — не переключилось, причину уже
         * показали.
         */
        async switchAir(next: readonly DayChange[], layers: Layer[] | null): Promise<boolean> {
            const date = useBroadcast().today!
            const day = this.days[date]
            if (!day || !this.checkLoaded(next) || !this.fits(layers)) return false
            const own = session

            const { clips, fillers, saved } = day

            useLayers().keepDropped(layers)
            day.trial = { clips, fillers, saved, history: useHistory().mark() }
            if (!this.changeDays(next, layers)) {
                day.trial = null
                return false
            }
            this.jumping = true
            try {
                return await this.followSchedule(date)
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

            this.rollBack(day.date)
            Object.assign(day, { clips, fillers, sent: null, dirty: false, aged: false, touchesAir: false })
            day.problem = ''
            day.trial = null
            this.giveBack(day.follows)
            useHistory().restore(history)
        },

        // «Следующий» и «Предыдущий»

        /** Ролики вчера, сегодня и завтра в секундах от начала сегодняшнего дня: кнопки действуют и у полуночи. */
        clipsAround(today: string): Clip[] {
            const { dayLength } = useBroadcast()
            const [from, to] = [shiftDay(today, -1), shiftDay(today, 1)]

            return this.joined
                .filter(({ date }) => date >= from && date <= to)
                .map((whole) => clipFrom(whole, today, dayLength))
        },
        /** Какой ролик кнопка поставит под LIVE, в секундах от начала сегодняшнего дня. `null` — такого нет. */
        jumpClip(way: 'next' | 'back'): Clip | null {
            const { today, plannedPosition } = useBroadcast()
            if (!today || plannedPosition === null) return null
            const clips = this.clipsAround(today)

            return way === 'next'
                ? nextClip(clips, plannedPosition, useBroadcast().dayLength)
                : previousClip(clips, plannedPosition)
        },
        /** Почему кнопка не поставит ролик, хотя он есть. `undefined` — причины нет. */
        jumpHint(way: 'next' | 'back'): string | undefined {
            const { loadHint } = useLayers()
            if (loadHint) return loadHint
            // Бронь эфира держит своё время: ведущий выйдет к нему.
            return way === 'next' && this.jumpClip(way)?.kind === 'live' ? TEXTS.nextIsLive : undefined
        },
        canJump(way: 'next' | 'back'): boolean {
            const { today, running } = useBroadcast()
            const allowed = running === true && !this.airHint && this.canWrite && !!this.days[today!]

            return allowed && !!this.jumpClip(way) && !this.jumpHint(way)
        },

        /** Каким браузер запомнил ролик до обрыва. */
        cutOf(clip: Clip, date: string): Whole | undefined {
            const begun = startDay(clip, date, useBroadcast().dayLength)

            return cuts.find(this.channel!, begun.date, begun.clip)
        },
        rememberCut(clip: Clip, date: string, whole: Whole) {
            const begun = startDay(clip, date, useBroadcast().dayLength)

            cuts.remember(this.channel!, begun.date, begun.clip, whole)
        },
        /** Каким ролик был, пока его не оборвали кнопкой. Браузер не помнит — таким, какой он сейчас. */
        wholeOf(clip: Clip, date: string): Whole {
            const known = this.cutOf(clip, date)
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
            const date = useBroadcast().today
            if (!date || !this.canJump(way) || !(await this.readyToSwitch(date))) return
            const { today, plannedPosition } = useBroadcast()
            const found = this.jumpClip(way)
            // Пока записывались прежние правки, эфир ушёл дальше.
            if (this.jumping || today !== date || !found || !this.canJump(way)) return
            const clips = this.clipsAround(date)
            const start = jumpStart(plannedPosition!)
            const whole = way === 'back' ? this.wholeOf(found, date) : null
            const placed = whole
                ? replayOf(
                      { ...found, in: whole.in, out: whole.out, duration: whole.out - whole.in },
                      start,
                      clips,
                      this.limitsOf(date).length,
                  )
                : { ...found, start }
            if (!placed) return ui.say('До следующего ролика слишком мало времени')

            const next = placeOnAir(clips, placed, start)
            const changes = this.withAir(this.cut(next, date, clips), 'jump')
            const followed = this.followed(changes, { played: placed.id })
            const newId = newLayerIds()
            const layers = (whole?.layers ?? []).map((layer) => ({ ...layer, id: newId() }))
            const copies = this.copiesFor(placed.id, layers, changes)
            const remember = this.brokenBy(placed, next, this.coveredAt(start, placed.id), whole)
            const own = session
            const switched = await this.switchAir(changes, followed && [...followed, ...copies])
            if (switched && own === session) remember()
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
            const rest = this.without(ids)
            const next = aired ? this.withAir(rest, 'remove') : rest
            const { loadHint, shown } = useLayers()
            if (!this.changeDays(next, loadHint ? [...shown] : this.followed(next, { removing: true }))) return false
            if (aired) void this.followSchedule(aired.date)
            this.selectClip(null)
            useHistory().offer(many ? `Удалено: ${clipCount(targets.length)}` : 'Ролик удалён')
            return true
        },
        /** Дни без этих роликов. То, что вышло до полуночи, остаётся. */
        without(ids: readonly string[]): DayChange[] {
            const line = this.lineOf(this.date)

            return this.cut(
                line.filter(({ id }) => !ids.includes(id)),
                this.date,
                line,
            )
        },
        /** Что пойдёт в эфир, если убрать из него ролик, а с ним и остальные `ids`. */
        afterRemoval(clip: Clip, date: string, ids: string[] = []) {
            const { plannedPosition, dayLength } = useBroadcast()
            const tomorrow = shiftDay(date, 1)
            const clips = this.clipsOf(date).filter(({ id }) => id === clip.id || !ids.includes(id))
            // Чтобы сервер бросил ролик, эфир возвращают к расписанию, и сдвиг пропадает.
            const { segment, end } = afterRemoval({ clips, fillers: this.fillersOf(date) }, clip.id, {
                position: plannedPosition ?? 0,
                days: {
                    next: this.days[tomorrow] ? this.segmentsAfter(this.without([clip.id, ...ids]), tomorrow) : null,
                },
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
            const own = session

            if (!(await this.save(date))) return false
            if (broadcast.running && !(await broadcast.reset()) && own === session)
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
         * пока элементы ещё на местах. `steps` — все дни этой отмены.
         */
        rememberSplit({ date }: HistoryStep, steps: readonly HistoryStep[]) {
            const { dayLength } = useBroadcast()
            const now = this.clipsOf(date)
            const target = clipsOn(joinDays(this.daysAfter(steps), dayLength), date, dayLength)
            const known = (clip: Clip) => this.cutOf(clip, date)

            for (const { piece, origin, past } of splitBySwitch(now, target, this.clockIn(date))) {
                // Начало этого ролика уже вышло и стоит в дне куском, который оборвала кнопка.
                const begun = now.find(({ source, start }) => source === origin.source && start === origin.start)
                const whole = past
                    ? this.wholeOf(origin, date)
                    : (known(origin) ?? (begun && known(begun)) ?? { in: origin.in, out: origin.out, layers: [] })

                this.rememberCut(piece, date, whole)
            }
        },
        /**
         * Возвращает будущее, каким оно было до «Следующий» или «Предыдущий». Показанное не меняется. `steps` — все дни
         * этой отмены.
         */
        revertJump(step: HistoryStep, onAir: string[], steps: readonly HistoryStep[], linked: boolean) {
            const day = this.days[step.date]!
            const at = this.clockIn(step.date)
            const others = steps.filter(({ date }) => date !== step.date)
            const taken = new Set(others.flatMap(({ clips }) => clips.map(({ id }) => id)))
            // Ролик вернётся в завтра под своим номером, а показанный кусок остаётся здесь под новым.
            const clips = switchFuture(day.clips, step.clips, at).map((clip) =>
                taken.has(clip.id) ? { ...clip, id: nextId() } : clip,
            )
            const covers = ({ start, end }: { start: number; end: number }) => start < at && end > at
            const gap = gapsOf(clips, useBroadcast().dayLength).find(covers)
            const running = gap && step.fillers.find(covers)
            const past = day.fillers.filter(({ start }) => start < at && !(running && start === gap.start))
            const future = step.fillers.filter(({ start }) => start >= at)

            this.store(
                day,
                clips,
                [...past, ...(running ? [{ ...running, start: gap.start, end: gap.end }] : []), ...future],
                { touchesAir: onAir.length > 0, linked },
            )
            if (onAir.length) void this.followSchedule(step.date)
        },
        /**
         * Возвращает день к списку из шага истории. `onAir` — ролики, которые при этом меняются в эфире, `linked` —
         * отмена меняет и другие дни.
         */
        revert(step: HistoryStep, onAir: string[], steps: readonly HistoryStep[], linked: boolean) {
            if (step.air?.action === 'jump') return this.revertJump(step, onAir, steps, linked)
            const day = this.days[step.date]!
            const reached = this.reached(step.date)
            // Идущую заставку отмена не меняет: для неё есть отдельная кнопка.
            const started = (filler: GapFiller) => filler.start < reached
            const fillers = [...day.fillers.filter(started), ...step.fillers.filter((filler) => !started(filler))]

            this.revealed = { date: step.date, start: firstChange(day, step) }
            this.store(day, step.clips, fillers, { touchesAir: onAir.length > 0, linked })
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
                const now = this.days[step.date]!.clips
                const at = this.clockIn(step.date)

                return airAt(now, at) === airAt(switchFuture(now, step.clips, at), at) ? [] : step.air.ids
            }
            return step.date === today ? airOfStep(step, this.days[step.date]!.clips, position!) : []
        },
        /** Надо ли спросить перед отменой, которая меняет эфир. */
        asksBeforeRevert: (step: HistoryStep) => asksOnAir(step, Math.abs(useBroadcast().shift) > SHIFT_LIMIT),
        canRevert({ date, clips, air }: HistoryStep, onAir: string[]) {
            const { today, running } = useBroadcast()
            if (air?.action === 'jump') return date === today
            const options = { position: this.reached(date), running: running === true, onAir }

            return canRevert(this.days[date]!.clips, clips, options)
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
            const own = day.fillers.find((filler) => filler.start === start)
            const wanted = media && createFiller(media, gap)
            if (own?.source === wanted?.source && own?.loop === wanted?.loop) return true
            const others = day.fillers.filter((filler) => filler !== own)
            const shortest = shortestLoop(gap, others)

            if (wanted && wanted.loop < shortest) {
                const length = lengthText(gap.end - gap.start)

                return refuse(
                    Number.isFinite(shortest)
                        ? `«${wanted.name}» слишком короткий: на ${length} нужен ролик от ${shortest} с`
                        : 'В этом дне слишком много коротких заставок. Замените одну из них роликом длиннее.',
                )
            }
            const fillers = wanted ? [...others, wanted] : others

            if (now) this.store(day, day.clips, fillers, { touchesAir: true })
            else {
                const next = [{ date: day.date, clips: day.clips, fillers }]

                this.changeDays(next, this.followed(next))
            }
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
            const { today, position, running } = useBroadcast()

            if (position === null || !this.isLocked(clip, date)) return ''
            // Остановленный эфир ролик не играет, а поменять его нельзя: начало вышло вчера.
            return running && date === today && clip.start + clip.duration > position ? TEXTS.onAir : TEXTS.past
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
            return slotsOf(this.daysAfter(next), useBroadcast().dayLength)
        },
        /**
         * Элементы на новых местах, если дни станут такими: они едут за своими роликами. `null` — два элемента съехались
         * на одном слое. `played` — ролик, который ставят под LIVE, `removing` — ролики удаляют, `laid` — ролик, который
         * кладут, `replaced` — ролик, поверх которого его кладут.
         */
        followed(
            next: readonly DayChange[],
            {
                played,
                laid,
                removing,
                replaced,
                layers,
            }: {
                played?: string
                laid?: string
                removing?: boolean
                replaced?: Replaced
                layers?: readonly Layer[]
            } = {},
        ): Layer[] | null {
            const above = useLayers()
            const { today, dayLength } = useBroadcast()
            const list = layers ?? above.shown
            if (above.blockHint || !list.length) return [...list]
            // Часть ролика, которая вышла до полуночи, остаётся на месте вместе со своими элементами.
            const apart = (played || removing) && today ? today : undefined
            const part = played && this.wholes.get(played)?.parts.find(({ date }) => date === today)

            return followClips(
                list,
                slotsOf(this.days, dayLength, apart),
                slotsOf(this.daysAfter(next), dayLength, apart),
                { played: part ? part.id : played, laid, now: above.now ?? undefined, replaced },
            )
        },

        /**
         * Дни, которые изменятся, если вместо роликов `before` станут `after`. Время — от начала дня `date`. Сегодня
         * последним: отмена начинает с конца, а спросить про эфир надо до всего остального.
         */
        cut(after: readonly Clip[], date: string, before?: readonly Clip[]): DayChange[] {
            const { today, dayLength: length } = useBroadcast()

            return [...cutDays(this.days, before ?? this.clipsOf(date), after, { date, length, today })]
                .map(([day, clips]) => ({ date: day, clips }))
                .sort((a, b) => (a.date < b.date ? 1 : -1))
        },
        /** Любая правка роликов: запоминает шаг для отмены и сразу сохраняет. `false` — не вышло, причину показали. */
        change(clips: readonly Clip[], date: string): boolean {
            const next = this.cut(clips, date)

            return !next.length || this.changeDays(next, this.followed(next))
        },
        /** Загружены ли дни, где лежат и куда ложатся части роликов. Нет — загружает и сообщает. */
        checkLoaded(next: readonly DayChange[]): boolean {
            const { today, dayLength: length } = useBroadcast()
            const missing = missingDay(this.days, next, { length, today })
            if (missing === null) return true
            const error = this.loadErrors[missing]

            void this.load(missing)
            usePultUi().say(
                error
                    ? `Ролик идёт за полночь, а соседний день не загружен: ${error}`
                    : 'Ролик идёт за полночь, а соседний день ещё загружается. Повторите чуть позже',
                true,
            )
            return false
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

            if (!next.length || !this.checkLoaded(next) || !this.fits(layers)) return false
            const moved = next.flatMap(({ date, clips }) => this.movedTimes(date, clips))

            above.keepDropped(layers)
            const linked = next.length > 1

            if (linked) {
                this.linkDays(next.map(({ date }) => date))
                this.linkLayers(next[0]!.date, diffLayers(above.shown, layers))
            }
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

                this.store(day, clips, fillers ?? day.fillers, { touchesAir: air !== undefined, linked })
            }
            this.remindTime(moved)
            return true
        },

        /** Прежнее время роликов, которые теперь начнутся в другую минуту. */
        movedTimes(date: string, clips: readonly Clip[]) {
            const now = new Map(clips.map(({ id, start }) => [id, this.timeText(start)]))

            return this.days[date]!.clips.flatMap(({ id, start }) => {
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

        /** `touchesAir` — правка меняет то, что сейчас в эфире, `linked` — и другие дни. */
        store(day: ScheduleDay, clips: Clip[], fillers: GapFiller[], { touchesAir = false, linked = false } = {}) {
            const { online } = useBroadcast()
            const gaps = gapsOf(clips, useBroadcast().dayLength)
            const was = { clips: day.clips, fillers: day.fillers }

            day.clips = clips
            // «Начало в…» без ролика впереди ничего не значит.
            const { kept, extra } = splitByRepeats(
                followGaps(fillers, gaps).filter(
                    ({ source, end }) => !cardTime(source) || clips.some((clip) => clip.start === end),
                ),
            )

            day.fillers = kept
            if (linked && day.link) {
                day.link.edits[day.date] = joinEdits(day.link.edits[day.date] ?? NO_EDIT, editOf(was, day))
            }
            for (const { name, start } of extra) {
                usePultUi().say(
                    `«${name}» слишком короткий для такого промежутка. С ${this.timeText(start)} снова общая заставка.`,
                    true,
                )
            }
            day.dirty = true
            day.touchesAir ||= touchesAir
            day.aged ||= !online
            // Ролик мог перейти в соседний день.
            if (this.selectedClip !== null) this.selectedDate = this.dateOf(this.selectedClip)
            this.keepDraft(day)
            if (online && !waitsFor(day.link, day.date)) void this.save(day.date)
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
            const first = waitsFor(day.link, date)
            if (first) return this.save(first).then((saved) => saved && this.save(date))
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
                    const first = waitsFor(day.link, date)
                    if (first) {
                        // Пока день писался, его изменили вместе с предыдущим.
                        const saved = await this.save(first)
                        if (own !== session || !saved) return false
                        continue
                    }
                    if (day.aged && broadcast.today === null) throw new TypeError('время сервера неизвестно')
                    if (day.aged && date < broadcast.today!) {
                        const playlist = await api.getPlaylist(channel, date)
                        if (own !== session) return false
                        if (day.sent !== null && fingerprint(playlist.program) === day.sent) {
                            // Ответ потерялся, а записать день сервер успел.
                            Object.assign(day, { saved: snapshot(playlist), sent: null, dirty: false })
                            break
                        }
                        const missed = this.missedIn(playlist, day)
                        const kept = keptClips(day.link, date)

                        drafts.remove(channel, date)
                        this.replaceDay(playlist)
                        this.tellMissed(missed, kept)
                        return false
                    }
                    const theirs = await syncProgram(build, day, {
                        read: () => api.getPlaylist(channel, date),
                        write: (program) => {
                            // Сюда уже записано, что отправляем: после сбоя свою версию надо узнать.
                            if (own === session) {
                                this.keepDraft(day)
                                if (day.trial) for (const item of day.link?.left ?? []) this.keepDraft(this.days[item]!)
                            }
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
                    // Половина общей правки не должна ни ждать, ни уйти одна.
                    if (day.link?.left.some((item) => waitsFor(day.link, item) === date)) {
                        this.rollBack(date, { refused: true })
                    }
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
            const { follows } = day

            day.follows = []
            this.acceptLinked(day.date)
            if (follows.length) useLayers().release()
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

            const late = merged ? lateClips(server, day, { position: place, running: running === true }) : []
            const parts = new Set(late.map(({ id }) => id))
            const wholes = this.joined.filter((whole) => whole.parts.some(({ id }) => parts.has(id)))
            const ids = new Set(wholes.map(({ clip }) => clip.id))
            const stayed = changesOver(day.follows, slotsOf(this.days, length), ids)

            for (const whole of wholes) this.dropRest(whole, day.date)
            this.tellMissed(missedClips(server, late))
            return (
                merged && {
                    ...merged,
                    /** Элементы роликов, которые не поставлены. */
                    stayed,
                    cut: !!onAir && !merged.clips.some((clip) => clipKey(clip) === clipKey(onAir)),
                }
            )
        },

        /** Ролики прошедшего дня, которых на сервере так и нет. */
        missedIn(playlist: Pick<DayPlaylist, 'program'>, day: Pick<ScheduleDay, 'clips'>) {
            const { storageRoot, dayLength } = useBroadcast()
            const server = { clips: programToClips(playlist.program, storageRoot) }

            return missedClips(server, lateClips(server, day, { position: dayLength, running: true }))
        },
        /** `kept` — ролики, которые переносили или удаляли, но не успели. */
        tellMissed(missed: readonly Clip[], kept: readonly Clip[] = []) {
            const sources = new Set(missed.map(({ source }) => source))
            const left = kept.filter(({ source }) => !sources.has(source))
            const names = (clips: readonly Clip[]) => [...new Set(clips.map(({ name }) => `«${name}»`))].join(', ')

            if (missed.length) usePultUi().say(`Не поставлено: ${names(missed)}. Это время уже прошло`, true)
            if (left.length) {
                usePultUi().say(`Правка не выполнена: ${names(left)} на прежнем месте. Это время уже прошло`, true)
            }
        },

        /** Начало ролика не вышло, и продолжение после полуночи тоже не нужно. */
        dropRest({ parts }: Joined, date: string) {
            for (const part of parts) {
                const day = this.days[part.date]
                if (!day || part.date <= date) continue

                this.store(
                    day,
                    day.clips.filter(({ id }) => id !== part.id),
                    day.fillers,
                )
            }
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

        /** Дни, на которые можно планировать, и ещё один: туда заходит ролик последней ночи. */
        horizon(): string[] {
            const { today } = useBroadcast()
            if (!today) throw new Error('время сервера неизвестно')

            return Array.from({ length: HORIZON_DAYS + 1 }, (_, offset) => shiftDay(today, offset))
        },

        /** Где стоит ещё не вышедший файл или папка, по свежему расписанию с сервера. */
        async usesOf(path: string): Promise<ScheduleUse[]> {
            const dates = this.horizon()
            const uses: ScheduleUse[] = []
            // Пока правка не записана, сервер играет прежний список, и ответ был бы неверным.
            if (!(await this.flush())) throw new Error('правки расписания ещё не сохранены')

            for (const date of dates) {
                await this.reread(date)
                const { today, position, dayLength } = useBroadcast()

                for (const item of this.segmentsOf(date)) {
                    // Продолжение вчерашнего ролика уже посчитано вместе с его началом.
                    if (item.start < 0 && date !== today) continue
                    const over = date === today && item.start + item.duration <= (position ?? 0)
                    const name = item.kind === 'filler' ? fillerTitle(item) : item.name

                    if (over || !isInside(item.source, path)) continue
                    const day = item.start < 0 ? shiftDay(date, -1) : date

                    uses.push({ date: day, clip: { name, start: item.start + (day === date ? 0 : dayLength) } })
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
            const own = session

            try {
                for (const date of this.horizon()) {
                    if (this.days[date]) continue
                    const day = await this.load(date)
                    if (own !== session) return
                    if (!day) throw new Error(this.loadErrors[date] || 'расписание не загружено')
                    await pause()
                    if (own !== session) return
                }
            } finally {
                if (own === session) await this.renameLoaded(from, to)
            }
        },
        /** Меняет путь в загруженных днях. Черновики пишет сразу все: уйдут с канала — остальное сохранится потом. */
        async renameLoaded(from: string, to: string) {
            const own = session

            // Не переключится — день вернётся к прежнему списку, и путь надо менять уже в нём.
            await Promise.all(Object.values(this.days).map((day) => day.trial && this.save(day.date)))
            if (own !== session) return
            const { today } = useBroadcast()
            const changed: ScheduleDay[] = []

            useHistory().renameSource(from, to)
            cuts.rename(this.channel!, from, to)
            for (const day of Object.values(this.days)) {
                day.follows = day.follows.map(({ id, before, after }) => ({
                    id,
                    before: renamePicture(before, from, to),
                    after: renamePicture(after, from, to),
                }))
                for (const edit of Object.values(day.link?.edits ?? {})) {
                    edit.removed = renameSources(edit.removed, from, to)
                    edit.added = renameSources(edit.added, from, to)
                    edit.fillers = renameFillers(edit.fillers, from, to)
                }
                if (![...day.clips, ...day.fillers].some((item) => isInside(item.source, from))) continue
                day.clips = renameSources(day.clips, from, to)
                day.fillers = renameFillers(day.fillers, from, to)
                if (today && day.date < today) continue
                day.dirty = true
                changed.push(day)
            }
            for (const day of changed) this.keepDraft(day)
            for (const { date } of changed) {
                await this.save(date)
                if (own !== session) return
            }
        },

        /** Убирает удалённый файл или папку из отмены. Звать после удаления на сервере. */
        forgetSource(path: string) {
            useHistory().forgetSource(path, (date) => ({
                clips: this.days[date]?.clips ?? [],
                fillers: this.fillersOf(date),
            }))
        },
    },
})
