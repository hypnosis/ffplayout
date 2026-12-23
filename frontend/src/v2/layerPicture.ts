import type { LayerLook } from './layers.ts'

export interface LayerDrawing {
    /** Левый верхний угол и размер в пикселях кадра эфира. Стороны чётные, от 2 до 8192. */
    position: [number, number]
    size: [number, number]
    /** PNG с прозрачностью и именем из `overlayName`. `null` — подходит сам файл `look.picture`. */
    file: File | null
}

/** Рисует слой для эфира. `open` даёт адрес файла из «Медиа», который браузер может открыть. */
export async function drawLayer(
    look: LayerLook,
    canvas: readonly [number, number],
    open: (path: string) => Promise<string>,
): Promise<LayerDrawing> {
    void [look, canvas, open]
    throw new Error('картинка слоя не нарисована')
}
