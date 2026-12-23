<script setup lang="ts">
import { computed, watch } from 'vue'

import { isPicture } from '../../media'
import { segmentIndexAt } from '../../schedule'
import { useBroadcast } from '../../stores/broadcast'
import { useMedia } from '../../stores/media'
import { useSchedule } from '../../stores/schedule'
import type { RibbonPoint } from '../../timeline'
import type { Clip } from '../../types'
import { useFrame } from '../../useFrame'
import { useStrip } from '../../useStrip'
import HoverFrame from '../media/HoverFrame.vue'
import StripFrame from '../media/StripFrame.vue'

/** Что идёт в эфире в это время: кадр ролика или заставки. Кадра нет — ничего, фон задаёт родитель. */
const props = defineProps<{ point: RibbonPoint }>()

const broadcast = useBroadcast()
const media = useMedia()
const schedule = useSchedule()

const place = computed(() => {
    const { date, seconds } = props.point
    const list = schedule.segmentsOf(date)
    const segment = list[segmentIndexAt(list, seconds)]
    if (!segment || segment.kind === 'live') return null
    const isFiller = segment.kind === 'filler'
    const source = segment.source || (isFiller ? broadcast.airFiller || broadcast.fillerSource : '')
    if (!source) return null
    const passed = seconds - segment.start
    if (!isFiller) return { source, seconds: (segment as Clip).in + passed }
    const length = media.allFiles.find(({ path }) => path === source)?.duration

    // Заставка повторяется, пока не кончится промежуток.
    return { source, seconds: length ? passed % length : 0 }
})
const picture = computed(() => {
    const { source } = place.value ?? {}

    return source !== undefined && isPicture({ fileName: source }) ? source : ''
})
const video = computed(() => (picture.value ? '' : (place.value?.source ?? '')))
const image = useFrame(() => picture.value)
const strip = useStrip(
    () => video.value,
    () => true,
)

watch(
    () => props.point.date,
    (date) => void schedule.load(date),
    { immediate: true },
)
</script>
<template>
    <img v-if="image" class="still" :src="image" alt="" />
    <template v-if="video">
        <StripFrame v-if="strip" :strip="strip" :seconds="place!.seconds" />
        <HoverFrame :file="{ path: video }" :seconds="place!.seconds" />
    </template>
</template>
