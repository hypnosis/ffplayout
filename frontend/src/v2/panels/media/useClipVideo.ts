import { useEventListener, useLocalStorage } from '@vueuse/core'
import { onBeforeUnmount, readonly, ref, type ShallowRef } from 'vue'

import * as api from '../../api'
import { parentPath } from '../../media'
import { useMedia } from '../../stores/media'
import { TEXTS } from '../../texts'

/** Ссылка живёт 15 минут, запас нужен на сам просмотр. */
const REUSE_LINK_MS = 10 * 60_000
/** Ошибка на ссылке старше минуты — скорее всего срок, а не сам ролик. */
const FRESH_LINK_MS = 60_000
/** Каждая перемотка — новый запрос файла. */
const SEEK_GAP_MS = 250

const links = new Map<string, { url: string; at: number }>()

/** Звук роликов общий для маленького плеера и окна. К звуку эфира и его превью не относится. */
export const clipMuted = useLocalStorage('pult-clip-muted', false)

async function linkTo(channel: number, path: string) {
    const key = `${channel}/${path}`
    const known = links.get(key)
    if (known && Date.now() - known.at < REUSE_LINK_MS) return known

    const link = { url: await api.getPreviewUrl(channel, path), at: Date.now() }
    links.set(key, link)
    return link
}

/** Показывает ролик из хранилища в `video`: ссылка, перемотка, ошибки. Сам ничего не запускает. */
export function useClipVideo(video: Readonly<ShallowRef<HTMLVideoElement | null>>, path: () => string) {
    const media = useMedia()
    const loading = ref(true)
    /** Ролик открыт, но нужное место ещё не пришло. */
    const buffering = ref(false)
    /** На экране кадр, который соответствует `time`. */
    const settled = ref(false)
    const error = ref('')
    const playing = ref(false)
    const time = ref(0)
    /** Меняется с каждым открытием: ответ для прежнего ролика не должен попасть в новый. */
    let turn = 0
    let linkedAt = 0
    /** Играть, как только придёт ссылка. */
    let playNext = false
    let wanted: number | null = null
    let gap: ReturnType<typeof setTimeout> | undefined

    /** Без этого браузер продолжил бы качать файл. */
    function unload() {
        turn++
        wanted = null
        playing.value = buffering.value = settled.value = false
        video.value?.pause()
        video.value?.removeAttribute('src')
        video.value?.load()
    }

    function fail(reason: unknown) {
        loading.value = false
        if (api.isStatus(reason, 404)) {
            error.value = TEXTS.noFile
            void media.load(parentPath(path()))
        } else error.value = api.errorText(reason)
    }

    async function open(from = 0, play = false) {
        unload()
        const own = turn

        loading.value = true
        error.value = ''
        time.value = wanted = from
        playNext = play
        try {
            const link = await linkTo(media.channel!, path())
            if (own !== turn || !video.value) return
            linkedAt = link.at
            video.value.src = link.url
            applySeek()
            if (playNext) start()
        } catch (reason) {
            if (own === turn) fail(reason)
        }
    }

    function start() {
        // Браузер может не разрешить звук без нажатия, тогда ролик остаётся на паузе.
        void video.value?.play().catch(() => undefined)
    }

    function toggle() {
        const element = video.value

        if (error.value) void open(time.value, true)
        else if (!element?.hasAttribute('src')) playNext = !playNext
        else if (element.paused) start()
        else element.pause()
    }

    function pause() {
        playNext = false
        video.value?.pause()
    }

    /** Перемоток может прийти больше, чем успевает браузер: выполняется последняя. */
    function seek(seconds: number) {
        time.value = wanted = seconds
        settled.value = false
        applySeek()
    }

    function applySeek() {
        const element = video.value
        if (wanted === null || gap || !element?.hasAttribute('src') || element.seeking) return

        element.currentTime = wanted
        wanted = null
        gap = setTimeout(() => {
            gap = undefined
            applySeek()
        }, SEEK_GAP_MS)
    }

    const isSettled = () =>
        wanted === null &&
        video.value?.seeking === false &&
        video.value.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA

    function settle() {
        const own = turn

        // Событие приходит раньше, чем новый кадр попадает на экран.
        requestAnimationFrame(() =>
            requestAnimationFrame(() => {
                if (own === turn && isSettled()) settled.value = true
            }),
        )
    }

    async function onError() {
        const element = video.value
        if (!element?.hasAttribute('src')) return
        links.delete(`${media.channel}/${path()}`)
        if (Date.now() - linkedAt > FRESH_LINK_MS) return open(time.value, playing.value)
        const own = turn
        const broken = element.error?.code !== MediaError.MEDIA_ERR_NETWORK

        try {
            // Само видео причину не называет, а запрос ссылки скажет, на месте ли файл и есть ли связь.
            await linkTo(media.channel!, path())
            if (own === turn)
                fail(new Error(broken ? 'Браузер не может показать этот ролик' : 'Загрузка ролика прервалась'))
        } catch (reason) {
            if (own === turn) fail(reason)
        }
    }

    useEventListener(video, 'error', onError)
    useEventListener(video, 'loadedmetadata', () => (loading.value = false))
    useEventListener(video, 'seeked', applySeek)
    useEventListener(video, ['seeking', 'waiting'], () => (buffering.value = true))
    useEventListener(video, ['seeked', 'canplay', 'playing', 'emptied', 'error'], () => (buffering.value = false))
    useEventListener(video, ['loadeddata', 'seeked', 'canplay', 'playing'], settle)
    useEventListener(video, 'timeupdate', () => {
        if (wanted === null && video.value) time.value = video.value.currentTime
    })
    useEventListener(video, ['play', 'pause'], () => (playing.value = video.value?.paused === false))
    onBeforeUnmount(() => {
        unload()
        clearTimeout(gap)
    })

    return {
        loading: readonly(loading),
        buffering: readonly(buffering),
        settled: readonly(settled),
        error: readonly(error),
        playing: readonly(playing),
        time: readonly(time),
        open,
        unload,
        seek,
        toggle,
        pause,
    }
}
