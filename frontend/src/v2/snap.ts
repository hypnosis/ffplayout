/** Прилипание края или центра к цели. */
export interface Snap {
    /** На сколько сдвинуть, чтобы встать ровно на цель. */
    shift: number
    target: number
}

/** Цели не дальше `tolerance` от краёв, сначала ближайшая. Одни и те же правила для времени и для места на кадре. */
export function snapsOf(edges: readonly number[], targets: readonly number[], tolerance: number): Snap[] {
    return edges
        .flatMap((edge) => targets.map((target) => ({ shift: target - edge, target })))
        .filter(({ shift }) => Math.abs(shift) <= tolerance)
        .sort((a, b) => Math.abs(a.shift) - Math.abs(b.shift))
}
