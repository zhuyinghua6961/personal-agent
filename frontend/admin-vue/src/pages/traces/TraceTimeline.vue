<script setup lang="ts">
import { computed, ref } from 'vue';
import { AlertCircle, Clock3 } from 'lucide-vue-next';
import { dateTime, durationLabel, lanes, statusLabel, timeValue, type TraceEvent } from './trace';

const props = defineProps<{
  groups: { id: string; number: number; queuedAt: string; events: TraceEvent[] }[];
  visibleEvents: ReadonlySet<string>;
  activeRound: string;
  activeEvent?: string;
}>();
defineEmits<{ round: [id: string]; event: [id: string] }>();
const scroller = ref<HTMLElement>();

function reveal(id: string) {
  const panel = scroller.value?.querySelector<HTMLElement>(`[data-round="${CSS.escape(id)}"]`);
  if (!panel || !scroller.value) return;
  const labelWidth = scroller.value.querySelector<HTMLElement>('.timeline-labels')?.offsetWidth ?? 0;
  const columnWidth = panel.offsetWidth;
  const availableWidth = scroller.value.clientWidth - labelWidth;
  const previous = Math.max(0, Math.floor((availableWidth - columnWidth) / (2 * columnWidth)));
  scroller.value.scrollTo({ left: panel.offsetLeft - labelWidth - previous * columnWidth });
}
defineExpose({ reveal });

const segments = computed(() => props.groups.map(group => {
  const timed = group.events.flatMap(event => {
    const start = timeValue(event.start);
    if (start === undefined) return [];
    const finish = timeValue(event.finish) ?? start + Math.max(0, event.duration ?? 0);
    return [{ event, start, finish: Math.max(start, finish) }];
  }).sort((a, b) => a.start - b.start);
  const start = Math.min(timeValue(group.queuedAt) ?? Infinity, timed[0]?.start ?? Infinity);
  const end = timed.reduce((latest, entry) => Math.max(latest, entry.finish), Number.isFinite(start) ? start : 0);
  const range = Math.max(1, end - start);
  const positions = lanes.map(lane => {
    const rowEnds: number[] = [];
    const bars = timed.filter(({ event }) => event.lane === lane.id).map(({ event, start: at, finish }) => {
      const x = (at - start) / range * 100;
      const width = (finish - at) / range * 100;
      // Reserve enough space for the minimum clickable width when events overlap.
      const right = x + Math.max(width, 10);
      let row = rowEnds.findIndex(prior => prior <= x);
      if (row < 0) row = rowEnds.length;
      rowEnds[row] = right;
      return { event, row, x, width };
    });
    return { id: lane.id, bars, rows: Math.max(1, rowEnds.length) };
  });
  return {
    ...group, positions, range: Number.isFinite(start) ? end - start : 0,
    undated: group.events.filter(event => timeValue(event.start) === undefined),
  };
}));
const eventLabel = (event: TraceEvent) => [event.label, event.status && statusLabel(event.status),
  event.duration != null && durationLabel(event.duration)].filter(Boolean).join(' · ');
</script>

