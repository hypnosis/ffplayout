import { renamePicture } from './layerSync.ts'
import type { Layer } from './layers.ts'
import { isInside } from './schedule.ts'
import type { Clip } from './types.ts'

/** Столько оборванных роликов помнит браузер. */
const KEEP_CUTS = 100

/** Каким ролик был до обрыва. */
export interface Whole {
    in: number
    out: number
    /** Его элементы, время от начала ролика. */
    layers: Layer[]
}

type Cuts = Record<string, Whole>

const cutKey = (date: string, { source, start, in: from, out }: Clip) =>
    [date, source, ...[start, from, out].map((time) => time.toFixed(1))].join('|')

/** Память браузера об оборванных роликах, одна на все окна: в плейлисте сервера для неё нет места. */
export function createCuts(open: () => Storage = () => localStorage) {
    const keyOf = (channel: number) => `pult-cuts-${channel}`
    const read = (channel: number): Cuts => {
        try {
            const cuts = JSON.parse(open().getItem(keyOf(channel)) ?? '{}')

            return cuts && typeof cuts === 'object' ? cuts : {}
        } catch {
            return {}
        }
    }

    const write = (channel: number, cuts: [string, Whole][]) => {
        try {
            open().setItem(keyOf(channel), JSON.stringify(Object.fromEntries(cuts)))
        } catch {
            // Хранилище закрыто: ролик повторится до места, где его оборвали.
        }
    }

    return {
        find(channel: number, date: string, clip: Clip): Whole | undefined {
            return read(channel)[cutKey(date, clip)]
        },
        remember(channel: number, date: string, clip: Clip, whole: Whole) {
            const key = cutKey(date, clip)
            const others = Object.entries(read(channel)).filter(([item]) => item !== key)

            write(channel, [...others.slice(1 - KEEP_CUTS), [key, whole]])
        },
        /** Меняет путь файла или папки у роликов и картинок. */
        rename(channel: number, from: string, to: string) {
            const cuts = Object.entries(read(channel)).map(([key, whole]): [string, Whole] => {
                const [date, ...rest] = key.split('|')
                const source = rest.slice(0, -3).join('|')
                const path = isInside(source, from) ? to + source.slice(from.length) : source
                const layers = whole.layers.map((layer) => renamePicture(layer, from, to))

                return [[date, path, ...rest.slice(-3)].join('|'), { ...whole, layers }]
            })

            if (cuts.length) write(channel, cuts)
        },
    }
}
