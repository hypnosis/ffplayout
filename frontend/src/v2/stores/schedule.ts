import { defineStore } from 'pinia'

import { useConfig } from '@/stores/config'
import * as api from '../api'
import { dayName, hoursMinutes, lengthText, shiftDay } from '../format'
import { cardTime, createFiller, followGaps, shortestLoop, splitByRepeats } from '../gapFiller'
import {
    canRevert,
    type ClipEdge,
    clipsToProgram,
    createClip,
    earliestStart,
    fillerTitle,
    findSlot,
    forgetInHistory,
    gapsOf,
    type HistoryStep,
    isInside,
    isLocked,
    liveLength,
    programToClips,
    programToFillers,
    renameFillers,
    renameSources,
    resizeLive,
    segments,
    snapEdge,
    snapStart,
    trimClip,
} from '../schedule'
import { snapshot, syncProgram, type SyncState } from '../playlistSync'
import { TEXTS } from '../texts'
import type { Clip, ClipSource, DayPlaylist, GapFiller, Segment } from '../types'
import { useBroadcast } from './broadcast'
import { usePultUi } from './ui'

const HISTORY_LIMIT = 50
/** Сегодня и ещё 13 дней: столько можно планировать и столько просматриваем, прежде чем удалить или переименовать файл. */
const HORIZON_DAYS = 14
/** Сервер принимает не больше 16 запросов в секунду на всю страницу. */
const PAUSE_MS = 100

export interface ScheduleDay extends SyncState {
    date: string
    clips: Clip[]
    /** Свои заставки, не больше одной на промежуток. */
    fillers: GapFiller[]
    channelName: string
    /** Есть правки, которых ещё нет на сервере. */
    dirty: boolean
    saving: boolean
    error: string
}

export interface ScheduleUse {
    date: string
    /** Ролик или заставка, где стоит файл. */
    clip: Pick<Segment, 'name' | 'start'>
}

const pause = () => new Promise((resolve) => setTimeout(resolve, PAUSE_MS))
const saves = new Map<string, Promise<void>>()
const loads = new Map<string, Promise<ScheduleDay | null>>()
/** Меняется при смене канала, чтобы прежние ответы не попали в новое расписание. */
let session = 0