<template>
  <section class="timeline" aria-labelledby="trace-timeline-title">
    <header class="timeline-heading">
      <h2 id="trace-timeline-title">时间轴</h2>
      <p><Clock3 :size="13" aria-hidden="true" />各轮独立刻度 · 横向滚动查看</p>
    </header>
    <div ref="scroller" class="timeline-scroll" role="region" tabindex="0" aria-label="横向时间轴">
      <div class="timeline-labels">
        <div class="timeline-label-head">轮次</div>
        <div class="timeline-label-scale">经过时间</div>
        <div v-for="lane in lanes" :key="lane.id" class="timeline-label" :data-lane="lane.id">
          <span aria-hidden="true"></span>{{ lane.label }}
        </div>
        <div class="timeline-label timeline-untimed-label">未记录时间</div>
      </div>
      <div v-for="segment in segments" :key="segment.id" :data-round="segment.id" class="timeline-round"
        :class="{ 'current-round': segment.id === activeRound }">
        <button class="timeline-round-button" type="button" :disabled="!segment.events.some(event => visibleEvents.has(event.id))"
          :aria-current="segment.id === activeRound ? 'true' : undefined"
          @click="$emit('round', segment.id)">
          <strong>第 {{ segment.number }} 轮</strong>
          <time v-if="timeValue(segment.queuedAt) !== undefined" :datetime="segment.queuedAt">{{ dateTime(segment.queuedAt) }}</time>
          <span v-else>时间未记录</span>
        </button>
        <div class="timeline-scale">
          <span>{{ durationLabel(0) }}</span><span v-if="segment.range > 0">{{ durationLabel(segment.range / 2) }}</span>
          <span v-if="segment.range > 0">{{ durationLabel(segment.range) }}</span>
        </div>
        <div v-for="lane in segment.positions" :key="lane.id" class="timeline-lane" :data-lane="lane.id">
          <div class="timeline-plot" :style="{ '--rows': lane.rows }">
            <div v-for="bar in lane.bars" v-show="visibleEvents.has(bar.event.id)" :key="bar.event.id"
              class="timeline-interval"
              :class="{ failed: bar.event.status === 'failed', running: bar.event.status === 'running', 'point-event': !bar.width }"
              :style="{ '--start': bar.x + '%', '--extent': bar.width + '%', '--row': bar.row }">
              <button type="button" class="timeline-bar" :aria-label="eventLabel(bar.event)" :title="eventLabel(bar.event)"
                :aria-current="bar.event.id === activeEvent ? 'true' : undefined" @click="$emit('event', bar.event.id)">
                <AlertCircle v-if="bar.event.status === 'failed'" :size="13" aria-hidden="true" />
                <span v-if="bar.width >= 22">
                  {{ bar.event.label }}<template v-if="bar.width >= 42 && ['failed', 'running'].includes(bar.event.status ?? '')"> · {{ statusLabel(bar.event.status) }}</template>
                </span>
              </button>
            </div>
          </div>
        </div>
        <div class="timeline-untimed">
          <button v-for="event in segment.undated" v-show="visibleEvents.has(event.id)" :key="event.id" :data-lane="event.lane" class="compact"
            type="button" :class="{ failed: event.status === 'failed' }" :aria-label="eventLabel(event)"
            :aria-current="event.id === activeEvent ? 'true' : undefined" @click="$emit('event', event.id)">
            <AlertCircle v-if="event.status === 'failed'" :size="13" aria-hidden="true" />{{ event.label }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.timeline { background: var(--surface); border-block-end: 1px solid var(--divider); }
.timeline-heading { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 4px 16px; padding: 12px 20px 8px; }
.timeline-heading p { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }
.timeline-scroll {
  position: relative; display: grid; grid-template: auto auto repeat(3, auto) auto / 86px;
  grid-auto-flow: column; grid-auto-columns: minmax(330px, 1fr);
  overflow: auto; overscroll-behavior: contain; max-height: 33dvh; scroll-padding-inline-start: 90px;
}
.timeline-scroll:focus-visible { outline-offset: -3px; }
.timeline-labels, .timeline-round { display: grid; grid-row: 1 / -1; grid-template-rows: subgrid; min-width: 0; }
.timeline-labels { position: sticky; inset-inline-start: 0; z-index: 2; background: var(--rail); font-size: 12px; color: var(--muted); }
.timeline-labels > div { display: flex; align-items: center; padding: 0 10px; border-block-start: 1px solid var(--divider); white-space: nowrap; }
.timeline-label-head { font-weight: 650; color: var(--ink); }
.timeline-label > span { flex: none; margin-inline-end: 6px; width: 7px; height: 7px; border-radius: 50%; background: var(--lane-ink); }
.timeline-round { border-inline-start: 1px solid var(--divider); }
.timeline-round > * { border-block-start: 1px solid var(--divider); }
.timeline-round-button {
  justify-content: space-between; padding-inline: 14px; border-radius: 0; border-inline: 0; border-block-end: 0;
  min-height: 34px; font-size: 13px; background: var(--canvas);
}
.current-round .timeline-round-button { background: var(--accent-soft); color: var(--accent-hover); }
.timeline-round-button time, .timeline-round-button span { color: var(--muted); font-weight: 400; font-size: 12px; font-variant-numeric: tabular-nums; }
.timeline-scale {
  display: grid; grid-template-columns: repeat(3, 1fr); align-items: center; padding: 3px 34px 3px 14px;
  min-height: 23px; color: var(--muted); background: var(--canvas); font-size: 11px; font-variant-numeric: tabular-nums;
}
.timeline-scale span:nth-child(2) { justify-self: center; }
.timeline-scale span:nth-child(3) { justify-self: end; }
.timeline-lane { padding: 3px 34px 3px 14px; }
.timeline-plot {
  position: relative; min-height: calc(var(--rows) * 27px);
  border-inline: 1px solid var(--divider);
  background: linear-gradient(to right, transparent calc(50% - .5px), var(--divider) 50%, transparent calc(50% + .5px));
}
.timeline-interval {
  position: absolute; inset-inline-start: var(--start); inset-block-start: calc(var(--row) * 27px + 1px);
  width: var(--extent); height: 25px; border-radius: 4px; background: var(--lane-fill); color: var(--lane-ink);
}
.timeline-interval.point-event::before { content: ''; position: absolute; inset: 6px auto 6px 0; width: 2px; background: currentColor; }
.timeline-interval.running { outline: 1px dashed currentColor; outline-offset: -1px; }
.timeline-bar {
  position: absolute; inset: 0 auto 0 0; justify-content: start; gap: 4px; width: max(24px, 100%);
  height: 25px; min-height: 25px; padding: 0 5px; border-color: transparent;
  border-radius: 4px; background: transparent; color: inherit; font-size: 11px;
}
.timeline-bar span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.timeline-bar:hover:enabled { border-color: currentColor; background: transparent; }
.timeline-untimed button:hover:enabled { border-color: currentColor; background: var(--lane-fill); }
.timeline-bar[aria-current], .timeline-untimed button[aria-current] { outline: 2px solid var(--focus-ring); outline-offset: 1px; }
.timeline-untimed { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; min-height: 35px; padding: 4px 14px; background: var(--canvas); }
.timeline-untimed button { min-height: 25px; padding-block: 2px; font-size: 11px; color: var(--lane-ink); background: var(--lane-fill); border-color: transparent; }
.timeline-interval.failed, .timeline-untimed button.failed { color: var(--danger-ink); background: var(--danger-surface); }
@media (max-width: 720px) {
  .timeline-heading { padding-inline: 12px; }
  .timeline-scroll { grid-auto-columns: 305px; grid-template-columns: 78px; scroll-padding-inline-start: 82px; }
  .timeline-labels > div { padding-inline: 7px; }
}
</style>
