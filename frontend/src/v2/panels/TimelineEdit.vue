<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'

import { useConfig } from '@/stores/config'
import { parseTimer, timer } from '../format'
import RemoveButton from '../RemoveButton.vue'
import { type ClipEdge, DAY_SECONDS, isReservation } from '../schedule'
import { useBroadcast } from '../stores/broadcast'
import { useSchedule } from '../stores/schedule'
import { TEXTS } from '../texts'
import type { Clip } from '../types'

const props = defineProps<{ clip: Clip; date: string }>()

const broadcast = useBroadcast()
const schedule = useSchedule()
const config = useConfig()
const { id } = props.clip
// День могут сменить раньше, чем применится набранное: правка относится к прежнему.
const { date } = props
/** Что набрано, но ещё не применено. Браузер шлёт change после каждой цифры, поэтому ждём Enter или ухода из поля. */
const typedTime = ref<string | null>(null)
const typedMinutes = ref<string | null>(null)
/** Место в файле, с которого и до которого играть ролик. */
const typedEdge = ref<Record<ClipEdge, string | null>>({ start: null, end: null })
/** Куда встал ролик, когда набранное время было занято. Пояснение живёт до следующей правки. */
const movedTo = ref<number | null>(null)

const disabled = computed(() => !schedule.canEdit || schedule.isLocked(props.clip, date))
/** Края ролика в эфире меняются, пока эфиру можно дать команду. */
const airing = computed(
    () => schedule.isOnAir(props.clip, date) && removeHint.value === undefined && schedule.editHint === undefined,
)
const edgesDisabled = computed(() => disabled.value && !airing.value)
const removeHint = computed(() => schedule.removeHint(props.clip, date))
const lockReason = computed(() => schedule.lockReason(props.clip, date))
const time = computed(() => schedule.timeText(props.clip.start))
const minutes = computed(() => String(Math.round(props.clip.duration / 60)))

const edges = computed(() => [
    { edge: 'start' as const, label: 'Играть с', hint: 'С какого места играть ролик', value: timer(props.clip.in) },
    { edge: 'end' as const, label: 'по', hint: 'До какого места играть ролик', value: timer(props.clip.out) },
])

/** Почему OBS не попадёт в эфир. Пусто — всё готово. */
const ingestProblem = computed(() => {
    const listeners = config.playout.ingest?.listeners

    if (!listeners || !isReservation(props.clip)) return ''
    const enabled = listeners.filter((listener) => listener.enabled)

    if (!enabled.length) return 'Приём выключен, OBS не подключится'
    return enabled.some((listener) => listener.auto_takeover) ? '' : 'Приём не выйдет в эфир сам'
})

function applyTime() {
    const typed = typedTime.value

    typedTime.value = null
    if (!typed || typed === time.value) return
    const [hours = 0, mins = 0] = typed.split(':').map(Number)
    const wanted = (hours * 3600 + mins * 60 - broadcast.dayStart + DAY_SECONDS) % DAY_SECONDS
    const start = schedule.move(id, wanted, date)

    movedTo.value = start === wanted ? null : start
}

function applyMinutes() {
    const typed = Number(typedMinutes.value)

    typedMinutes.value = null
    if (!typed || String(typed) === minutes.value) return
    schedule.resize(id, typed * 60, date)
}

function applyEdge(edge: ClipEdge) {
    const typed = typedEdge.value[edge]
    const { clip } = props
    const seconds = parseTimer(typed ?? '')

    typedEdge.value[edge] = null
    if (seconds !== null && edge === 'start' && airing.value) return void schedule.seek(id, () => seconds, date)
    if (seconds === null || timer(seconds) === timer(edge === 'start' ? clip.in : clip.out)) return
    schedule.trim(id, edge, clip.start + seconds - clip.in, date)
}

function reset() {
    typedTime.value = typedMinutes.value = null
    typedEdge.value = { start: null, end: null }
}

function apply() {
    applyTime()
    applyMinutes()
    applyEdge('start')
    applyEdge('end')
}

function leave(event: KeyboardEvent) {
    // Иначе тот же Enter нажал бы «Отмена» в вопросе, который откроется.
    event.preventDefault()
    if (event.key === 'Escape') reset()
    ;(event.target as HTMLElement).blur()
}

const read = (event: Event) => (event.target as HTMLInputElement).value