export const useSchedule = defineStore('pult-schedule', {
    state: () => ({
        channel: null as number | null,
        days: {} as Record<string, ScheduleDay>,
        /** Выбранный день, `null` — сегодня, в том числе после полуночи. */
        selected: null as string | null,
        selectedClip: null as string | null,
        /** Начало выбранного промежутка с заставкой. Действует, пока не выбран ролик. */
        selectedGap: null as number | null,
        history: [] as HistoryStep[],
        /** Сколько раз пробовали править при закрытом замке. На каждую попытку таймлайн подсвечивает замок. */
        lockedAttempts: 0,
        loadError: '',
    }),

    getters: {
        /** Выбранный день. Пусто, пока не известно время сервера. */
        date(): string {
            return this.selected ?? useBroadcast().today ?? ''
        },
        day(): ScheduleDay | null {
            return this.days[this.date] ?? null
        },
        clips(): Clip[] {
            return this.day?.clips ?? []
        },
        /** Клипы выбранного дня вместе с заставкой между ними. */
        segments(): (Clip | Segment)[] {
            return this.day ? segments(this.clips, useBroadcast().dayLength, this.day.fillers) : []
        },
        isToday(): boolean {
            return this.date !== '' && this.date === useBroadcast().today
        },
        title(): string {
            const { today } = useBroadcast()

            return today && this.date ? dayName(this.date, today) : ''
        },
        clip(): Clip | null {
            return this.clips.find((clip) => clip.id === this.selectedClip) ?? null
        },
        /** Выбранная заставка. */
        gap(): Segment | null {
            if (this.selectedClip !== null || this.selectedGap === null) return null
            return this.segments.find((item) => item.kind === 'filler' && item.start === this.selectedGap) ?? null
        },
        /** Есть связь и права на расписание. */
        canWrite(): boolean {
            const rights = useConfig().permissions?.playlists

            return useBroadcast().online && (!rights || (rights.write && rights.update))
        },
        /** Правки разрешены, замок открыт, и сам день уже загружен. */
        canEdit(): boolean {
            return this.editHint === undefined
        },
        /** Почему расписание сейчас нельзя менять. `undefined` — можно. */
        editHint(): string | undefined {
            if (!useBroadcast().online) return TEXTS.disconnected
            if (!this.canWrite) return TEXTS.noRights
            if (usePultUi().timelineLocked) return TEXTS.locked
            return this.day ? undefined : 'Расписание не загружено'
        },
        /** Последний день, на который можно планировать. */
        lastDate(): string {
            const { today } = useBroadcast()

            return today ? shiftDay(today, HORIZON_DAYS - 1) : ''
        },
        canGoForward(): boolean {
            return this.date !== '' && this.date < this.lastDate
        },
        /** Есть правки, которых ещё нет на сервере. */
        unsaved: (state) => Object.values(state.days).some((day) => day.dirty || day.saving),
        canUndo: (state) => state.history.length > 0,
        /** Есть день, который не удалось записать. */
        saveFailed: (state) => Object.values(state.days).some((day) => day.error !== ''),
    },

    actions: {
        /** Вызывает только V2View при входе и смене канала. На том же канале несохранённые дни остаются. */
        open(channel: number) {
            if (channel === this.channel) {
                const unsaved = Object.entries(this.days).filter(([, day]) => day.dirty || day.saving)

                this.days = Object.fromEntries(unsaved)
                this.history = this.history.filter((step) => this.days[step.date])
                this.selected = this.selectedClip = this.selectedGap = null
                return
            }
            session++
            loads.clear()
            saves.clear()
            this.$reset()
            this.channel = channel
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
                    .then((playlist) => (own === session ? this.accept(playlist) : null))
                    .finally(() => own === session && loads.delete(date))

            loads.set(date, request)
            try {
                const day = await request

                if (own === session) this.loadError = ''
                return day
            } catch (error) {
                if (own === session) this.loadError = api.errorText(error)
                return null
            }
        },

        accept(playlist: DayPlaylist): ScheduleDay {
            const { date, program } = playlist
            const { storageRoot, dayLength } = useBroadcast()
            const clips = programToClips(program, storageRoot)

            this.days[date] = {
                date,
                clips,
                fillers: programToFillers(program, storageRoot, clips, dayLength),
                saved: snapshot(playlist),
                sent: null,
                channelName: playlist.channel || useConfig().channels[useConfig().i]?.name || '',
                dirty: false,
                saving: false,
                error: '',
            }
            return this.days[date]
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

                if (!loaded) throw new Error(this.loadError || 'расписание не загружено')
                return loaded
            }
            if (day.dirty || day.saving) return day
            const own = session
            const playlist = await api.getPlaylist(this.channel!, date)
            const untouched = own === session && this.days[date] === day && !day.dirty && !day.saving

            if (untouched && snapshot(playlist) !== day.saved) this.replaceDay(playlist)
            return this.days[date] ?? day
        },

        replaceDay(playlist: DayPlaylist) {
            this.accept(playlist)
            // Шаги отмены описывают прежнюю версию дня.
            this.history = this.history.filter((step) => step.date !== playlist.date)
        },

        select(date: string) {
            if (date > this.lastDate) return
            this.selected = date === useBroadcast().today ? null : date
            this.selectClip(null)
            void this.load(date)
        },
        selectClip(id: string | null) {
            this.selectedClip = id
            this.selectedGap = null
        },
        selectGap(start: number) {
            this.selectedClip = null
            this.selectedGap = start
        },
        shiftDay(days: number) {
            if (this.date) this.select(shiftDay(this.date, days))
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
        snappedSlotFor(wanted: number, duration: number, tolerance: number, ignoreId?: string) {
            return this.slotFor(snapStart(wanted, duration, this.clips, tolerance, ignoreId), duration, ignoreId)
        },

        /** Допустимая длина прямого эфира, ближайшая к `wanted`. */
        lengthFor(clip: Clip, wanted: number, day?: string) {
            const date = day ?? this.date
            return liveLength(clip, wanted, this.clipsOf(date), useBroadcast().dayLength)
        },

        /** Ставит ролик в выбранный день. Без `wanted` — на ближайшее свободное место. */
        add(media: ClipSource, wanted?: number): Clip | null {
            if (!this.checkEdit()) return null
            const start = this.slotFor(wanted ?? this.earliest(this.date), media.duration)

            if (media.duration <= 0) {
                usePultUi().say('Не удалось узнать длину ролика', true)
                return null
            }
            if (start === null) {
                usePultUi().say(`В этом дне нет свободных ${lengthText(media.duration)}`)
                return null
            }
            const clip = createClip(media, start)
            this.change([...this.clips, clip])
            this.selectClip(clip.id)
            return clip
        },

        /** Двигает ролик на ближайшее к `wanted` свободное место и возвращает, куда он встал. */
        move(id: string, wanted: number, day?: string): number | null {
            const date = day ?? this.date
            const clip = this.clipsOf(date).find((item) => item.id === id)
            if (!clip || !this.checkEdit(clip, date)) return null
            const start = this.slotFor(wanted, clip.duration, id, date)

            if (start !== null && start !== clip.start) this.patch({ ...clip, start }, date)
            return start
        },

        /** Меняет длину прямого эфира, до следующего ролика или конца дня. */
        resize(id: string, duration: number, day?: string) {
            const date = day ?? this.date
            const clip = this.clipsOf(date).find((item) => item.id === id)
            if (!clip || clip.kind !== 'live' || !this.checkEdit(clip, date)) return
            const length = this.lengthFor(clip, duration, date)

            if (length !== clip.duration) this.patch(resizeLive(clip, length), date)
        },

        /** Каким станет ролик, если его край поставить на `wanted`. */
        trimmed(clip: Clip, edge: ClipEdge, wanted: number, day?: string) {
            const date = day ?? this.date
            const from = this.earliest(date)

            return trimClip(clip, edge, wanted, this.clipsOf(date), { from, length: useBroadcast().dayLength })
        },
        snappedTrim(clip: Clip, edge: ClipEdge, wanted: number, tolerance: number) {
            return this.trimmed(clip, edge, snapEdge(wanted, this.clips, tolerance, clip.id))
        },
        /** Обрезает ролик с одного края или возвращает обрезанное. */
        trim(id: string, edge: ClipEdge, wanted: number, day?: string) {
            const date = day ?? this.date
            const clip = this.clipsOf(date).find((item) => item.id === id)
            if (!clip || clip.kind !== 'clip' || !this.checkEdit(clip, date)) return
            const next = this.trimmed(clip, edge, wanted, date)

            if (next.in !== clip.in || next.out !== clip.out) this.patch(next, date)
        },

        remove(id: string) {
            const clip = this.clips.find((item) => item.id === id)
            if (!clip || !this.checkEdit(clip)) return
            this.change(this.clips.filter((item) => item.id !== id))
            this.selectClip(null)
            usePultUi().say(clip.kind === 'live' ? 'Убрано, пойдёт заставка' : 'Убрано, вместо ролика пойдёт заставка')
        },

        undo() {
            const step = this.history.at(-1)
            if (!step || !this.checkEdit()) return
            const day = this.days[step.date]

            this.history.pop()
            if (!day) return
            const { today, position, dayLength } = useBroadcast()
            const from = this.earliest(step.date)
            const reached = step.date === today ? position! : step.date < today! ? dayLength : 0

            if (!canRevert(day.clips, step.clips, { position: reached, from })) {
                usePultUi().say('Отменить нельзя: это место уже вышло в эфир')
                return
            }
            this.select(step.date)
            // Идущую заставку отмена не меняет: для неё есть отдельная кнопка.
            const started = (filler: GapFiller) => filler.start < reached
            const fillers = [...day.fillers.filter(started), ...step.fillers.filter((filler) => !started(filler))]

            this.store(day, step.clips, fillers)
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

            if (now) this.store(day, day.clips, fillers)
            else this.change(day.clips, day.date, fillers)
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
        checkEdit(clip?: Clip, day?: string) {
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
            if (clip && this.isLocked(clip, date)) {
                const { today, position } = useBroadcast()
                const onAir = date === today && clip.start + clip.duration > position!

                ui.say(!onAir ? 'Уже прошло' : clip.kind === 'live' ? 'Это время уже идёт' : 'Эта запись в эфире')
                return false
            }
            return true
        },

        patch(clip: Clip, date: string) {
            const clips = this.clipsOf(date).map((item) => (item.id === clip.id ? clip : item))

            this.change(clips, date)
        },

        /** Любая правка дня: запоминает шаг для отмены и сразу сохраняет. */
        change(clips: Clip[], date?: string, fillers?: GapFiller[]) {
            const day = this.days[date ?? this.date]
            if (!day) return
            const step = { date: day.date, clips: day.clips, fillers: day.fillers }

            this.history = [...this.history, step].slice(-HISTORY_LIMIT)
            this.store(day, clips, fillers ?? day.fillers)
        },

        store(day: ScheduleDay, clips: Clip[], fillers: GapFiller[]) {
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
            void this.save(day.date)
        },

        /** Сохраняет правки дня. Правки, сделанные во время сохранения, уходят следующим кругом. */
        save(date: string): Promise<void> {
            const day = this.days[date]
            if (!day) return Promise.resolve()
            const running = saves.get(date)
            if (day.saving && running) return running
            const saving = this.write(day)

            saves.set(date, saving)
            return saving
        },

        async write(day: ScheduleDay) {
            const { date } = day
            const channel = this.channel!
            const own = session

            day.saving = true
            day.error = ''
            try {
                while (day.dirty && own === session) {
                    day.dirty = false
                    const foreign = await syncProgram(clipsToProgram(day.clips, day.fillers), day, {
                        read: () => api.getPlaylist(channel, date),
                        write: (program) =>
                            api.savePlaylist(channel, date, day.channelName, program).catch((error) => {
                                // 409 — на сервере уже ровно такой список.
                                if (!api.isStatus(error, 409)) throw error
                            }),
                    })
                    if (own !== session) return

                    if (foreign) {
                        this.replaceDay(foreign)
                        usePultUi().say(
                            'Расписание изменили в другом окне. Показана новая версия, повторите правку',
                            true,
                        )
                        return
                    }
                }
            } catch (error) {
                if (own !== session) return
                day.dirty = true
                day.error = api.errorText(error)
                usePultUi().fail('Расписание не сохранено', error)
            } finally {
                day.saving = false
            }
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
            const lists = [...Object.values(this.days), ...this.history]

            return lists.some(({ fillers }) => fillers.some((filler) => filler.source === source))
        },

        /** Все файлы, которые ещё могут понадобиться эфиру или отмене, по свежему расписанию с сервера. */
        async sourcesInUse(): Promise<Set<string>> {
            if (!(await this.flush())) throw new Error('правки расписания ещё не сохранены')
            for (const date of this.horizon()) {
                await this.reread(date)
                await pause()
            }
            const lists = [...Object.values(this.days), ...this.history]

            return new Set(lists.flatMap(({ clips, fillers }) => [...clips, ...fillers].map(({ source }) => source)))
        },

        /** Меняет путь во всех днях, где он стоит, и в отмене. Звать после переименования на сервере. */
        async renameSource(from: string, to: string) {
            const { today } = useBroadcast()

            try {
                for (const date of this.horizon()) {
                    if (this.days[date]) continue
                    if (!(await this.load(date))) throw new Error(this.loadError || 'расписание не загружено')
                    await pause()
                }
            } finally {
                this.history = this.history.map((step) => ({
                    ...step,
                    clips: renameSources(step.clips, from, to),
                    fillers: renameFillers(step.fillers, from, to),
                }))
                for (const day of Object.values(this.days)) {
                    if (![...day.clips, ...day.fillers].some((item) => isInside(item.source, from))) continue
                    day.clips = renameSources(day.clips, from, to)
                    day.fillers = renameFillers(day.fillers, from, to)
                    if (today && day.date < today) continue
                    day.dirty = true
                    await this.save(day.date)
                }
            }
        },

        /** Убирает удалённый файл или папку из отмены. Звать после удаления на сервере. */
        forgetSource(path: string) {
            this.history = forgetInHistory(this.history, path, (date) => ({
                clips: this.clipsOf(date),
                fillers: this.fillersOf(date),
            }))
        },
    },
})
