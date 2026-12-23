import { defineStore } from 'pinia'

import { hlsPreviewUrl } from '@/composables/hlsPreviewUrl'
import { broadcastPosition } from '@/composables/livePlaylistSchedule'
import { useAuth } from '@/stores/auth'
import { useConfig } from '@/stores/config'
import { type AirTrace, traceAir } from '../airTrace'
import * as api from '../api'
import { createServerClock } from '../clock'
import { fillerOnAir, isFrom } from '../filler'
import { shiftDay } from '../format'
import { DAY_SECONDS, displayName, type AirDays, neighboursAt, onAirNow, relativeSource, segments } from '../schedule'
import type { AudioLevel, BroadcastStatus, OnAir, SystemStats } from '../types'
import { useSchedule } from './schedule'
import { usePultUi } from './ui'

const TICK_MS = 250
const SYSTEM_MS = 5000
/** Поток шлёт данные четыре раза в секунду: пять секунд тишины — это обрыв. */
const SILENCE_MS = 5000
const RECONNECT_MS = 3000
const VOLUME_SEND_MS = 200
/** Пока сервер применяет новую громкость, в потоке ещё приходит старая. */
const VOLUME_HOLD_MS = 700
/** Сколько кнопки перехода закрыты после нажатия: двойной клик иначе перескочил бы через ролик. */
const JUMP_HOLD_MS = 600
/** Сколько ждём, пока поток состояния подтвердит команду. */
const CONFIRM_MS = 20_000
const CONFIRM_CHECK_MS = 200

const clock = createServerClock()
let closeStream: (() => void) | undefined
let timers: ReturnType<typeof setInterval>[] = []
let reconnectTimer: ReturnType<typeof setTimeout> | undefined
/** Меняется при каждом подключении, чтобы ответы прежнего канала не попали в новый. */
let session = 0
let openedAt = 0
let volumeTimer: ReturnType<typeof setTimeout> | undefined
let volumeHeldUntil = 0
let checkingFiller = false
/** Когда последний раз сверяли, что в эфире. */
let tracedAt = 0

/** Сервер не сообщает, с какой заставкой запущен эфир, поэтому прежнюю помнит браузер. */
const airFillerKey = (channel: number) => `pult-air-filler-${channel}`
/** Момент последней смены в эфире: после перезагрузки страницы его больше взять неоткуда. */
const traceKey = (channel: number) => `pult-air-trace-${channel}`
/** Громкость до выключения звука, сервер её не хранит. */
const loudKey = (channel: number) => `pult-volume-${channel}`

function readTrace(channel: number): AirTrace | null {
    try {
        return JSON.parse(localStorage.getItem(traceKey(channel)) ?? 'null')
    } catch {
        return null
    }
}

