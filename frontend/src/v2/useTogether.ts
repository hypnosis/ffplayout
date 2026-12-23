import { computed, shallowRef, watch } from 'vue'

import { slotOf, slotsOf, spansOf } from './follow'
import type { Layer } from './layers'
import { findSlot, snapStart } from './schedule'
import { useBroadcast } from './stores/broadcast'
import { useLayers } from './stores/layers'
import { type DayChange, useSchedule } from './stores/schedule'
import { usePultUi } from './stores/ui'
import { TEXTS } from './texts'
import { shiftAlong, shiftClips, stageOf } from './tracks'
import type { Clip } from './types'

const isMac = /Mac|iP/.test(navigator.platform)

/** Нажата клавиша, которая добавляет к выбранному. На Mac Ctrl с мышью открывает меню системы. */
export const withMod = (event: MouseEvent | KeyboardEvent) => (isMac ? event.metaKey : event.ctrlKey)

/** Куда встанет всё выбранное, если сдвинуть. */
export interface GroupPlan {
    shift: number
    days: DayChange[]
    /** Элементы, которые при этом сдвинутся или изменят длину. */
    layers: Layer[]
    /** Все элементы на новых местах. */
    all: Layer[]
}

/** Общий выбор роликов и элементов: вместе они двигаются, но удаляются отдельно. */
export function useTogether() {
    const broadcast = useBroadcast()
    const schedule = useSchedule()
    const layers = useLayers()
    const ui = usePultUi()
    let joining = false
    /** Где сейчас выбранное, пока его тащат. */
    const plan = shallowRef<GroupPlan | null>(null)

    const isMixed = computed(() => schedule.selectedClips.length > 0 && layers.selected.length > 0)
    /** Вместе с роликом едет что-то ещё. */
    const isGroup = computed(() => isMixed.value || schedule.selectedClips.length > 1)
    const chosenLayers = () => layers.shown.filter(({ id }) => layers.selected.includes(id))

    /** Правка выбора внутри `change` не снимает выбор на другой стороне. */
    function join(change: () => void) {
        joining = true
        try {
            change()
        } finally {
            joining = false
        }
    }

    watch(
        () => schedule.selectedClip,
        (id) => id !== null && !joining && layers.select([]),
        { flush: 'sync' },
    )
    watch(
        () => layers.selected,
        (ids, before) => ids.some((id) => !before.includes(id)) && !joining && schedule.selectClip(null),
        { flush: 'sync' },
    )

    function clear() {
        layers.select([])
        schedule.selectClip(null)
    }

    /** Можно ли двигать всё выбранное. Если нет, сообщает почему. */
    function check(): boolean {
        const chosen = chosenLayers()
        const { limits } = layers
        const free = schedule.selectedClips.every((id) => {
            const date = schedule.dateOf(id)

            return schedule.checkEdit(
                schedule.clipsOf(date).find((clip) => clip.id === id),
                date,
            )
        })
        if (!free) return false
        if (!chosen.length) return true
        if (!layers.checkEdit() || !limits) return false
        const stuck = chosen.map((layer) => stageOf(layer, limits.from)).find((stage) => stage !== 'future')

        if (stuck) ui.say(stuck === 'past' ? TEXTS.past : TEXTS.onAir)
        return !stuck
    }

    /**
     * Всё выбранное, если начало ролика `clip` поставить на `wanted`. Прилипает только он, остальные сдвигаются на
     * столько же. `null` — кто-то упёрся.
     */
    function planFor(clip: Clip, wanted: number, tolerance?: number): GroupPlan | null {
        const date = schedule.dateOf(clip.id)
        const ids = new Set(schedule.selectedClips)
        // Время всех роликов — от начала дня, где тот, за который взялись.
        const line = schedule.lineOf(date)
        const rest = line.filter(({ id }) => !ids.has(id))
        const { from, length } = schedule.limitsOf(date)
        const before = schedule.horizonEnd(date)
        const target = tolerance === undefined ? wanted : snapStart(wanted, clip.duration, rest, tolerance)
        const start = findSlot(target, clip.duration, rest, { from, length, before })
        if (start === null) return null
        const shift = start - clip.start
        const group = line.filter(({ id }) => ids.has(id))
        const shifted = shiftClips(group, shift, line, { from, length })
        if (!shifted || shifted.some((item) => item.start >= before)) return null
        const days = schedule.cut([...rest, ...shifted], date, line)
        const slots = slotsOf(schedule.days, broadcast.dayLength)
        // Элементы над выбранными роликами едут за ними сами.
        const free = chosenLayers().filter((layer) => !ids.has(slotOf(layer, slots)?.id ?? ''))
        const followed = schedule.followed(days, { layers: layers.shown.filter((layer) => !free.includes(layer)) })
        if (!followed || !layers.limits) return null
        const spans = spansOf(schedule.slotsAfter(days))
        const moved = free.length
            ? shiftAlong(free, shift, [...followed, ...free], layers.tracks, layers.limits, spans)
            : []
        if (!moved) return null
        const all = [...followed, ...moved]

        return { shift, days, layers: all.filter((layer) => !layers.shown.includes(layer)), all }
    }

    /** Двигает всё выбранное одной правкой. `false` — не двигается никто. */
    function moveTo(clip: Clip, wanted: number): boolean {
        if (!check()) return false
        const next = planFor(clip, wanted)

        return !!next && !!next.shift && schedule.changeDays(next.days, next.all)
    }

    /** Удаляет выбранное: ролики или элементы, но не вместе. `true` — удалено. */
    async function removeSelected(): Promise<boolean> {
        if (isMixed.value) {
            ui.say('Ролики и элементы удаляются отдельно')
            return false
        }
        if (layers.selected.length) return layers.remove(layers.selected)
        return schedule.remove(...schedule.selectedClips)
    }

    return { plan, isMixed, isGroup, join, clear, check, planFor, moveTo, removeSelected }
}
