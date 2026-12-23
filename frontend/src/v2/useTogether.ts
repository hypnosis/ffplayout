import { computed, shallowRef, watch } from 'vue'

import { collides, slotOf, slotsOf, spansOf } from './follow'
import { type Layer, shiftLayers } from './layers'
import { newLayerIds } from './layerSync'
import { cutByNext, findSlot, snapStart } from './schedule'
import { useBroadcast } from './stores/broadcast'
import { useLayers } from './stores/layers'
import { type Carried, type DayChange, useSchedule } from './stores/schedule'
import { usePultUi } from './stores/ui'
import { TEXTS } from './texts'
import { shiftAlong, shiftClips, stageOf } from './tracks'
import type { Clip } from './types'

const NO_ROOM = 'Здесь нет свободного места'
const isMac = /Mac|iP/.test(navigator.platform)

/** Нажата клавиша, которая добавляет к выбранному. На Mac Ctrl с мышью открывает меню системы. */
export const withMod = (event: MouseEvent | KeyboardEvent) => (isMac ? event.metaKey : event.ctrlKey)

/** Куда встанет всё выбранное, если сдвинуть. */
export interface GroupPlan {
    shift: number
    days: DayChange[]
    /** Все элементы на новых местах. */
    all: Layer[]
    /** Ролики, которые при этом сдвинутся, вместе с копиями. */
    clips: string[]
    /** Среди них есть копии прошедшего. */
    copied: boolean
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

    /** Копии прошедшего: сами ролики и элементы остаются на месте. */
    let clipCopies = new Map<string, Carried>()
    let layerCopies = new Map<number, Layer>()
    /** Почему выбранное не встанет туда, куда его тащат. Пусто — встанет. */
    let refusal = ''

    const isPast = (id: string) => {
        const date = schedule.dateOf(id)
        const clip = schedule.clipsOf(date).find((item) => item.id === id)

        return !!clip && schedule.lockReason(clip, date) === TEXTS.past
    }
    /** Среди выбранного есть прошедшее: удалить его нельзя. */
    const hasPast = () => schedule.selectedClips.some(isPast) || chosenLayers().some(layers.isPast)

    /** Можно ли двигать всё выбранное. Если нет, сообщает почему. */
    function check(): boolean {
        const chosen = chosenLayers()
        const { limits } = layers
        const newId = newLayerIds()

        clipCopies = new Map()
        layerCopies = new Map()
        for (const id of schedule.selectedClips) {
            const date = schedule.dateOf(id)
            const clip = schedule.clipsOf(date).find((item) => item.id === id)
            const past = isPast(id)

            if (!schedule.checkEdit(past ? undefined : clip, past ? broadcast.today! : date)) return false
            if (past && clip) clipCopies.set(id, schedule.take(clip, date))
        }
        if (!chosen.length) return true
        if (!layers.checkEdit() || !limits) return false
        for (const layer of chosen) if (layers.isPast(layer)) layerCopies.set(layer.id, { ...layer, id: newId() })
        const onAir = chosen.some((layer) => stageOf(layer, limits.from) === 'now')

        if (onAir) ui.say(TEXTS.onAir)
        return !onAir
    }

