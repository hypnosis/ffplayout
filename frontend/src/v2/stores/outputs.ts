import { defineStore } from 'pinia'

import * as api from '../api'
import { addOutput, editOutput, failureText, gaveUp, joinUrl, outputItems, removeOutput, splitUrl } from '../outputs'
import { TEXTS } from '../texts'
import type { ChannelConfig, OutputForm, OutputItem, OutputRow } from '../types'
import { useBroadcast } from './broadcast'
import { usePultUi } from './ui'

const POLL_MS = 3000

let timer: ReturnType<typeof setInterval> | undefined
let session = 0
let loads = 0
let lastLoad = 0

export const useOutputs = defineStore('pult-outputs', {
    state: () => ({
        channel: null as number | null,
        rows: [] as OutputRow[],
        loaded: false,
        error: '',
        /** Подключения, по которым сейчас выполняется команда. Новое — под номером 0. */
        busy: [] as number[],
        /** Последняя правка сохранена, но до перезапуска эфир работает по-старому. */
        restartNeeded: false,
    }),

    getters: {
        items: (state): OutputItem[] => outputItems(state.rows, useBroadcast().running === true),
    },

    actions: {
        /** Вызывает только V2View при входе и смене канала. */
        open(channel: number) {
            this.close()
            this.channel = channel
            timer = setInterval(() => void this.load(), POLL_MS)
            void this.load()
        },
        close() {
            session++
            clearInterval(timer)
            this.$reset()
        },

        async load() {
            const own = session
            const turn = ++loads

            try {
                const rows = await api.getOutputs(this.channel!)
                // Запоздавший ответ вернул бы на экран прежнее состояние.
                if (own !== session || turn < lastLoad) return
                lastLoad = turn
                this.accept(rows)
            } catch (error) {
                if (own === session) this.error = api.errorText(error)
            }
        },
        accept(rows: OutputRow[]) {
            this.rows = rows
            this.loaded = true
            this.error = ''
        },

        /** Адрес и ключ для окна правки. Ключ на экран не выводить. */
        formOf(id: number): OutputForm {
            const row = this.rows.find((item) => item.id === id)

            return { label: row?.label ?? '', ...splitUrl(row?.stream_url ?? '') }
        },

        /** Картинку этого подключения берут другие выходы: без него им придётся переподключиться. */
        feedsOthers(id: number) {
            return this.rows.some(
                (row: OutputRow & { encoding_source_id?: number | null }) =>
                    row.configured && row.active && row.encoding_source_id === id,
            )
        },

        failureOf(item: OutputItem) {
            return failureText(item.error, this.rows.find((row) => row.id === item.id)?.stream_url ?? '')
        },

        /** Сервер признал подключение сломанным и ждёт следующей попытки. */
        canRetry(item: OutputItem) {
            const row = this.rows.find(({ id }) => id === item.id)

            return item.state === 'error' && row !== undefined && gaveUp(row)
        },
        /** Подключиться сейчас. Настройки не меняются, эфир не перезапускается. */
        retry(id: number) {
            return this.command(id, 'Повторить не удалось', (channel) => api.retryOutput(channel, id))
        },

        /** Адреса остальных подключений вместе с ключами. На экран не выводить. */
        addressesExcept(id: number): string[] {
            return this.rows
                .filter((row) => row.configured && row.name === 'stream' && row.id !== id)
                .map((row) => row.stream_url ?? '')
        },

        async run(id: number, task: (channel: number) => Promise<unknown>) {
            if (this.busy.includes(id)) return
            this.busy.push(id)
            try {
                await task(this.channel!)
            } finally {
                await this.load()
                this.busy = this.busy.filter((item) => item !== id)
            }
        },
        /** Команда из списка: об ошибке скажет сообщение внизу экрана. */
        async command(id: number, what: string, task: (channel: number) => Promise<unknown>) {
            try {
                await this.run(id, task)
                return true
            } catch (error) {
                usePultUi().fail(what, error)
                return false
            }
        },

        /** Остальные подключения при этом не прерываются. */
        async change(channel: number, edit: (config: ChannelConfig) => ChannelConfig) {
            const { requires_restart } = await api.changeConfig(channel, edit)

            // Пока шёл ответ, могли перейти на другой канал.
            if (this.channel === channel) this.restartNeeded = requires_restart
        },
        /** Новое подключение — `id` 0. Ошибку бросает: её показывает само окно, сообщения под ним не видны. */
        save(id: number, form: OutputForm, enabled = true) {
            const patch = { label: form.label.trim(), stream_url: joinUrl(form) }

            return this.run(id, (channel) =>
                this.change(channel, (config) =>
                    id ? editOutput(config, id, patch) : addOutput(config, form, enabled),
                ),
            )
        },
        setEnabled(id: number, enabled: boolean) {
            const what = enabled ? 'Подключение не включено' : 'Подключение не выключено'

            return this.command(id, what, (channel) =>
                this.change(channel, (config) => editOutput(config, id, { enabled })),
            )
        },
        /** Спрашивает и удаляет. `true` — подключения больше нет. */
        async remove({ id, label, state }: OutputItem) {
            const onAir = state === 'ok'
            const isOnly = this.items.length === 1
            const others = isOnly
                ? 'Превью ненадолго прервётся.'
                : 'Остальные подключения и превью ненадолго прервутся.'
            const text = [
                onAir ? 'Подключение сейчас в эфире: трансляция там прервётся.' : '',
                'Вернуть нельзя: адрес и ключ придётся вводить заново.',
                isOnly ? 'Других подключений нет.' : '',
                useBroadcast().running && this.feedsOthers(id) ? others : '',
            ]
            const agreed = await usePultUi().ask({
                title: `Удалить «${label}»?`,
                text: text.filter(Boolean).join(' '),
                yes: TEXTS.remove,
                danger: true,
            })
            if (!agreed) return false

            return this.command(id, 'Подключение не удалено', (channel) =>
                this.change(channel, (config) => removeOutput(config, id)),
            )
        },
    },
})
