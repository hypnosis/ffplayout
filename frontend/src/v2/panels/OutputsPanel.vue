<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import { LIMIT_TEXT, MAX_CONNECTIONS } from '../outputs'
import PultIcon from '../PultIcon.vue'
import RemoveButton from '../RemoveButton.vue'
import { useBroadcast } from '../stores/broadcast'
import { useOutputs } from '../stores/outputs'
import { usePultUi } from '../stores/ui'
import { TEXTS } from '../texts'
import type { OutputItem } from '../types'
import OutputDialog from './OutputDialog.vue'

const STATE_TEXTS = { off: 'Выключено', ready: 'Готово к эфиру', connecting: 'Подключаемся…', ok: TEXTS.onAir }
const DOTS = { off: '', ready: '', connecting: 'conn', ok: 'ok', error: 'err' }

const broadcast = useBroadcast()
const outputs = useOutputs()
const ui = usePultUi()
/** Открытое окно: номер подключения, 0 — новое. */
const editing = ref<number | null>(null)

/** Пока эфир не ответил ни разу, состояние подключений неизвестно. */
const loading = computed(() => !outputs.error && (!outputs.loaded || broadcast.running === null))
const offline = computed(() => outputs.error !== '' || !broadcast.online)
const full = computed(() => outputs.items.length >= MAX_CONNECTIONS)
const noRights = computed(() => (broadcast.canControl ? undefined : TEXTS.noRights))
const canAdd = computed(() => !loading.value && !offline.value && !noRights.value && !full.value)

function isBusy(item: OutputItem) {
    return outputs.busy.includes(item.id)
}

function stateText(item: OutputItem) {
    if (offline.value) return 'Неизвестно'
    if (item.state === 'connecting' && !item.enabled) return 'Отключаемся…'
    if (item.state !== 'error') return STATE_TEXTS[item.state]
    if (outputs.canRetry(item)) return `Не удалось, пробует снова. ${outputs.failureOf(item)}`
    return `${item.trying ? 'Подключаемся…' : 'Нет соединения.'} ${outputs.failureOf(item)}`
}

watch(
    () => broadcast.running,
    (running) => {
        if (!running) outputs.restartNeeded = false
    },
)

async function toggle(item: OutputItem) {
    const isLast = item.enabled && outputs.items.every((other) => other.id === item.id || !other.enabled)
    const agreed =
        !isLast ||
        (await ui.ask({
            title: `Выключить «${item.label}»?`,
            text: 'Других включённых подключений нет.',
            yes: 'Выключить',
            danger: true,
        }))

    if (agreed) await outputs.setEnabled(item.id, !item.enabled)
}
</script>
<template>
    <section class="outs-list" aria-label="Подключения">
        <h2 class="h">
            Подключения
            <button type="button" class="outs-add" :disabled="!canAdd" :title="noRights" @click="editing = 0">
                {{ TEXTS.add }}
            </button>
        </h2>
        <p v-if="loading" class="stub" role="status">Загружаем…</p>
        <template v-else-if="!outputs.loaded">
            <p class="stub" role="alert">Подключения не загрузились: {{ outputs.error }}</p>
            <button type="button" class="pbtn outs-reload" @click="outputs.load()">{{ TEXTS.retry }}</button>
        </template>
        <template v-else>
            <p v-if="!outputs.items.length" class="stub">Подключений нет</p>
            <div v-for="item in outputs.items" :key="item.id" class="out">
                <i class="dot" :class="offline ? '' : DOTS[item.state]" />
                <button
                    type="button"
                    class="out-name"
                    :disabled="offline || !!noRights"
                    :title="noRights ?? item.label"
                    :aria-label="`Изменить «${item.label}»`"
                    @click="editing = item.id"
                >
                    <b>{{ item.label }}</b>
                    <PultIcon name="pencil" />
                </button>
                <RemoveButton
                    class="ic out-del"
                    :name="item.label"
                    :hint="noRights"
                    :disabled="offline || !!noRights || isBusy(item)"
                    @click="outputs.remove(item)"
                />
                <button
                    type="button"
                    class="sw"
                    role="switch"
                    :aria-checked="item.enabled"
                    :aria-label="item.label"
                    :aria-describedby="`out-state-${item.id}`"
                    :disabled="offline || !!noRights || isBusy(item)"
                    :title="noRights"
                    @click="toggle(item)"
                />
                <small
                    :id="`out-state-${item.id}`"
                    class="out-state"
                    role="status"
                    :class="{ err: !offline && item.state === 'error' }"
                    >{{ stateText(item) }}</small
                >
                <button
                    v-if="!offline && !noRights && outputs.canRetry(item)"
                    type="button"
                    class="pbtn out-retry"
                    :aria-label="`${TEXTS.retry}: «${item.label}»`"
                    :disabled="isBusy(item)"
                    @click="outputs.retry(item.id)"
                >
                    {{ TEXTS.retry }}
                </button>
            </div>
            <p v-if="outputs.restartNeeded && broadcast.running" class="stub outs-warn" role="status">
                Нужен перезапуск эфира
            </p>
            <p v-if="full" class="stub">{{ LIMIT_TEXT }}</p>
        </template>
        <OutputDialog v-if="editing !== null" :id="editing" @close="editing = null" />
    </section>
</template>
<style>
/* Высота одного подключения: после загрузки таймлайн под колонкой не сдвигается. */
.pult .outs-list > .stub[role='status'] {
    min-height: 46px;
    margin: 0;
}
.pult {
    /* Первая строка — название и переключатель, под ней во всю ширину состояние. */
    .outs-list .out {
        grid-template-columns: 10px minmax(0, 1fr) auto auto;
        align-content: center;
        row-gap: 0;
        padding-block: 4px;
    }
    .out-state {
        grid-column: 2 / -1;
        overflow-wrap: anywhere;
    }
    .out-retry {
        grid-column: 2 / -1;
        justify-self: start;
        margin-top: 4px;
    }
    /* Отрицательные поля: увеличенная кнопка не раздвигает строки. */
    .outs-list .out-del {
        width: 32px;
        height: 32px;
        margin-block: -7px;
        color: var(--muted);
    }
    .outs-list .out-del svg {
        width: 17px;
        height: 17px;
    }
    .out-name {
        position: relative;
        display: flex;
        align-items: center;
        gap: 6px;
        max-width: 100%;
        justify-self: start;
        text-align: left;
    }
    .out-name:disabled {
        opacity: 1;
        cursor: default;
    }
    .out-name svg {
        flex: none;
        width: 14px;
        height: 14px;
        fill: var(--muted);
        opacity: 0;
    }
    .out-name:hover:not(:disabled) svg,
    .out-name:focus-visible svg {
        opacity: 1;
    }
    /* Нажимать можно и чуть мимо букв. */
    .out-name::after {
        content: '';
        position: absolute;
        inset: -11px 0;
    }
    .stub.outs-warn {
        color: var(--sel);
    }
    .outs-reload {
        margin-top: 8px;
    }
    @media (hover: none) {
        .out-name:not(:disabled) svg {
            opacity: 1;
        }
    }
    @media (max-width: 720px), (pointer: coarse) {
        .side section .h .outs-add,
        .pbtn.outs-reload,
        .pbtn.out-retry {
            min-height: 40px;
        }
        .outs-list .out-del {
            width: 40px;
            height: 40px;
            margin-block: -11px;
        }
    }
}
</style>
