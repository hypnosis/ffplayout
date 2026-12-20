<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

import GenericModal from '@/components/utils/GenericModal.vue'
import { collapseMiddle } from '@/composables/pastRecordings'
import { usePastRecordings, type PastRecordingFile, type RemovalResult } from '@/composables/usePastRecordings'

const props = defineProps<{ files: PastRecordingFile[] }>()
const emit = defineEmits<{ close: []; continue: []; removed: [] }>()

const { t, locale } = useI18n()
const { remove } = usePastRecordings()

const selected = ref(new Set(props.files.map((file) => file.path)))
const expanded = ref(false)
const busy = ref(false)
const error = ref('')
const result = ref<RemovalResult>()

const parts = computed(() => collapseMiddle(props.files))
const shown = computed(() => (expanded.value ? props.files : parts.value.head))
const chosen = computed(() => props.files.filter((file) => selected.value.has(file.path)))
const chosenInMiddle = computed(() => parts.value.middle.filter((file) => selected.value.has(file.path)).length)

function formatSize(files: PastRecordingFile[]): string {
    const bytes = files.reduce((sum, file) => sum + file.size, 0)
    const gigabytes = bytes >= 1e9
    return new Intl.NumberFormat(locale.value, {
        style: 'unit',
        unit: gigabytes ? 'gigabyte' : 'megabyte',
        maximumFractionDigits: 1,
    }).format(bytes / (gigabytes ? 1e9 : 1e6))
}

function formatDate(date: string): string {
    return new Intl.DateTimeFormat(locale.value, { day: '2-digit', month: '2-digit', timeZone: 'UTC' }).format(
        new Date(`${date}T00:00:00Z`),
    )
}

function toggle(path: string) {
    if (!selected.value.delete(path)) selected.value.add(path)
}

function close() {
    if (!busy.value) emit('close')
}

async function removeChosen() {
    busy.value = true
    error.value = ''
    try {
        result.value = await remove(chosen.value)
        emit('removed')
    } catch (reason) {
        error.value = reason instanceof Error ? reason.message : String(reason)
    } finally {
        busy.value = false
    }
}
</script>
<template>
    <GenericModal :show="true" :title="t('media.past.title')" :modal-action="close" :hide-buttons="true">
        <div class="w-140 max-w-full">
            <template v-if="!result">
                <ul class="max-h-[55vh] overflow-y-auto border-y border-base-content/20">
                    <template v-for="(group, index) in [shown, expanded ? [] : parts.tail]" :key="index">
                        <li v-if="index === 1 && parts.middle.length && !expanded">
                            <button
                                class="w-full px-2 py-2.5 text-start cursor-pointer bg-base-300 hover:bg-base-300/50"
                                @click="expanded = true"
                            >
                                <i class="bi-chevron-expand me-2" />
                                {{ t('media.past.more', { n: parts.middle.length }, parts.middle.length) }}
                                <span v-if="chosenInMiddle < parts.middle.length" class="text-base-content/70">
                                    · {{ t('media.past.chosen', { n: chosenInMiddle }) }}
                                </span>
                            </button>
                        </li>
                        <li v-for="file in group" :key="file.path" class="border-b border-base-content/10">
                            <label class="flex items-start gap-3 px-2 py-2 cursor-pointer">
                                <input
                                    type="checkbox"
                                    class="checkbox checkbox-sm mt-0.5"
                                    :checked="selected.has(file.path)"
                                    :disabled="busy"
                                    @change="toggle(file.path)"
                                />
                                <span class="grow min-w-0">
                                    <span class="block wrap-anywhere">{{ file.path }}</span>
                                    <span class="block text-sm text-base-content/70">
                                        {{ t('media.past.aired', { date: formatDate(file.date) }) }}
                                    </span>
                                </span>
                                <span class="shrink-0 tabular-nums">{{ formatSize([file]) }}</span>
                            </label>
                        </li>
                    </template>
                </ul>

                <p class="mt-3">
                    {{ t('media.past.frees', { size: formatSize(chosen) }) }}
                    {{ t('media.past.final') }}
                </p>
                <p v-if="error" class="mt-2 text-error" role="alert">{{ t('media.past.failed') }} {{ error }}</p>

                <div class="flex justify-end gap-2 mt-4">
                    <button class="btn btn-sm" :disabled="busy" @click="emit('continue')">
                        {{ t('media.past.later') }}
                    </button>
                    <button class="btn btn-sm btn-error" :disabled="busy || !chosen.length" @click="removeChosen">
                        <span v-if="busy" class="loading loading-spinner loading-xs" />
                        {{ t('media.past.remove', { n: chosen.length }, chosen.length) }}
                    </button>
                </div>
            </template>

            <template v-else>
                <div class="max-h-[55vh] overflow-y-auto" role="status">
                    <template v-if="result.removed.length">
                        <p class="font-bold">{{ t('media.past.removed', { size: formatSize(result.removed) }) }}</p>
                        <ul class="mt-1 mb-3">
                            <li v-for="file in result.removed" :key="file.path" class="wrap-anywhere">
                                <i class="bi-check-lg text-success" /> {{ file.path }}
                            </li>
                        </ul>
                    </template>
                    <template v-if="result.kept.length">
                        <p class="font-bold">{{ t('media.past.kept') }}</p>
                        <ul class="mt-1">
                            <li
                                v-for="{ file, date, error: reason } in result.kept"
                                :key="file.path"
                                class="wrap-anywhere"
                            >
                                <i class="bi-exclamation-triangle text-warning" /> {{ file.path }} —
                                {{ date ? t('media.past.scheduled', { date: formatDate(date) }) : reason }}
                            </li>
                        </ul>
                    </template>
                </div>
                <div class="flex justify-end mt-4">
                    <button class="btn btn-sm btn-primary" @click="emit('continue')">
                        {{ t('media.past.toUpload') }}
                    </button>
                </div>
            </template>
        </div>
    </GenericModal>
</template>
