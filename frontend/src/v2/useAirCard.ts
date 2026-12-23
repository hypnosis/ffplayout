import { computed, onScopeDispose, type Ref, ref, watch } from 'vue'

import { useConfig } from '@/stores/config'
import { readCard, saveCard } from './airCard'
import { getPreviewUrl, isStatus } from './api'
import { isImage } from './gapFiller'
import { toJpeg, withPicture } from './picture'
import { useBroadcast } from './stores/broadcast'

const MAX_WIDTH = 1280
const RETRY_MS = 15_000
const MAX_ATTEMPTS = 3

async function loadCard(channel: number, path: string): Promise<Blob> {
    const url = await getPreviewUrl(channel, path)

    if (isImage(path)) {
        const response = await fetch(url)

        if (!response.ok) throw new Error('заставка не открылась')
        return response.blob()
    }
    return withPicture(url, false, (picture, width, height) => {
        const scale = Math.min(1, MAX_WIDTH / width)

        return toJpeg(
            Math.round(width * scale),
            Math.round(height * scale),
            (canvas) => canvas.drawImage(picture, 0, 0, canvas.canvas.width, canvas.canvas.height),
            0.9,
        )
    })
}

/** Картинка общей заставки, готовая к показу без связи. Пустая строка — её ещё нет. */
export function useAirCard(): Ref<string> {
    const broadcast = useBroadcast()
    const config = useConfig()
    const image = ref('')
    /** Заставка, которую в этот раз уже взяли с сервера. */
    let fresh = ''
    const wanted = computed(() => {
        const { channel, fillerSource } = broadcast

        // Пока канал переключается, настройки ещё от прежнего.
        return channel !== null && config.playoutConfigChannel === channel ? { channel, path: fillerSource } : null
    })
    const key = computed(() => (wanted.value?.path ? `${wanted.value.channel}/${wanted.value.path}` : ''))

    function show(card?: Blob) {
        URL.revokeObjectURL(image.value)
        image.value = card ? URL.createObjectURL(card) : ''
    }

    watch(
        key,
        (_, __, onCleanup) => {
            let own = true

            onCleanup(() => (own = false))
            fresh = ''
            show()
            if (!key.value) return
            const { channel, path } = wanted.value!

            void readCard(channel, path).then((card) => own && card && !image.value && show(card))
        },
        { immediate: true },
    )
    watch(
        [key, () => broadcast.online],
        ([next, online], _, onCleanup) => {
            if (!next || !online || fresh === next) return
            const { channel, path } = wanted.value!
            let own = true
            let attempts = 0
            let timer: ReturnType<typeof setTimeout> | undefined

            onCleanup(() => {
                own = false
                clearTimeout(timer)
            })
            const load = async () => {
                attempts++
                try {
                    const card = await loadCard(channel, path)

                    if (!own) return
                    fresh = next
                    show(card)
                    await saveCard(channel, path, card)
                } catch (error) {
                    if (own && !isStatus(error, 404) && attempts < MAX_ATTEMPTS) timer = setTimeout(load, RETRY_MS)
                }
            }

            void load()
        },
        { immediate: true },
    )
    onScopeDispose(() => show())
    return image
}
