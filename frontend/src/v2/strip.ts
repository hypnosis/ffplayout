/** Лента: маленькие кадры ролика одной картинкой, по строкам. Размеры в пикселях картинки. */
export interface StripInfo {
    /** Меняется вместе с файлом ролика. */
    version: string
    columns: number
    width: number
    height: number
    /** Точное время каждого кадра в секундах, по возрастанию. */
    times: number[]
}

/** Номер кадра, ближайшего к `seconds`. */
export function nearestFrame(times: readonly number[], seconds: number) {
    const after = times.findIndex((time) => time >= seconds)

    if (after < 0) return Math.max(0, times.length - 1)
    if (after === 0) return 0
    return seconds - times[after - 1]! < times[after]! - seconds ? after - 1 : after
}

/** Левый верхний угол кадра на картинке. */
export function framePlace({ columns, width, height }: StripInfo, index: number) {
    return { x: (index % columns) * width, y: Math.floor(index / columns) * height }
}