export const useBroadcast = defineStore('pult-broadcast', {
    state: () => ({
        channel: null as number | null,
        online: false,
        status: null as BroadcastStatus | null,
        /** Часы браузера в момент последнего тика. */
        now: Date.now(),
        lastMessageAt: null as number | null,
        clockOffset: null as number | null,
        system: null as SystemStats | null,
        /** Выполняется команда: кнопки эфира заблокированы. */
        busy: null as null | 'start' | 'stop' | 'next' | 'back' | 'reset',
        volume: null as number | null,
        /** Прежняя заставка, с которой эфир идёт до перезапуска. Пусто — в эфире та же, что в настройках. */
        airFiller: '',
        airTrace: null as AirTrace | null,
        /** Открыт выбор заставки. `needed` — без неё не запускается эфир. */
        fillerPicker: null as null | 'settings' | 'needed',
    }),

    getters: {
        /** Пока эфир не ответил ни разу — `null`. */
        running: (state) => state.status?.running ?? null,
        canControl: () => useAuth().role !== 'user',
        timezone: () => useConfig().timezone,
        /** Начало эфирного дня в секундах от полуночи. */
        dayStart: () => useConfig().playout.playlist?.startInSec ?? 0,
        dayLength: () => useConfig().playout.playlist?.lengthInSec || DAY_SECONDS,
        storageRoot: () => {
            const config = useConfig()

            return config.channels[config.i]?.storage ?? ''
        },
        /** Путь заставки от корня хранилища. */
        fillerSource(): string {
            return relativeSource(useConfig().playout.storage?.filler ?? '', this.storageRoot)
        },
        fillerName(): string {
            return this.fillerSource ? displayName(this.fillerSource) : ''
        },
        /** Заставки, без которых эфиру нельзя: из настроек и та, что крутится до перезапуска. */
        fillersInUse(): string[] {
            return [...new Set([this.fillerSource, this.airFiller])].filter(Boolean)
        },
        /** Адрес HLS-превью, пустая строка — превью у канала нет. */
        previewUrl(): string {
            const { channels, i, playoutSaved, playoutConfigChannel } = useConfig()
            const channel = channels[i]
            if (!channel || playoutConfigChannel !== channel.id) return ''
            const { output, outputs = [], processing } = playoutSaved
            const hls = [output, ...outputs].find((item) => item?.enabled && item.mode === 'hls')

            return hlsPreviewUrl(
                channel.id,
                channel.preview_url,
                window.location.origin,
                hls,
                processing?.vtt_enable,
                processing?.stream_copy,
            )
        },
        /** Сдвиг расписания в секундах: больше нуля — эфир идёт впереди расписания. */
        shift: (state) => (state.status?.running ? state.status.shift : 0),
        audio: (state): AudioLevel | null => (state.status?.running ? (state.status.audio ?? null) : null),
        /** Время сервера в миллисекундах, `null` — ещё неизвестно. */
        serverTime: (state) => (state.clockOffset === null ? null : state.now + state.clockOffset),
        /** Секунды от полуночи по часам канала, для показа. Без связи часы стоят. */
        clockSeconds(): number | null {
            const time = this.online ? this.serverTime : this.lastDataTime

            return time === null ? null : broadcastPosition(time, this.timezone, 0).elapsed
        },
        lastDataTime: (state) =>
            state.lastMessageAt === null || state.clockOffset === null ? null : state.lastMessageAt + state.clockOffset,
        /** Эфирный день и место в нём с учётом сдвига. */
        place(): { date: string; position: number } | null {
            if (this.serverTime === null) return null
            const { date, elapsed } = broadcastPosition(this.serverTime, this.timezone, this.dayStart, this.shift)

            return { date, position: Math.max(0, Math.min(elapsed, this.dayLength)) }
        },
        today(): string | null {
            return this.place?.date ?? null
        },
        position(): number | null {
            return this.place?.position ?? null
        },
        /** Место, куда эфир вернётся по команде `reset`: без сдвига расписания. */
        plannedPosition(): number | null {
            return this.position === null ? null : Math.max(0, this.position - this.shift)
        },
        /** Что в эфире, сколько прошло и осталось. `null` — эфир остановлен или данных ещё нет. */
        current(): OnAir | null {
            if (!this.status?.running || !this.place) return null
            const { date, position } = this.place

            return onAirNow(this.status, {
                clips: useSchedule().clipsOf(date),
                fillers: useSchedule().fillersOf(date),
                position,
                filler: this.airFiller || this.fillerSource,
                root: this.storageRoot,
                length: this.dayLength,
                days: this.airDays,
                since: this.airSince,
            })
        },
        /** Завтрашний день: заставка в эфире может тянуться через полночь. */
        airDays(): AirDays {
            const schedule = useSchedule()
            const { today } = this
            if (!today) return {}
            const tomorrow = shiftDay(today, 1)

            return { next: schedule.days[tomorrow] ? schedule.segmentsOf(tomorrow) : null }
        },
        /** Место, с которого в эфире то, что идёт сейчас. Вчера — с минусом. */
        airSince(): number | null {
            const since = this.airTrace?.since ?? null
            if (since === null || this.serverTime === null || this.position === null) return null

            return this.position - Math.max(0, this.serverTime - since) / 1000
        },
        /** Можно ли переключить эфир на отрезок до и после текущего. */
        neighbours(): { back: boolean; next: boolean } {
            if (!this.online || !this.canControl || !this.place || !this.status?.running || this.status.ingest) {
                return { back: false, next: false }
            }
            const { date, position } = this.place
            const schedule = useSchedule()

            return neighboursAt(segments(schedule.clipsOf(date), this.dayLength, schedule.fillersOf(date)), position)
        },
        canNext(): boolean {
            return this.neighbours.next
        },
        canBack(): boolean {
            return this.neighbours.back
        },
    },

    actions: {
        connect(channel: number) {
            this.disconnect()
            this.channel = channel
            this.airFiller = localStorage.getItem(airFillerKey(channel)) ?? ''
            this.airTrace = readTrace(channel)
            timers = [setInterval(() => this.tick(), TICK_MS), setInterval(() => void this.refreshSystem(), SYSTEM_MS)]
            void this.refreshSystem()
            void this.openStream()
        },

        disconnect() {
            session++
            closeStream?.()
            closeStream = undefined
            timers.forEach(clearInterval)
            timers = []
            clearTimeout(reconnectTimer)
            clearTimeout(volumeTimer)
            volumeTimer = undefined
            volumeHeldUntil = 0
            checkingFiller = false
            tracedAt = 0
            clock.reset()
            this.$reset()
        },

        async openStream() {
            const own = session

            openedAt = Date.now()
            try {
                const close = await api.openStatusStream(this.channel!, {
                    onStatus: (status) => own === session && this.receive(status),
                    onError: () => own === session && this.lost(),
                })
                if (own === session) closeStream = close
                else close()
            } catch {
                if (own === session) this.lost()
            }
        },

        receive(status: BroadcastStatus) {
            this.status = status
            this.online = true
            this.lastMessageAt = this.now = Date.now()
            this.noticeChange(status)
            if (status.running && status.volume !== undefined && Date.now() > volumeHeldUntil)
                this.volume = status.volume
            this.volume ??= useConfig().playout.audio?.volume ?? null
            if (!status.running) this.setAirFiller('')
            else void this.noticeFiller(status)
        },

        /** Запоминает, когда в эфире сменилось то, что идёт. */
        noticeChange(status: BroadcastStatus) {
            const { channel, serverTime } = this
            if (channel === null || serverTime === null || useConfig().playoutConfigChannel !== channel) return
            const trace = traceAir(this.airTrace, status, {
                time: serverTime,
                watched: this.now - tracedAt < SILENCE_MS,
                fillerOf: (source) => {
                    const path = relativeSource(source, this.storageRoot)

                    return this.fillersInUse.find((filler) => isFrom(path, filler)) ?? path
                },
            })

            tracedAt = this.now
            if (trace === this.airTrace) return
            this.airTrace = trace
            localStorage.setItem(traceKey(channel), JSON.stringify(trace))
        },

        setAirFiller(path: string) {
            if (this.airFiller === path || this.channel === null) return
            this.airFiller = path
            if (path) localStorage.setItem(airFillerKey(this.channel), path)
            else localStorage.removeItem(airFillerKey(this.channel))
        },

        /** Настройку сменили. Пока эфир идёт, он крутит ту заставку, с которой запущен. */
        fillerChanged(from: string, to: string) {
            if (!this.running || from === to) return
            if (this.airFiller === to) this.setAirFiller('')
            else if (!this.airFiller) this.setAirFiller(from)
        },

        /** Сверяет заставку в эфире с настройками: их могли сменить, а эфир перезапустить в другом окне. */
        async noticeFiller(status: BroadcastStatus) {
            const { days } = useSchedule()
            const { playoutConfigChannel } = useConfig()
            if (checkingFiller || !this.place || playoutConfigChannel !== this.channel) return
            const day = days[this.place.date]
            const source = day ? fillerOnAir(status, day.clips, this.place.position, this.storageRoot) : ''

            if (!source) return
            if (isFrom(source, this.fillerSource)) return this.setAirFiller('')
            if (isFrom(source, this.airFiller)) return
            const own = session

            checkingFiller = true
            // Без свежих настроек считаем заставку прежней: так её файл хотя бы не удалят.
            await this.refreshFiller().catch(() => undefined)
            if (own !== session) return
            checkingFiller = false
            this.setAirFiller(isFrom(source, this.fillerSource) ? '' : source)
        },

        /** Перечитывает заставку из настроек. Не вышло — бросает ошибку. */
        async refreshFiller() {
            const own = session
            const { filler } = (await api.getConfig(this.channel!)).storage
            if (own !== session) return
            const before = this.fillerSource

            useConfig().playout.storage.filler = filler
            this.fillerChanged(before, this.fillerSource)
        },

        lost() {
            this.online = false
            closeStream?.()
            closeStream = undefined
            clearTimeout(reconnectTimer)
            reconnectTimer = setTimeout(() => void this.openStream(), RECONNECT_MS)
        },

        tick() {
            this.now = Date.now()
            if (closeStream && this.now - Math.max(this.lastMessageAt ?? 0, openedAt) > SILENCE_MS) this.lost()
        },

        async refreshSystem() {
            const own = session

            try {
                const { stats, clock: sample } = await api.getSystem(this.channel!)
                if (own !== session) return
                this.system = stats
                if (sample) clock.observe(sample)
                this.clockOffset = clock.offset()
            } catch {
                // О потере связи сообщает поток состояния, здесь достаточно не показывать старые цифры.
                if (own === session) this.system = null
            }
        },

        async run(command: NonNullable<typeof this.busy>, what: string, task: (channel: number) => Promise<unknown>) {
            if (this.busy || this.channel === null) return false
            const own = session

            this.busy = command
            try {
                await task(this.channel)
                return true
            } catch (error) {
                usePultUi().fail(what, error)
                return false
            } finally {
                if (own === session) this.busy = null
            }
        },

        /** Файл заставки на месте. Настройку читаем заново: её могли сменить в другом окне. */
        async hasFiller(channel: number) {
            await this.refreshFiller()
            const path = this.fillerSource

            if (!path) return false
            try {
                await api.getPreviewUrl(channel, path)
                return true
            } catch (error) {
                if (!api.isStatus(error, 404)) throw error
            }
            // Заставкой может быть и папка с роликами.
            const folder = path.split('/').slice(0, -1).join('/')
            const { folders } = await api.browse(channel, folder)

            return folders.some((item) => item.path === path) && (await api.browse(channel, path)).files.length > 0
        },

        /** Команда эфиру. Ждёт, пока поток состояния её подтвердит, иначе кнопка успела бы показать старое. */
        async process(channel: number, command: 'start' | 'stop' | 'restart') {
            const own = session
            const running = command !== 'stop'

            try {
                await api.setProcess(channel, command)
            } catch (error) {
                if (api.isStatus(error, 409)) throw new Error('он уже запускается или останавливается')
                throw error
            }
            const sentAt = Date.now()
            while (own === session && Date.now() - sentAt < CONFIRM_MS) {
                if ((this.lastMessageAt ?? 0) > sentAt && this.running === running) return
                await new Promise((resolve) => setTimeout(resolve, CONFIRM_CHECK_MS))
            }
            if (own === session) throw new Error('сервер не подтвердил команду, посмотрите журнал')
        },

        /** Без заставки не запускает, а открывает её выбор. */
        start() {
            return this.run('start', 'Эфир не запущен', async (channel) => {
                if (await this.hasFiller(channel)) await this.process(channel, 'start')
                else this.fillerPicker = 'needed'
            })
        },
        /** Останавливает эфир на всех подключениях. Вопрос «точно?» задаёт панель. */
        stop() {
            return this.run('stop', 'Эфир не остановлен', (channel) => this.process(channel, 'stop'))
        },
        restart() {
            return this.run('start', 'Эфир не перезапущен', async (channel) => {
                await this.process(channel, 'restart')
                this.setAirFiller('')
            })
        },
        jump(control: 'next' | 'back' | 'reset') {
            return this.run(control, 'Не удалось переключить', async (channel) => {
                const { reason } = await api.navigate(channel, control)

                if (reason === 'live_ingest_active') throw new Error('идёт прямой эфир')
                if (reason) throw new Error('подходящего ролика нет')
                await new Promise((resolve) => setTimeout(resolve, JUMP_HOLD_MS))
            })
        },
        next() {
            return this.jump('next')
        },
        back() {
            return this.jump('back')
        },
        /** Возвращает эфир к расписанию, сдвиг становится нулевым. */
        reset() {
            return this.jump('reset')
        },

        /** Громкость эфира, 1 — без изменений, максимум 1.5. Можно звать на каждое движение ползунка. */
        setVolume(volume: number) {
            this.volume = Math.min(1.5, Math.max(0, volume))
            volumeHeldUntil = Infinity
            volumeTimer ??= setTimeout(() => void this.sendVolume(), VOLUME_SEND_MS)
        },
        /** Запоминает громкость, чтобы вернуть её после выключения звука. */
        rememberVolume() {
            if (this.volume && this.channel !== null) localStorage.setItem(loudKey(this.channel), String(this.volume))
        },
        /** Выключает звук эфира или возвращает прежнюю громкость. */
        toggleSound() {
            if (this.channel === null) return
            if (this.volume !== 0) {
                this.rememberVolume()
                this.setVolume(0)
                return
            }
            this.setVolume(Number(localStorage.getItem(loudKey(this.channel))) || 1)
            localStorage.removeItem(loudKey(this.channel))
        },
        async sendVolume() {
            const own = session
            const volume = this.volume!

            try {
                await api.setVolume(this.channel!, volume)
                // Из настроек громкость берут, пока эфир стоит и сервер её не присылает.
                const { audio } = useConfig().playout
                if (own === session && audio) audio.volume = volume
            } catch (error) {
                if (own === session) usePultUi().fail('Громкость не изменена', error)
            }
            if (own !== session) return
            volumeTimer = undefined
            // Пока запрос шёл, ползунок двинули дальше.
            if (this.volume !== volume) this.setVolume(this.volume!)
            else volumeHeldUntil = Date.now() + VOLUME_HOLD_MS
        },

        /** Меняет заставку. `true` — нужен перезапуск эфира, `null` — не сохранилось. */
        async setFiller(path: string): Promise<boolean | null> {
            const own = session

            try {
                const { requires_restart } = await api.changeConfig(this.channel!, (config) => ({
                    ...config,
                    storage: { ...config.storage, filler: path },
                }))

                if (own !== session) return null
                const before = this.fillerSource

                useConfig().playout.storage.filler = path
                if (requires_restart) this.fillerChanged(before, path)
                else this.setAirFiller('')
                return this.airFiller !== ''
            } catch (error) {
                usePultUi().fail('Заставка не изменена', error)
                return null
            }
        },
    },
})
