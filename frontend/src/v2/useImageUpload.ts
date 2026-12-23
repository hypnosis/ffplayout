import { computed, onBeforeUnmount, ref } from 'vue'

import * as api from './api'
import { freeImageName, imageProblem, withoutExtension } from './media'
import { toJpeg, withPicture } from './picture'
import { useBroadcast } from './stores/broadcast'
import type { ClipSource } from './types'

const MAX_WIDTH = 1920
const MAX_HEIGHT = 1080
const PROGRESS_MS = 250

/**
 * Перерисовывает картинку в JPG не больше кадра эфира. Сервер не поворачивает фото с телефона и не открывает
 * анимированный WebP, а браузер делает и то и другое. Недостающие поля по краям сервер добавит сам.
 */
async function toFrame(file: File): Promise<Blob> {
    const url = URL.createObjectURL(file)

    try {
        return await withPicture(url, true, (picture, width, height) => {
            const scale = Math.min(1, MAX_WIDTH / width, MAX_HEIGHT / height)
            const [w, h] = [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))]

            return toJpeg(
                w,
                h,
                (canvas) => {
                    canvas.fillRect(0, 0, w, h)
                    canvas.drawImage(picture, 0, 0, w, h)
                },
                0.92,
            )
        })
    } finally {
        URL.revokeObjectURL(url)
    }
}

/** Загрузка своей картинки в корень «Медиа». Закрыли окно — загрузка отменяется. */
export function useImageUpload() {
    const name = ref('')
    const progress = ref(0)
    const problem = ref('')
    const uploading = computed(() => name.value !== '')
    let active: api.Upload | undefined
    let cancelled = false

    async function upload(file: File): Promise<ClipSource | null> {
        if (uploading.value) return null
        problem.value = imageProblem(file)
        if (problem.value) return null
        const { channel } = useBroadcast()
        let timer: ReturnType<typeof setInterval> | undefined

        cancelled = false
        progress.value = 0
        name.value = file.name
        try {
            const image = await toFrame(file)
            const source = freeImageName(file.name, await api.listFileNames(channel!, ''))

            if (cancelled) return null
            active = api.uploadFile(channel!, '', new File([image], source, { type: image.type }))
            timer = setInterval(() => (progress.value = active?.progress() ?? 0), PROGRESS_MS)
            await active.done
            return cancelled ? null : { source, name: withoutExtension(source), duration: 0, kind: 'clip' }
        } catch (error) {
            if (!cancelled) problem.value = `«${file.name}» не загружена: ${api.errorText(error)}`
            return null
        } finally {
            clearInterval(timer)
            active = undefined
            name.value = ''
        }
    }

    function cancel() {
        cancelled = true
        active?.cancel()
    }

    onBeforeUnmount(cancel)
    return { name, progress, problem, uploading, upload, cancel }
}
