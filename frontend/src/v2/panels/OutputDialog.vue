<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, useTemplateRef } from 'vue'

import { errorText } from '../api'
import { formProblems, type FormProblems, splitFullAddress } from '../outputs'
import { useBroadcast } from '../stores/broadcast'
import { useOutputs } from '../stores/outputs'
import { TEXTS } from '../texts'

const LABEL_LENGTH = 40

/** Номер подключения, 0 — новое. */
const { id } = defineProps<{ id: number }>()
const emit = defineEmits<{ close: [] }>()

const broadcast = useBroadcast()
const outputs = useOutputs()
const dialog = useTemplateRef('dialog')

const form = reactive(outputs.formOf(id))
const saved = { ...form }
const problems = ref<FormProblems>({})
const failure = ref('')
const keyVisible = ref(false)
const keyTaken = ref(false)
const startNow = ref(true)

const item = computed(() => outputs.items.find((output) => output.id === id))
const busy = computed(() => outputs.busy.includes(id))
const onAir = computed(() => item.value?.state === 'ok')
const startHint = computed(() => {
    if (!startNow.value) return 'Сюда он пойдёт, когда вы включите подключение.'
    return broadcast.running ? 'Он пойдёт сюда сразу.' : 'Он пойдёт сюда после старта.'
})
const hint = computed(() => {
    if (!id) return `Все подключения получают один и тот же эфир. ${startHint.value}`
    if (onAir.value && (form.server !== saved.server || form.key !== saved.key)) {
        return 'Это подключение ненадолго прервётся, остальные продолжат.'
    }
    return ''
})

/** Вставили адрес целиком — раскладываем по двум полям. */
function paste(event: ClipboardEvent) {
    const parts = splitFullAddress(event.clipboardData?.getData('text') ?? '')
    if (!parts) return

    event.preventDefault()
    Object.assign(form, parts)
    keyTaken.value = true
    problems.value = {}
}

async function submit() {
    // Адрес с ключом могли и набрать руками.
    const parts = form.key.trim() ? null : splitFullAddress(form.server)
    if (parts) Object.assign(form, parts)

    problems.value = formProblems(form, outputs.addressesExcept(id))
    failure.value = ''
    if (Object.keys(problems.value).length) {
        await nextTick()
        dialog.value?.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus()
        return
    }
    try {
        await outputs.save(id, form, startNow.value)
        dialog.value?.close()
    } catch (error) {
        failure.value = `Не сохранено: ${errorText(error)}`
    }
}

async function remove() {
    if (item.value && (await outputs.remove(item.value))) dialog.value?.close()
}

onMounted(() => dialog.value?.showModal())
</script>
<template>
    <dialog ref="dialog" class="outform" aria-labelledby="outform-title" @close="emit('close')">
        <form novalidate @submit.prevent="submit">
            <h2 id="outform-title">{{ id ? 'Подключение' : 'Новое подключение' }}</h2>
            <label>
                Название
                <input
                    v-model="form.label"
                    :maxlength="LABEL_LENGTH"
                    placeholder="Основной канал"
                    autocomplete="off"
                    :aria-invalid="!!problems.label"
                    aria-describedby="outform-label"
                />
            </label>
            <small id="outform-label" class="err">{{ problems.label }}</small>
            <label>
                Адрес сервера
                <input
                    v-model="form.server"
                    placeholder="rtmp://live.example.com/app"
                    inputmode="url"
                    autocomplete="off"
                    autocapitalize="off"
                    spellcheck="false"
                    :aria-invalid="!!problems.server"
                    aria-describedby="outform-server"
                    @paste="paste"
                />
            </label>
            <small id="outform-server" class="err">{{ problems.server }}</small>
            <label for="outform-key-input">Ключ трансляции</label>
            <span class="outform-key">
                <input
                    id="outform-key-input"
                    v-model="form.key"
                    placeholder="abcd-1234-efgh-5678"
                    :type="keyVisible ? 'text' : 'password'"
                    autocomplete="off"
                    autocapitalize="off"
                    spellcheck="false"
                    :aria-invalid="!!problems.key"
                    aria-describedby="outform-key"
                    @paste="paste"
                />
                <button type="button" class="pbtn" aria-controls="outform-key-input" @click="keyVisible = !keyVisible">
                    {{ keyVisible ? 'Скрыть' : 'Показать' }}
                </button>
            </span>
            <small id="outform-key" :class="{ err: problems.key }" role="status">
                {{ problems.key ?? (keyTaken ? 'Ключ взят из вставленного адреса' : '') }}
            </small>
            <label v-if="!id" class="outform-start">
                <input v-model="startNow" type="checkbox" />
                Включить сразу
            </label>
            <p v-if="hint">{{ hint }}</p>
            <p v-if="failure" class="outform-fail" role="alert">{{ failure }}</p>
            <div>
                <button v-if="item" type="button" class="pbtn outform-del" :disabled="busy" @click="remove">
                    {{ TEXTS.remove }}
                </button>
                <button type="button" class="pbtn" @click="dialog?.close()">{{ TEXTS.cancel }}</button>
                <button class="pbtn blue" :disabled="busy">{{ id ? 'Сохранить' : TEXTS.add }}</button>
            </div>
        </form>
    </dialog>
</template>
<style>
.pult .outform {
    user-select: text;
    .outform-key {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        gap: 8px;
        margin-top: 4px;
    }
    .outform-key input {
        margin-top: 0;
    }
    input[aria-invalid='true'] {
        border-color: #ff8d97;
    }
    small {
        display: block;
        margin-top: 4px;
        font-size: 13px;
        color: var(--muted);
    }
    small:empty {
        display: none;
    }
    small.err,
    .outform-fail {
        color: #ff8d97;
    }
    .outform-start {
        display: flex;
        align-items: center;
        gap: 10px;
        min-height: 40px;
        margin-top: 6px;
        cursor: pointer;
    }
    .outform-start input {
        flex: none;
        width: 18px;
        height: 18px;
        min-height: 0;
        margin: 0;
        accent-color: var(--accent);
    }
    .outform-del {
        margin-right: auto;
        color: #ff8d97;
    }
    @media (max-width: 720px), (pointer: coarse) {
        .pbtn {
            min-height: 42px;
        }
    }
}
</style>