    /**
     * Всё выбранное, если начало ролика `clip` поставить на `wanted`. Прилипает только он, остальные сдвигаются на
     * столько же, а вместо прошедших встают копии. `null` — кто-то упёрся.
     */
    function planFor(clip: Clip, wanted: number, tolerance?: number): GroupPlan | null {
        const { today, position } = broadcast
        const { limits } = layers

        refusal = ''
        if (!today || position === null || !limits) return null
        /** Запоминает, почему выбранное не встанет. */
        const refuse = (reason: string = NO_ROOM) => {
            refusal = reason
            return null
        }
        // Время всех роликов — от начала сегодняшнего дня.
        const line = schedule.lineOf(today)
        const copies = [...clipCopies.values()]
        const moving = new Set(schedule.selectedClips.filter((id) => !clipCopies.has(id)))
        const rest = line.filter(({ id }) => !moving.has(id))
        const members = [...line.filter(({ id }) => moving.has(id)), ...copies.map((copy) => copy.clip)]
        // Копия длиннее оборванного ролика и могла бы налезть на соседа.
        const group = members.map((item) => cutByNext(item, members))
        const own = group.find(({ id }) => id === (clipCopies.get(clip.id)?.clip.id ?? clip.id))
        if (!own) return null
        const slots = slotsOf(schedule.days, broadcast.dayLength)
        // Элементы над выбранными роликами едут за ними сами.
        const free = chosenLayers().filter((layer) => {
            const under = slotOf(layer, slots)?.id ?? ''

            return !moving.has(under) && !clipCopies.has(under)
        })
        const still = free.filter(({ id }) => !layerCopies.has(id))
        const again = free.flatMap(({ id }) => layerCopies.get(id) ?? [])
        const delta = wanted - clip.start
        const slack = tolerance ?? 0
        const late =
            copies.some((copy) => copy.clip.start + delta < position - slack) ||
            again.some(({ start }) => start + delta < limits.from - slack)

        if (late) return refuse(TEXTS.past)
        const { from, length } = schedule.limitsOf(today)
        const before = schedule.horizonEnd(today)
        const target = own.start + delta
        const start = findSlot(
            tolerance === undefined ? target : snapStart(target, own.duration, rest, tolerance),
            own.duration,
            rest,
            { from, length, before },
        )
        if (start === null) return refuse()
        const shift = start - own.start
        const shifted = shiftClips(group, shift, [...rest, ...group], { from, length })
        if (!shifted || shifted.some((item) => item.start >= before)) return refuse()
        const days = schedule.cut([...rest, ...shifted], today, line)
        const followed = schedule.followed(days, { layers: layers.shown.filter((layer) => !still.includes(layer)) })
        if (!followed) return refuse(TEXTS.layersMeet)
        const above = copies.flatMap((copy) => schedule.copiesFor(copy.clip.id, copy.layers, days))
        const spans = spansOf(schedule.slotsAfter(days))
        const others = [...followed, ...above]
        const moved = still.length ? shiftAlong(still, shift, [...others, ...still], layers.tracks, limits, spans) : []
        if (!moved) return refuse()
        const placed = shiftLayers(
            again,
            { shift: Math.round(shift), rows: 0 },
            [...others, ...moved],
            layers.tracks,
            limits,
            spans,
        )
        if (!placed) return refuse()
        const all = [...others, ...moved, ...placed]

        if (above.some((copy) => collides(copy, all))) return refuse(TEXTS.layersMeet)
        return { shift, days, all, clips: shifted.map(({ id }) => id), copied: copies.length + again.length > 0 }
    }

    /** Двигает всё выбранное одной правкой. `false` — не двигается никто. */
    async function moveTo(clip: Clip, wanted: number): Promise<boolean> {
        // Пока тащили, места не нашлось, и ролик отпустили там, где он стоял.
        if (wanted === clip.start) {
            if (refusal) ui.say(refusal)
            return false
        }
        if (!check()) return false
        for (const { clip: copy } of clipCopies.values()) if (!(await schedule.hasFile(copy))) return false
        // Пока спрашивали о файлах, эфир ушёл дальше.
        if (clipCopies.size && !check()) return false
        const next = planFor(clip, wanted)

        if (!next && refusal) ui.say(refusal)
        if (!next?.shift) return false
        const chosen = layers.selected.map((id) => layerCopies.get(id)?.id ?? id)
        if (!schedule.changeDays(next.days, next.all)) return false
        if (!next.copied) return true
        const [first = null, ...others] = next.clips

        // Выбранным становится то, что встало, а не прошедшее.
        join(() => {
            schedule.selectClip(first)
            schedule.alsoSelected = others
            layers.select(chosen.filter((id) => layers.shown.some((layer) => layer.id === id)))
        })
        return true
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

    return { plan, isMixed, isGroup, hasPast, isPast, join, clear, check, planFor, moveTo, removeSelected }
}
