import { computed, reactive, type Ref, watch } from 'vue'

import { getPreviewUrl, isStatus } from './api'
import { isImage } from './gapFiller'
import { PictureTimeout, toJpeg, withPicture } from './picture'
import { isInside, isLive } from './schedule'
import { useBroadcast } from './stores/broadcast'
import { useMedia } from './stores/media'

const MAX_LOADING = 2
const FRAME_WIDTH = 320
/** Сервер принимает не больше 16 запросов в секунду на всю страницу, кадры не должны занять их все. */
const PAUSE_MS = 600
const RETRY_MS = 15_000
const MAX_ATTEMPTS = 3

interface FrameRequest {
    key: string
    channel: number
    path: string
    /** Длина файла из «Медиа». Сменилась — под тем же именем лежит другой ролик. */
    duration?: number
}

interface Job extends FrameRequest {
    /** Сколько мест на экране ждут кадр. */
    users: number
    state: 'waiting' | 'loading' | 'done' | 'failed'
    attempts: number
}

const images = reactive(new Map<string, string>())
const jobs = new Map<string, Job>()
const queue: Job[] = []
let loading = 0

async function captureFrame(url: string, path: string): Promise<string> {
    const image = await withPicture(url, isImage(path), (picture, width, height) =>
        toJpeg(FRAME_WIDTH, Math.round((FRAME_WIDTH * height) / width) || 1, (canvas) =>
            canvas.drawImage(picture, 0, 0, canvas.canvas.width, canvas.canvas.height),
        ),
    )

    return URL.createObjectURL(image)
}

function enqueue(job: Job) {
    job.state = 'waiting'
    queue.push(job)
    pump()
}

function pump() {
    while (loading < MAX_LOADING) {
        const job = queue.shift()

        if (!job) return
        // Пока кадр ждал очереди, строку убрали с экрана.
        if (job.users === 0) {
            if (jobs.get(job.key) === job) jobs.delete(job.key)
            continue
        }
        loading++
        void load(job).finally(() =>
            setTimeout(() => {
                loading--
                pump()
            }, PAUSE_MS),
        )
    }
}

async function load(job: Job) {
    job.state = 'loading'
    job.attempts++
    try {
        const image = await captureFrame(await getPreviewUrl(job.channel, job.path), job.path)

        if (jobs.get(job.key) !== job) return URL.revokeObjectURL(image)
        images.set(job.key, image)
        job.state = 'done'
    } catch (error) {
        const temporary = error instanceof PictureTimeout || error instanceof TypeError || isStatus(error, 429)

        job.state = 'failed'
        if (!temporary) return
        if (job.attempts < MAX_ATTEMPTS) setTimeout(() => jobs.get(job.key) === job && enqueue(job), RETRY_MS)
        else if (jobs.get(job.key) === job) jobs.delete(job.key)
    }
}

/** Просит кадр и возвращает функцию «больше не нужен». */
function request(wanted: FrameRequest) {
    let job = jobs.get(wanted.key)

    if (job && wanted.duration !== undefined) {
        job.duration ??= wanted.duration
        if (job.duration !== wanted.duration) job = undefined
    }
    if (!job) {
        job = { ...wanted, users: 1, state: 'waiting', attempts: 0 }
        jobs.set(wanted.key, job)
        images.delete(wanted.key)
        enqueue(job)
    } else job.users++

    const own = job
    return () => void own.users--
}

/** Файл или папку удалили, перенесли или заменили. */
export function forgetFrames(channel: number, path: string) {
    for (const [key, job] of jobs) {
        if (job.channel !== channel || !isInside(job.path, path)) continue
        const image = images.get(key)

        jobs.delete(key)
        images.delete(key)
        if (image) URL.revokeObjectURL(image)
    }
}

/** Кадр ролика по пути от корня хранилища. Пустая строка — кадра ещё нет, взять не вышло или это не файл. */
export function useFrame(source: () => string): Ref<string> {
    const broadcast = useBroadcast()
    const media = useMedia()
    const wanted = computed<FrameRequest | null>(() => {
        const path = source()
        const { channel } = broadcast

        if (!path || channel === null || isLive(path)) return null
        const folder = path.split('/').slice(0, -1).join('/')
        const duration = media.folders[folder]?.files.find((file) => file.path === path)?.duration

        return { key: `${channel}/${path}`, channel, path, duration }
    })

    watch(wanted, (next, _, onCleanup) => next && onCleanup(request(next)), { immediate: true })
    return computed(() => (wanted.value && images.get(wanted.value.key)) || '')
}
