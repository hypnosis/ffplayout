import { defineStore } from 'pinia'

import * as api from '../api'
import { cardFolder, cardName, cardPath, cardTime, isImage } from '../gapFiller'
import { baseName, parentPath } from '../media'
import { toJpeg, withPicture } from '../picture'
import { relativeSource } from '../schedule'
import type { ClipSource } from '../types'
import { useBroadcast } from './broadcast'
import { useSchedule } from './schedule'

const WIDTH = 1920
const HEIGHT = 1080
const DIM = 0.62
const MAX_FONT = 190
/** Столько картинка должна быть лишней до удаления: её могли загрузить в другой вкладке и ещё не записать в расписание. */
const UNUSED_MS = 5 * 60_000
const TEXT_WIDTH = WIDTH * 0.86

function paint(canvas: CanvasRenderingContext2D, text: string, picture?: [CanvasImageSource, number, number]) {
    canvas.fillStyle = '#101820'
    canvas.fillRect(0, 0, WIDTH, HEIGHT)
    if (picture) {
        const [source, width, height] = picture
        const scale = Math.max(WIDTH / width, HEIGHT / height)

        canvas.drawImage(
            source,
            (WIDTH - width * scale) / 2,
            (HEIGHT - height * scale) / 2,
            width * scale,
            height * scale,
        )
        canvas.fillStyle = `rgba(0, 0, 0, ${DIM})`
        canvas.fillRect(0, 0, WIDTH, HEIGHT)
    }
    const font = (size: number) => `700 ${size}px system-ui, -apple-system, "Segoe UI", sans-serif`

    canvas.font = font(MAX_FONT)
    canvas.font = font(Math.min(MAX_FONT, (MAX_FONT * TEXT_WIDTH) / canvas.measureText(text).width))
    canvas.fillStyle = '#fff'
    canvas.textAlign = 'center'
    canvas.textBaseline = 'middle'
    canvas.fillText(text, WIDTH / 2, HEIGHT / 2)
}

/** Картинки «Начало в 22:00»: рисует в браузере, хранит на сервере, убирает ненужные. */
export const useStartCards = defineStore('pult-start-cards', {
    state: () => ({
        /** Время, для которого картинка сейчас готовится. */
        drawing: '',
        tidying: false,
        /** С какого времени картинка нигде не стоит. */
        unusedSince: {} as Record<string, number>,
    }),
    actions: {
        /** Готовая картинка для этого времени. */
        async prepare(time: string): Promise<ClipSource> {
            const { channel, fillerSource } = useBroadcast()
            const source = cardPath(channel!, time, fillerSource)

            await this.ensure(source)
            return { source, name: cardName(time), duration: 0, kind: 'clip' }
        },

        /** Рисует и загружает картинку, если её ещё нет на сервере. */
        async ensure(source: string) {
            const channel = useBroadcast().channel!
            const folder = parentPath(source)
            const time = cardTime(source)
            const fileName = baseName(source)

            this.drawing = time
            try {
                await api.createFolder(channel, folder)
                if ((await api.listFileNames(channel, folder)).includes(fileName)) return
                const image = await this.draw(time)

                await api.uploadFile(channel, folder, new File([image], fileName, { type: image.type })).done
            } finally {
                this.drawing = ''
            }
        },

        /** Надпись поверх кадра общей заставки. Кадр не открылся — на тёмном фоне. */
        async draw(time: string): Promise<Blob> {
            const { channel, fillerSource } = useBroadcast()
            const text = cardName(time)

            try {
                return await withPicture(
                    await api.getPreviewUrl(channel!, fillerSource),
                    isImage(fillerSource),
                    (picture, width, height) =>
                        toJpeg(WIDTH, HEIGHT, (canvas) => paint(canvas, text, [picture, width, height]), 0.9),
                )
            } catch {
                return toJpeg(WIDTH, HEIGHT, (canvas) => paint(canvas, text), 0.9)
            }
        },

        /**
         * Удаляет картинки канала, которых давно нет ни в одном дне расписания, ни в отмене, ни в эфире. Возвращает `true`, если
         * ещё есть что убрать позже.
         */
        async tidy(): Promise<boolean> {
            const broadcast = useBroadcast()
            const { channel } = broadcast
            // Неотправленные правки спросили бы, какую версию дня оставить, а человек этого не ждёт.
            if (this.tidying || channel === null || this.drawing || useSchedule().unsaved) return true

            this.tidying = true
            try {
                const folder = cardFolder(channel)
                const names = await api.listFileNames(channel, folder)
                const cards = names.map((name) => `${folder}/${name}`).filter(cardTime)
                if (!cards.length) return false
                const used = await useSchedule().sourcesInUse()
                if (broadcast.channel !== channel || !broadcast.online || this.drawing) return true
                const { status, storageRoot } = broadcast
                const onAir = status?.running ? relativeSource(status.media.source, storageRoot) : ''

                const unused = cards.filter((card) => card !== onAir && !used.has(card))
                const now = Date.now()

                this.unusedSince = Object.fromEntries(unused.map((card) => [card, this.unusedSince[card] ?? now]))
                for (const card of unused) {
                    // Пока удаляли соседние, эту могли выбрать снова.
                    if (this.drawing || useSchedule().usesNow(card)) continue
                    if (now - this.unusedSince[card]! < UNUSED_MS) continue
                    await api.removePath(channel, card)
                    delete this.unusedSince[card]
                }
                return Object.keys(this.unusedSince).length > 0
            } catch {
                // Лишняя картинка эфиру не мешает: уберём в следующий раз.
                return true
            } finally {
                this.tidying = false
            }
        },
    },
})
