import { computed, type ComputedRef, shallowReactive, watch } from 'vue'

import { getStrip, getStripPicture } from './api'
import { isInside } from './schedule'
import { useBroadcast } from './stores/broadcast'
import { useMedia } from './stores/media'
import type { StripInfo } from './strip'

/** Сервер принимает не больше 16 запросов в секунду на всю страницу, ленты не должны занять их все. */
const PAUSE_MS = 150
/** Сервер собирает одну ленту за раз, обычно за несколько секунд. */
const PENDING_MS = 1500
const OFFLINE_MS = 15_000
const FAILED_MS = 10 * 60_000

export interface Strip extends StripInfo {
    picture: HTMLImageElement
}

interface StripRequest {
    key: string
    channel: number
    path: string
    /** Длина файла из «Медиа». Сменилась — под тем же именем лежит другой ролик. */
    duration?: number
}

interface Job extends StripRequest {
    /** Сколько мест на экране ждут ленту. */
    users: number
    /** Скольким из них уже нужна сама картинка. */
    viewers: number
    info?: StripInfo
    loading: boolean
    /** Раньше этого времени сервер не спрашиваем. */
    askAt: number
}

/** Ленты с загруженной картинкой. */
const strips = shallowReactive(new Map<string, Strip>())
const jobs = new Map<string, Job>()
let asking = false
let timer: ReturnType<typeof setTimeout> | undefined

const isCurrent = (job: Job) => jobs.get(job.key) === job
const postpone = (job: Job, delay: number) => void (job.askAt = Date.now() + delay)

/** Спрашивает о лентах по одной, пока есть кому их показать. Первыми идут те, на которые смотрят. */
async function ask() {
    if (asking) return
    asking = true
    clearTimeout(timer)
    for (;;) {
        const wanted = [...jobs.values()].filter((job) => job.users > 0 && !job.info)
        const due = wanted.filter((job) => job.askAt <= Date.now())
        const job = due.find(({ viewers }) => viewers > 0) ?? due[0]

        if (!job) {
            const next = Math.min(...wanted.map(({ askAt }) => askAt))
            if (wanted.length) timer = setTimeout(() => void ask(), Math.max(0, next - Date.now()))
            break
        }
        await askOne(job)
        await new Promise((resolve) => setTimeout(resolve, PAUSE_MS))
    }
    asking = false
}

async function askOne(job: Job) {
    try {
        const answer = await getStrip(job.channel, job.path)

        if (answer.state === 'ready') job.info = answer
        else postpone(job, answer.state === 'pending' ? PENDING_MS : FAILED_MS)
        void loadPicture(job)
    } catch {
        // Без ленты остаются обложка и время, поэтому об ошибке не сообщаем.
        postpone(job, OFFLINE_MS)
    }
}

async function loadPicture(job: Job) {
    if (!job.info || !job.viewers || job.loading || strips.has(job.key)) return
    let url = ''

    job.loading = true
    try {
        url = URL.createObjectURL(await getStripPicture(job.channel, job.path, job.info.version))
        const picture = new Image()

        picture.src = url
        await picture.decode()
        if (isCurrent(job)) strips.set(job.key, { ...job.info, picture })
    } catch {
        // Файл могли заменить: описание запрашиваем заново.
        job.info = undefined
        postpone(job, OFFLINE_MS)
        void ask()
    } finally {
        URL.revokeObjectURL(url)
        job.loading = false
    }
}

function jobFor(wanted: StripRequest) {
    let job = jobs.get(wanted.key)

    if (job && wanted.duration !== undefined) {
        job.duration ??= wanted.duration
        if (job.duration !== wanted.duration) job = undefined
    }
    if (!job) {
        job = { ...wanted, users: 0, viewers: 0, loading: false, askAt: 0 }
        jobs.set(wanted.key, job)
        strips.delete(wanted.key)
    }
    return job
}

/** Просит ленту и возвращает функцию «больше не нужна». */
function request(wanted: StripRequest, needsPicture: boolean) {
    const job = jobFor(wanted)

    job.users++
    if (needsPicture) job.viewers++
    void loadPicture(job)
    void ask()
    return () => {
        job.users--
        if (needsPicture) job.viewers--
    }
}

/** Файл или папку удалили, перенесли или заменили. */
export function forgetStrips(channel: number, path: string) {
    for (const [key, job] of jobs) {
        if (job.channel !== channel || !isInside(job.path, path)) continue
        jobs.delete(key)
        strips.delete(key)
    }
}

/**
 * Лента ролика по пути от корня хранилища. Пока `needsPicture` ложно, сервер её только готовит.
 * `undefined` — ленты ещё нет или собрать её не вышло.
 */
export function useStrip(source: () => string, needsPicture: () => boolean): ComputedRef<Strip | undefined> {
    const broadcast = useBroadcast()
    const media = useMedia()
    const wanted = computed<StripRequest | null>(() => {
        const path = source()
        const { channel } = broadcast

        if (!path || channel === null) return null
        const folder = path.split('/').slice(0, -1).join('/')
        const duration = media.folders[folder]?.files.find((file) => file.path === path)?.duration

        return { key: `${channel}/${path}`, channel, path, duration }
    })

    watch(
        [wanted, needsPicture] as const,
        ([next, picture], _, onCleanup) => next && onCleanup(request(next, picture)),
        { immediate: true },
    )
    return computed(() => (wanted.value ? strips.get(wanted.value.key) : undefined))
}
