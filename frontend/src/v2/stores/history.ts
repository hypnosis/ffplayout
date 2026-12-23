import { defineStore } from 'pinia'

import type { Layer } from '../layers'
import {
    diffLayers,
    forgetInSteps,
    joinSteps,
    lastSteps,
    type LayersStep,
    type PultStep,
    renameInSteps,
    type RevertMode,
} from '../layerSync'
import { type HistoryStep, reverseStep } from '../schedule'
import { useLayers } from './layers'
import { useSchedule } from './schedule'
import { usePultUi } from './ui'

const LIMIT = 50
const CHANGED = 'Расписание изменилось, повторите'
const AIRED = 'это место уже вышло в эфир'

export type { LayersStep, PultStep }

/** Стеки отмены и возврата на какой-то момент. */
export interface HistoryMark {
    done: PultStep[]
    undone: PultStep[]
}

/** Правки, которые сейчас собираются в один шаг. */
let grouped: PultStep[] | null = null
let lastGroup = 0

/** Отмена и возврат: ролики и слои в одном порядке действий. */
export const useHistory = defineStore('pult-history', {
    state: () => ({
        done: [] as PultStep[],
        undone: [] as PultStep[],
    }),
    getters: {
        canUndo: (state) => state.done.length > 0,
        canRedo: (state) => state.undone.length > 0,
        /** Дни из всех шагов: к ним ещё можно вернуться. */
        days: (state): HistoryStep[] => [...state.done, ...state.undone].flatMap(({ day }) => day ?? []),
        /** Слои из всех шагов. */
        layers: (state): Layer[] =>
            [...state.done, ...state.undone].flatMap((step) =>
                (step.layers?.layers ?? []).flatMap(({ before }) => before ?? []),
            ),
    },
    actions: {
        /** Запоминает правку. Возврат отменённого после неё пропадает, плашка «Вернуть» тоже. */
        push(step: PultStep) {
            if (grouped) {
                grouped.push(step)
                return
            }
            this.done = lastSteps([...this.done, step], LIMIT)
            this.undone = []
            usePultUi().withdraw()
        },
        /** Правки, сделанные внутри `run`, отменяются одним шагом. */
        group(run: () => void) {
            if (grouped) return run()
            const steps: PultStep[] = []

            grouped = steps
            try {
                run()
            } finally {
                grouped = null
                joinSteps(steps, ++lastGroup).forEach((step) => this.push(step))
            }
        },
        /** Плашка с кнопкой «Вернуть» для последней правки. */
        offer(text: string) {
            usePultUi().offer(text, { label: 'Вернуть', run: () => void this.undo() })
        },

        /** Оба стека как сейчас, чтобы вернуть их, если правка не удалась. */
        mark(): HistoryMark {
            return { done: this.done, undone: this.undone }
        },
        restore({ done, undone }: HistoryMark) {
            this.done = done
            this.undone = undone
        },

        undo() {
            return this.turn('done')
        },
        redo() {
            return this.turn('undone')
        },
        /** Выполняет последнее действие стека `from`. В нём бывает несколько шагов: ролики разных дней двигают вместе. */
        async turn(from: 'done' | 'undone') {
            const last = this[from].at(-1)
            if (!last || useLayers().card) return
            const steps = last.group ? this[from].filter(({ group }) => group === last.group) : [last]

            if (steps.length > 1) {
                if (!steps.every((step) => this.canTurn(step))) return
                // Нельзя один — нельзя все: половина правки хуже, чем ничего.
                const reason = steps.map((step) => this.problemOf(step)).find(Boolean)
                if (reason) return this.refuse(from, steps, reason)
            }
            for (let left = steps.length; left > 0; left--) if (!(await this.turnStep(from))) return
            if (steps.length < 2) return
            // Шаги легли задом наперёд, а возвращать их надо в том же порядке: сначала то, о чём спрашиваем.
            const to = from === 'done' ? 'undone' : 'done'

            this[to] = [...this[to].slice(0, -steps.length), ...this[to].slice(-steps.length).reverse()]
        },
        canTurn({ day, layers }: PultStep) {
            return (!day || useSchedule().checkEdit(undefined, day.date)) && (!layers || useLayers().checkEdit())
        },
        /** Как возвращать элементы, которые изменились вместе с днём. */
        modeOf(day: HistoryStep | undefined): RevertMode {
            if (!day) return 'layers'
            if (day.air?.action === 'jump') return 'jump'
            return useSchedule().changedOnAir(day).length ? 'air' : 'day'
        },
        /** Почему шаг нельзя выполнить, пустая строка — можно. */
        problemOf({ day, layers }: PultStep): string {
            const schedule = useSchedule()
            if (day && !schedule.canRevert(day, schedule.changedOnAir(day))) return AIRED
            const reason = layers && useLayers().revertProblem(layers, this.modeOf(day))

            if (reason === 'crowded') return 'одновременно в эфире не больше 32 элементов'
            return reason === 'aired' ? AIRED : reason === 'busy' ? 'место на слое занято' : ''
        },
        /** Убирает шаги, которые выполнить нельзя, и сообщает почему. */
        refuse(from: 'done' | 'undone', steps: PultStep[], reason: string) {
            const ui = usePultUi()

            this[from] = this[from].filter((step) => !steps.includes(step))
            ui.withdraw()
            ui.say(`${from === 'done' ? 'Отменить' : 'Вернуть'} нельзя: ${reason}`)
        },
        /** Выполняет последний шаг стека `from`, обратный ему кладёт в другой. `false` — не выполнен. */
        async turnStep(from: 'done' | 'undone'): Promise<boolean> {
            const ui = usePultUi()
            const schedule = useSchedule()
            const layers = useLayers()
            const step = this[from].at(-1)
            if (!step || layers.card || !this.canTurn(step)) return false
            const { day, layers: above, group } = step
            const airOf = () => (day ? schedule.changedOnAir(day) : [])
            const stop = (text: string) => {
                ui.say(text)
                return false
            }
            const refuse = (reason: string) => {
                this.refuse(from, [step], reason)
                return false
            }
            let onAir = airOf()

            if (onAir.length && schedule.airHint) return stop(schedule.airHint)
            let reason = this.problemOf(step)
            if (reason) return refuse(reason)
            if (day && onAir.length && schedule.asksBeforeRevert(day)) {
                const title = from === 'done' ? 'Вернуть, как было?' : 'Вернуть правку?'
                const text = () => schedule.airAfterUndo(day)
                if (!(await ui.ask({ title, text, yes: 'Вернуть' }))) return false
                // Пока спрашивали, эфир ушёл дальше.
                if (this[from].at(-1) !== step || layers.card) return stop(CHANGED)
                if (!this.canTurn(step)) return false
                if (schedule.airHint) return stop(schedule.airHint)
                onAir = airOf()
                reason = onAir.length || day.air?.action === 'jump' ? this.problemOf(step) : AIRED
                if (reason) return refuse(reason)
            }
            const reverse: PultStep = {
                ...(day && { day: reverseStep(day, schedule.days[day.date]!) }),
                ...(above && { layers: layers.reverse(above) }),
                ...(group && { group }),
            }
            const to = from === 'done' ? 'undone' : 'done'
            const mode = this.modeOf(day)
            const days = this[from].flatMap((item) =>
                item.day && (item === step || (group && item.group === group)) ? [item.day] : [],
            )

            this[from] = this[from].filter((item) => item !== step)
            ui.withdraw()
            this[to] = lastSteps([...this[to], reverse], LIMIT)
            if (day && mode === 'jump') schedule.rememberSplit(day, days)
            schedule.linkDays(days.map(({ date }) => date))
            const { shown } = layers

            if (above) layers.revert(above, mode, day?.date)
            if (day && group) schedule.linkLayers(day.date, diffLayers(shown, layers.shown))
            if (day) schedule.revert(day, onAir, days, group !== undefined)
            return true
        },

        /** Меняет шаги обоих стеков. Плашка «Вернуть» остаётся, только если последняя правка та же. */
        rewrite(change: (steps: PultStep[]) => PultStep[]) {
            const last = this.done.at(-1)

            this.done = change(this.done)
            this.undone = change(this.undone)
            if (this.done.at(-1) !== last) usePultUi().withdraw()
        },
        /** Убирает шаги с такими днями целиком: половина правки хуже, чем ничего. */
        forgetDays(isGone: (date: string) => boolean) {
            this.rewrite((steps) => {
                const gone = steps.filter(({ day }) => day && isGone(day.date))
                const groups = new Set(gone.flatMap(({ group }) => group ?? []))

                return steps.filter((step) => !gone.includes(step) && !(step.group && groups.has(step.group)))
            })
        },
        /** Убирает шаги дня, версию которого заменили: они описывают прежнюю. */
        forgetDay(date: string) {
            this.forgetDays((day) => day === date)
        },
        /** Оставляет только шаги дней, которые ещё загружены. Шаги слоёв остаются. */
        keepDays(dates: string[]) {
            this.forgetDays((day) => !dates.includes(day))
        },
        /** Убирает шаги слоёв, которые изменились не здесь. */
        forgetLayers(ids: number[]) {
            this.rewrite((steps) => steps.filter(({ layers }) => !layers?.layers.some(({ id }) => ids.includes(id))))
        },
        /** Вычищает удалённый файл или папку. `stateOf` — что стоит в дне сейчас. */
        forgetSource(path: string, stateOf: (date: string) => Pick<HistoryStep, 'clips' | 'fillers'>) {
            this.rewrite((steps) => forgetInSteps(steps, path, stateOf))
        },
        renameSource(from: string, to: string) {
            this.rewrite((steps) => renameInSteps(steps, from, to))
        },
    },
})
