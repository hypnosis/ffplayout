export const MAX_VOLUME_PERCENT = 150
export const NORMAL_VOLUME_PERCENT = 100

const SNAP_PERCENT = 4

/** Мышью и пальцем ровно в 0 или 100% не попасть, поэтому рядом с ними ползунок прилипает. */
export function snapVolume(percent: number) {
    return [0, NORMAL_VOLUME_PERCENT].find((mark) => Math.abs(percent - mark) <= SNAP_PERCENT) ?? percent
}
