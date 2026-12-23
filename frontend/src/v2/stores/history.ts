import { defineStore } from 'pinia'

import type { Layer } from '../layers'
import { forgetInSteps, joinSteps, type LayersStep, type PultStep, renameInSteps } from '../layerSync'
import { type HistoryStep, reverseStep } from '../schedule'
import { useLayers } from './layers'
import { useSchedule } from './schedule'
import { usePultUi } from './ui'

const LIMIT = 50
const CHANGED = 'Расписание изменилось, повторите'
const AIRED = 'это место уже вышло в эфир'

export type { LayersStep, PultStep }

/** Правки, которые сейчас собираются в один шаг. */
let grouped: PultStep[] | null = null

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
            this.done = [...this.done, step].slice(-LIMIT)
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
                joinSteps(steps).forEach((step) => this.push(step))
            }
        },
        /** Плашка с кнопкой «Вернуть» для последней правки. */
        offer(text: string) {
            usePultUi().offer(text, { label: 'Вернуть', run: () => void this.undo() })
        },

        undo() {
            return this.turn('done')
        },
        redo() {
            return this.turn('undone')
        },
        /** Выполняет последний шаг стека `from`, обратный ему кладёт в другой. */
        async turn(from: 'done' | 'undone') {
            const ui = usePultUi()
            const schedule = useSchedule()
            const layers = useLayers()
            const step = this[from].at(-1)
            if (!step || layers.card) return
            const { day, layers: above } = step
            const canEdit = () => (!day || schedule.checkEdit(undefined, day.date)) && (!above || layers.checkEdit())
            const drop = () => {
                this[from] = this[from].filter((item) => item !== step)
                ui.withdraw()
            }
            const refuse = (reason: string) => {
                drop()
                ui.say(`${from === 'done' ? 'Отменить' : 'Вернуть'} нельзя: ${reason}`)
            }
            const airOf = () => (day ? schedule.changedOnAir(day) : [])
            const problem = () => {
                if (day && !schedule.canRevert(day, onAir)) return AIRED
                const reason = above && layers.revertProblem(above)

                return reason === 'aired' ? AIRED : reason === 'busy' ? 'место на дорожке занято' : ''
            }
            if (!canEdit()) return
            let onAir = airOf()

            if (onAir.length && schedule.airHint) return ui.say(schedule.airHint)
            let reason = problem()
            if (reason) return refuse(reason)
            if (day && onAir.length && schedule.asksBeforeRevert(day)) {
                const title = from === 'done' ? 'Вернуть, как было?' : 'Вернуть правку?'
                const text = () => schedule.airAfterUndo(day)
                if (!(await ui.ask({ title, text, yes: 'Вернуть' }))) return
                // Пока спрашивали, эфир ушёл дальше.
                if (this[from].at(-1) !== step || layers.card) return ui.say(CHANGED)
                if (!canEdit()) return
                if (schedule.airHint) return ui.say(schedule.airHint)
                onAir = airOf()
                reason = onAir.length ? problem() : AIRED
                if (reason) return refuse(reason)
            }
            const reverse: PultStep = {
                ...(day && { day: reverseStep(day, schedule.days[day.date]!) }),
                ...(above && { layers: layers.reverse(above) }),
            }
            const to = from === 'done' ? 'undone' : 'done'

            drop()
            this[to] = [...this[to], reverse].slice(-LIMIT)
            if (day) schedule.revert(day, onAir)
            if (above) layers.revert(above)
        },

        /** Меняет шаги обоих стеков. Плашка «Вернуть» остаётся, только если последняя правка та же. */
        rewrite(change: (steps: PultStep[]) => PultStep[]) {
            const last = this.done.at(-1)

            this.done = change(this.done)
            this.undone = change(this.undone)
            if (this.done.at(-1) !== last) usePultUi().withdraw()
        },
        /** Убирает шаги дня, версию которого заменили: они описывают прежнюю. */
        forgetDay(date: string) {
            this.rewrite((steps) => steps.filter(({ day }) => day?.date !== date))
        },
        /** Оставляет только шаги дней, которые ещё загружены. Шаги слоёв остаются. */
        keepDays(dates: string[]) {
            this.rewrite((steps) => steps.filter(({ day }) => !day || dates.includes(day.date)))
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