watch(
    () => props.clip.start,
    (start) => start !== movedTo.value && (movedTo.value = null),
)
// Заблокированное поле не сообщает об уходе из него, и набранное осталось бы висеть.
watch([disabled, edgesDisabled], ([time, edge]) => {
    if (time) typedTime.value = typedMinutes.value = null
    if (edge) typedEdge.value = { start: null, end: null }
})
onBeforeUnmount(apply)
</script>
<template>
    <div class="edit">
        <b :title="clip.name">{{ clip.name }}</b>
        <input
            type="time"
            aria-label="Время начала"
            :value="typedTime ?? time"
            :disabled="disabled"
            :title="schedule.editHint"
            @input="typedTime = read($event)"
            @blur="applyTime"
            @keydown.enter="leave"
            @keydown.esc="leave"
        />
        <template v-if="clip.kind === 'clip'">
            <label v-for="{ edge, label, hint, value } in edges" :key="edge">
                {{ label }}
                <input
                    type="text"
                    class="num"
                    inputmode="text"
                    autocomplete="off"
                    :aria-label="hint"
                    :title="schedule.editHint ?? `${hint}: часы, минуты, секунды`"
                    :value="typedEdge[edge] ?? value"
                    :disabled="edgesDisabled"
                    @input="typedEdge[edge] = read($event)"
                    @blur="applyEdge(edge)"
                    @keydown.enter="leave"
                    @keydown.esc="leave"
                />
            </label>
        </template>
        <label v-if="clip.kind === 'live'">
            <input
                type="number"
                min="5"
                step="5"
                inputmode="numeric"
                aria-label="Длина в минутах"
                :value="typedMinutes ?? minutes"
                :disabled="disabled"
                @input="typedMinutes = read($event)"
                @blur="applyMinutes"
                @keydown.enter="leave"
                @keydown.esc="leave"
            />
            мин
        </label>
        <span class="del">
            <RemoveButton
                v-if="lockReason !== TEXTS.past"
                class="ic"
                :name="clip.name"
                :hint="removeHint"
                :disabled="removeHint !== undefined"
                @click="schedule.remove(id)"
            />
            <span v-if="lockReason">{{ lockReason }}</span>
        </span>
    </div>
    <span v-if="movedTo !== null && typedTime === null" class="msg" role="status">
        Занято, поставлено на {{ schedule.timeText(movedTo) }}
    </span>
    <span v-else-if="ingestProblem" class="msg">
        {{ ingestProblem }}.
        <RouterLink
            v-if="broadcast.canControl"
            :to="{ path: '/configure/ingest', query: { channel: broadcast.channel } }"
            >Открыть «Приём»</RouterLink
        >
    </span>
</template>
<style>
.pult {
    .edit {
        > b {
            flex: 0 1 auto;
            min-width: 36px;
        }
        input {
            color: var(--ink);
        }
        input[type='number'] {
            width: 64px;
        }
        input[type='text'] {
            width: 78px;
        }
        label,
        .del {
            flex: none;
        }
        .del {
            display: flex;
            gap: 6px;
            align-items: center;
            color: var(--muted);
            font-size: 14px;
        }
        .del .ic {
            color: var(--ink);
        }
    }
    .edit + .msg a {
        color: inherit;
        text-decoration: underline;
    }
    @container (max-width:960px) {
        .tb {
            flex-wrap: wrap;
        }
        .edit {
            flex: 1 1 300px;
        }
        /* У прямого эфира есть ещё поле длины. */
        .edit:has(input[type='number']) {
            flex-basis: 350px;
        }
        /* У ролика — два поля обрезки. */
        .edit:has(input[type='text']) {
            flex-basis: 510px;
        }
        .edit ~ .sp {
            display: none;
        }
        .edit ~ .zoom {
            margin-left: auto;
        }
        .edit + .msg {
            order: 10;
            width: 100%;
            padding: 4px 6px;
        }
    }
    @container (max-width:560px) {
        .edit,
        .edit:has(input[type='number']) {
            flex: none;
        }
        .edit:has(input[type='text']) {
            flex: none;
            flex-wrap: wrap;

            > b {
                flex: 1 0 40%;
            }
        }
        .edit input {
            min-height: 40px;
        }
        .edit label {
            gap: 5px;
        }
        .edit + .msg a {
            display: inline-block;
            padding: 10px 0;
        }
    }
}
</style>
