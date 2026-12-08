<script setup lang="ts">
import type Hls from 'hls.js';
import { activeSubtitleTrack, selectSubtitleTrack, subtitleTrackOptions, subtitlePreference, subtitlePreferenceKey, subtitleEvents, type SubtitleTrackOption } from '../../services/subtitleTracks';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { ArrowLeft, LockKeyhole, UnlockKeyhole, ListVideo, MessageSquareText, SlidersHorizontal, Expand, Shrink, Pause, Play, RotateCcw, RotateCw, Sun, Volume2, VolumeX } from '@lucide/vue';

const props = withDefaults(defineProps<{ video: HTMLVideoElement; expanded: boolean; rotation?: number; brightness?: number; loading?: boolean; desktop?: boolean; danmakuEnabled?: boolean; hasEpisodes?: boolean; title?: string; episodeTitle?: string; pictureFit?: 'contain' | 'cover'; hls?: Hls | null; username?: string }>(), { hasEpisodes: true });
const emit = defineEmits<{ (e: 'fullscreen'): void; (e: 'danmaku'): void; (e: 'back'): void; (e: 'picture-fit'): void; (e: 'episodes'): void; (e: 'settings'): void; (e: 'lock-change', value: boolean): void; (e: 'brightness', value: number): void }>();
const visible = ref(true);
const paused = ref(true);
const muted = ref(false);
const volume = ref(1);
const time = ref(0);
const duration = ref(0);
const scrubbing = ref(false);
const bufferedTrack = ref('');
const fullscreenLabel = computed(() => props.desktop
  ? (props.expanded ? '退出全屏' : '全屏播放')
  : (props.expanded ? '返回竖屏' : '横屏播放'));
const seekSliderStyle = computed(() => {
  if (duration.value <= 0) return {};
  const played = Math.min(100, Math.max(0, (time.value / duration.value) * 100));
  return { '--played': `${played}%`, '--seek-buffered': bufferedTrack.value || undefined };
});
const notice = ref('');
const seekNotice = ref('');
const subtitles = ref<SubtitleTrackOption[]>([]);
const subtitle = ref('off');
const speed = ref(1);
const locked = ref(false);
const boosted = ref(false);
type GestureKind = 'brightness' | 'volume';
const swipeEnabled = computed(() => props.expanded && !props.desktop && !locked.value && !props.loading);
const swipeFeedback = ref<{ kind: GestureKind; level?: number }>();
const clamp = (value: number, min = 0, max = 1) => Math.max(min, Math.min(max, value));
const rates = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
const rateKey = () => 'misty_playback_speed:' + (props.username || 'guest');
function changeSpeed(event: Event) {
  const value = Number((event.target as HTMLSelectElement).value);
  if (!rates.includes(value)) return;
  speed.value = value;
  props.video.defaultPlaybackRate = value;
  props.video.playbackRate = value;
  try { localStorage.setItem(rateKey(), String(value)); } catch { /* Continue without saving. */ }
  reveal();
}
watch(locked, value => emit('lock-change', value));
let timer: ReturnType<typeof setTimeout> | undefined;
let seekNoticeTimer: ReturnType<typeof setTimeout> | undefined;
let swipeTimer: ReturnType<typeof setTimeout> | undefined;
let release = () => {};
const clearSwipeFeedback = () => { clearTimeout(swipeTimer); swipeFeedback.value = undefined; };
const clock = (value: number) => {
  const seconds = Math.max(0, Math.floor(value || 0));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};
function reveal() {
  visible.value = true;
  clearTimeout(timer);
  if (!props.video.paused && !scrubbing.value && !locked.value) timer = setTimeout(() => { visible.value = false; }, 3500);
}
async function togglePlay() {
  notice.value = '';
  try {
    if (props.video.paused) await props.video.play(); else props.video.pause();
  } catch { notice.value = '未能开始播放，请再试一次'; }
  reveal();
}
function preview(event: Event) {
  scrubbing.value = true;
  time.value = Number((event.target as HTMLInputElement).value);
  seekNotice.value = `${clock(time.value)} / ${clock(duration.value)}`;
  clearTimeout(seekNoticeTimer);
  reveal();
}
function seek() {
  if (!scrubbing.value) return;
  props.video.currentTime = Math.max(0, Math.min(duration.value, time.value));
  scrubbing.value = false;
  seekNotice.value = '';
  reveal();
}
function seekBy(seconds: number) {
  const video = props.video;
  if (locked.value || !Number.isFinite(video.duration) || video.duration <= 0) return;
  const position = Number.isFinite(video.currentTime) ? video.currentTime : 0;
  const target = Math.max(0, Math.min(video.duration, position + seconds));
  try {
    video.currentTime = target;
    scrubbing.value = false;
    time.value = target;
    notice.value = '';
    seekNotice.value = target === position ? (target === 0 ? '已到片头' : '已到片尾') : `${seconds > 0 ? '快进' : '快退'} ${Math.round(Math.abs(target - position))} 秒`;
    clearTimeout(seekNoticeTimer);
    seekNoticeTimer = setTimeout(() => { seekNotice.value = ''; }, 1400);
  } catch { notice.value = '暂时无法跳转，请稍候重试'; }
  reveal();
}
function toggleMute() {
  const unmute = muted.value;
  props.video.muted = !unmute;
  if (unmute && props.video.volume === 0) props.video.volume = 1;
}
function changeVolume(event: Event) {
  props.video.volume = Number((event.target as HTMLInputElement).value);
  props.video.muted = props.video.volume === 0;
  reveal();
}
function selectSubtitle(event: Event) {
  const id = (event.target as HTMLSelectElement).value;
  const option = subtitles.value.find(item => item.id === id);
  try { localStorage.setItem(subtitlePreferenceKey(props.username), subtitlePreference(option)); } catch { /* Keep the selected track. */ }
  selectSubtitleTrack(props.video, props.hls, id);
  reveal();
}

function readBufferedTrack(ranges: TimeRanges, total: number) {
  if (total <= 0) return '';
  const stops: string[] = [];
  for (let i = 0; i < ranges.length; i++) {
    const start = clamp(ranges.start(i) / total);
    const end = clamp(ranges.end(i) / total);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const from = `${(start * 100).toFixed(3)}%`;
    const to = `${(end * 100).toFixed(3)}%`;
    stops.push(`transparent ${from}`, `var(--seek-buffer-color) ${from} ${to}`, `transparent ${to}`);
  }
  return stops.length ? `linear-gradient(to right, ${stops.join(', ')})` : '';
}

watch([() => props.video, () => props.hls] as const, ([video, hls]) => {
  release();
  scrubbing.value = false; notice.value = ''; seekNotice.value = '';
  const sync = () => {
    paused.value = video.paused; muted.value = video.muted || video.volume === 0; volume.value = video.volume;
    duration.value = Number.isFinite(video.duration) ? video.duration : 0;
    if (!scrubbing.value) time.value = video.currentTime || 0;
    bufferedTrack.value = readBufferedTrack(video.buffered, duration.value);
  };
  const resetBuffer = () => { bufferedTrack.value = ''; };
  const syncTracks = () => {
    subtitles.value = subtitleTrackOptions(video, hls);
    subtitle.value = activeSubtitleTrack(video, hls);
  };
  const videoPoint = ({ clientX, clientY }: MouseEvent) => {
    const rect = video.getBoundingClientRect();
    if (props.rotation === 90) {
      return { x: clientY - rect.top, y: rect.left + rect.width - clientX, width: rect.height, height: rect.width };
    }
    if (props.rotation === -90) {
      return { x: rect.top + rect.height - clientY, y: clientX - rect.left, width: rect.height, height: rect.width };
    }
    return { x: clientX - rect.left, y: clientY - (rect.top || 0), width: rect.width, height: rect.height };
  };
  const playback = () => { if (video.paused) cancelPress(); sync(); reveal(); };
  let pressTimer: ReturnType<typeof setTimeout> | undefined;
  let initialRate = 1;
  let suppressTap = false;
  let touchTapPending = false;
  let pointerId: number | undefined;
  let swipe: { kind: GestureKind; initial: number; distance: number } | undefined;
  let canAdjustVolume: boolean | undefined;
  const setSwipeVolume = (level: number) => {
    try {
      if (canAdjustVolume === undefined) {
        // Probe a middle level without touching the playing video. Support for
        // mute/unmute alone does not mean volume can be changed continuously.
        const probe = video.ownerDocument.createElement('video');
        probe.volume = 0.5;
        canAdjustVolume = Math.abs(probe.volume - 0.5) <= .01;
      }
      if (!canAdjustVolume) return false;
      video.volume = level;
      canAdjustVolume = Math.abs(video.volume - level) <= .01;
      if (!canAdjustVolume) return false;
      video.muted = level === 0;
      volume.value = video.volume;
      muted.value = video.muted;
      return true;
    } catch {
      canAdjustVolume = false;
      return false;
    }
  };
  let previousTouchTap: { at: number; x: number; y: number } | undefined;
  let origin = { x: 0, y: 0 };
  const endPress = () => {
    clearTimeout(pressTimer);
    if (boosted.value) { video.playbackRate = initialRate; boosted.value = false; suppressTap = true; }
  };
  const cancelPress = () => { endPress(); touchTapPending = false; previousTouchTap = undefined; swipe = undefined; clearSwipeFeedback(); };
  const startPress = (event: PointerEvent) => {
    if (event.pointerType === 'mouse') { video.focus({ preventScroll: true }); reveal(); return; }
    if (event.cancelable) event.preventDefault();
    if (event.isPrimary === false) { cancelPress(); return; }
    endPress(); touchTapPending = false; swipe = undefined; clearSwipeFeedback();
    suppressTap = false;
    touchTapPending = true;
    pointerId = event.pointerId;
    const start = videoPoint(event);
    origin = { x: start.x, y: start.y };
    if (locked.value || video.paused || (event.button !== undefined && event.button !== 0)) return;
    pressTimer = setTimeout(() => {
      if (locked.value || video.paused || !touchTapPending) return;
      initialRate = video.playbackRate || 1;
      video.playbackRate = Math.max(2, initialRate);
      boosted.value = true;
      reveal();
    }, 450);
  };
  const movePress = (event: PointerEvent) => {
    if (event.pointerType === 'mouse') { reveal(); return; }
    if (event.pointerId !== pointerId || (!touchTapPending && !swipe)) return;
    const frame = videoPoint(event);
    const dx = Math.abs(frame.x - origin.x);
    const dy = origin.y - frame.y;
    if (!swipe) {
      const distance = Math.abs(dy);
      if (distance < 14 && dx < 14) return;
      if (!swipeEnabled.value || boosted.value || distance < dx * 1.3) { cancelPress(); return; }
      if (!frame.width || !frame.height) { cancelPress(); return; }
      const kind = origin.x < frame.width / 2 ? 'brightness' : 'volume';
      const initial = kind === 'brightness' ? props.brightness ?? 1 : video.muted ? 0 : video.volume;
      swipe = { kind, initial, distance: clamp(frame.height * .72, 170, 360) };
      endPress(); touchTapPending = false; previousTouchTap = undefined;
    }
    if (event.cancelable) event.preventDefault();
    const delta = dy / swipe.distance;
    if (swipe.kind === 'brightness') {
      const level = Math.round(clamp(swipe.initial + delta, .2, 1) * 100) / 100;
      emit('brightness', level);
      swipeFeedback.value = { kind: 'brightness', level };
    } else {
      const level = Math.round(clamp(swipe.initial + delta) * 100) / 100;
      swipeFeedback.value = { kind: 'volume', ...(setSwipeVolume(level) ? { level: video.volume } : {}) };
    }
  };
  const tap = () => {
    if (locked.value) { reveal(); return; }
    if (suppressTap) { suppressTap = false; return; }
    if (visible.value && !video.paused) visible.value = false; else reveal();
  };
  const finishPress = (event: PointerEvent) => {
    if (event.pointerType === 'mouse' || event.pointerId !== pointerId) return;
    if (swipe) {
      swipe = undefined;
      clearTimeout(swipeTimer);
      swipeTimer = setTimeout(clearSwipeFeedback, 1300);
      return;
    }
    const tapped = touchTapPending;
    const held = boosted.value;
    endPress(); touchTapPending = false;
    // touchstart is cancelled below, so touch taps need their own control toggle.
    if (!tapped) return;
    if (held) { previousTouchTap = undefined; suppressTap = false; return; }
    const previous = previousTouchTap;
    const at = Date.now();
    if (!locked.value && previous && at - previous.at < 280
      && Math.abs(event.clientX - previous.x) + Math.abs(event.clientY - previous.y) < 24) {
      previousTouchTap = undefined;
      doubleTap(event);
    } else {
      previousTouchTap = { at, x: event.clientX, y: event.clientY };
      tap();
    }
  };
  const leavePress = () => { if (touchTapPending || swipe || boosted.value) cancelPress(); };
  const preventNativeTouch = (event: TouchEvent) => {
    if (event.cancelable) event.preventDefault();
    if (event.touches.length !== 1) cancelPress();
  };
  const click = (event: MouseEvent) => {
    const pointerType = (event as PointerEvent).pointerType;
    if (!pointerType || pointerType === 'mouse') tap();
  };
  const stopLockWatch = watch(locked, cancelPress);
  const stopSwipeWatch = watch(swipeEnabled, value => { if (!value) cancelPress(); });
  const stopRotationWatch = watch(() => props.rotation, cancelPress);
  const doubleTap = (event: Event) => {
    if (locked.value) return;
    event.preventDefault();
    const mouseEvt = event as MouseEvent;
    if (typeof mouseEvt.clientX === 'number') {
      const frame = videoPoint(mouseEvt);
      if (frame.width > 0) {
        const xRatio = frame.x / frame.width;
        if (xRatio < 0.35) {
          seekBy(-10);
          return;
        }
        if (xRatio > 0.65) {
          seekBy(10);
          return;
        }
      }
    }
    void togglePlay();
  };
  const contextMenu = (event: Event) => event.preventDefault();
  const keyboard = (event: KeyboardEvent) => {
    if (locked.value || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    const target = event.target;
    if (target instanceof HTMLElement && target.closest('input, select, textarea, button, a, [contenteditable="true"]')) return;
    if (event.key === ' ' || event.key === 'k') { event.preventDefault(); void togglePlay(); }
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      seekBy(event.key === 'ArrowRight' ? 10 : -10);
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const current = video.muted ? 0 : video.volume;
      const step = event.key === 'ArrowUp' ? 0.1 : -0.1;
      const next = Math.max(0, Math.min(1, Math.round((current + step) * 10) / 10));
      video.volume = next;
      video.muted = next === 0;
      volume.value = next;
      muted.value = next === 0;
      seekNotice.value = `音量 ${Math.round(next * 100)}%`;
      clearTimeout(seekNoticeTimer);
      seekNoticeTimer = setTimeout(() => { seekNotice.value = ''; }, 1200);
      reveal();
    }
    if (event.key === 'f' || event.key === 'F') {
      event.preventDefault();
      emit('fullscreen');
    }
    if (event.key === 'm' || event.key === 'M') toggleMute();
  };
  const stage = video.closest('.video-stage') || video;
  const hover = (event: Event) => { if ((event as PointerEvent).pointerType === 'mouse') reveal(); };
  try { const saved = Number(localStorage.getItem(rateKey())); speed.value = rates.includes(saved) ? saved : 1; } catch { speed.value = 1; }
  const restoreSpeed = () => {
    video.defaultPlaybackRate = speed.value;
    if (!boosted.value) video.playbackRate = speed.value;
  };
  restoreSpeed();
  video.addEventListener('loadedmetadata', restoreSpeed);
  video.addEventListener('pointerdown', startPress);
  video.addEventListener('pointermove', movePress);
  video.addEventListener('pointerup', finishPress);
  video.addEventListener('pointercancel', cancelPress);
  video.addEventListener('pointerleave', leavePress);
  video.addEventListener('touchstart', preventNativeTouch, { passive: false });
  video.addEventListener('touchcancel', cancelPress);
  video.addEventListener('dblclick', doubleTap);
  stage.addEventListener('contextmenu', contextMenu);
  stage.addEventListener('selectstart', contextMenu);
  video.addEventListener('dragstart', contextMenu);
  stage.addEventListener('keydown', keyboard as EventListener);
  stage.addEventListener('pointermove', hover);
  const events = ['timeupdate', 'durationchange', 'loadedmetadata', 'volumechange', 'seeked', 'progress'];
  events.forEach(event => video.addEventListener(event, sync));
  video.addEventListener('emptied', resetBuffer);
  ['play', 'pause', 'ended'].forEach(event => video.addEventListener(event, playback));
  ['addtrack', 'removetrack', 'change'].forEach(event => video.textTracks.addEventListener(event, syncTracks));
  video.addEventListener('click', click);
  const hlsEvents = hls ? subtitleEvents(hls) : [];
  hlsEvents.forEach(event => hls?.on(event, syncTracks));
  sync(); syncTracks(); reveal();
  release = () => {
    events.forEach(event => video.removeEventListener(event, sync));
    video.removeEventListener('emptied', resetBuffer);
    ['play', 'pause', 'ended'].forEach(event => video.removeEventListener(event, playback));
    ['addtrack', 'removetrack', 'change'].forEach(event => video.textTracks.removeEventListener(event, syncTracks));
    cancelPress(); stopLockWatch(); stopSwipeWatch(); stopRotationWatch();
    video.removeEventListener('click', click);
    video.removeEventListener('pointerdown', startPress);
    video.removeEventListener('pointermove', movePress);
    video.removeEventListener('pointerup', finishPress);
    video.removeEventListener('pointercancel', cancelPress);
    video.removeEventListener('pointerleave', leavePress);
    video.removeEventListener('touchstart', preventNativeTouch);
    video.removeEventListener('touchcancel', cancelPress);
    video.removeEventListener('dblclick', doubleTap);
    stage.removeEventListener('contextmenu', contextMenu);
    stage.removeEventListener('selectstart', contextMenu);
    video.removeEventListener('dragstart', contextMenu);
    stage.removeEventListener('keydown', keyboard as EventListener);
    stage.removeEventListener('pointermove', hover);
    video.removeEventListener('loadedmetadata', restoreSpeed);
    hlsEvents.forEach(event => hls?.off(event, syncTracks));
    clearTimeout(timer);
    clearTimeout(seekNoticeTimer);
  };
}, { immediate: true });
watch(() => props.expanded, value => { if (!value) locked.value = false; reveal(); });
onBeforeUnmount(() => {
  release();
  emit('lock-change', false);
});
</script>

<template>
  <div v-if="swipeFeedback" class="gesture-feedback" :class="swipeFeedback.kind" role="status">
    <Sun v-if="swipeFeedback.kind === 'brightness'" aria-hidden="true" /><VolumeX v-else-if="swipeFeedback.level === undefined && muted" aria-hidden="true" /><Volume2 v-else aria-hidden="true" />
    <template v-if="swipeFeedback.level !== undefined">
      <span>{{ swipeFeedback.kind === 'brightness' ? '亮度' : '音量' }} {{ Math.round(swipeFeedback.level * 100) }}%</span>
      <i :style="{ '--level': `${swipeFeedback.level * 100}%` }" aria-hidden="true" />
    </template>
    <template v-else>
      <span>{{ muted ? '视频已静音' : '音量由系统控制' }}</span>
      <small>{{ muted ? '点击扬声器取消静音' : '可在控制中心调节' }}</small>
    </template>
  </div>
  <div class="mobile-controls" :class="{ concealed: !visible, locked, desktop, expanded }" @pointerdown="reveal" @focusin="reveal">
    <p v-if="notice" class="control-notice" role="status">{{ notice }}</p>
    <div v-if="boosted" class="speed-notice" role="status">正在加速播放 · 松手恢复</div>
    <div v-if="seekNotice && !boosted" class="speed-notice" role="status">{{ seekNotice }}</div>
    <button v-if="expanded && !desktop" class="lock-control" type="button" :aria-label="locked ? '解锁播放控制' : '锁定播放控制'" @click="locked = !locked; reveal()"><UnlockKeyhole v-if="locked" /><LockKeyhole v-else /></button>
    <div v-if="!locked" class="control-tools">
      <button v-if="expanded" type="button" class="back-control" aria-label="返回播放页面" @click="emit('back')"><ArrowLeft /></button>
      <span v-if="expanded" class="playing-title"><strong>{{ title }}</strong><small v-if="episodeTitle" :title="episodeTitle">{{ episodeTitle }}</small></span>
      <span v-else class="desktop-shortcuts">空格 播放/暂停 · ← → 快退/快进</span>
      <button v-if="expanded && danmakuEnabled !== undefined" type="button" role="switch" aria-label="弹幕" :aria-checked="danmakuEnabled" @click="emit('danmaku')"><MessageSquareText /><span>弹幕</span></button>
      <button v-if="hasEpisodes" type="button" aria-label="打开选集" @click="emit('episodes')"><ListVideo /><span>选集</span></button>
      <button type="button" aria-label="打开播放设置" @click="emit('settings')"><SlidersHorizontal /><span>设置</span></button>
    </div>
    <div v-if="!locked && !loading" class="playback-actions" role="group" aria-label="播放控制">
      <button type="button" class="seek-step" aria-label="快退10秒" title="快退10秒" :disabled="!duration" @click="seekBy(-10)"><span class="seek-symbol"><RotateCcw /><span>10</span></span></button>
      <button type="button" class="play-toggle" :aria-label="paused ? '播放' : '暂停'" @click="togglePlay"><Play v-if="paused" /><Pause v-else /></button>
      <button type="button" class="seek-step" aria-label="快进10秒" title="快进10秒" :disabled="!duration" @click="seekBy(10)"><span class="seek-symbol"><RotateCw /><span>10</span></span></button>
    </div>
    <div v-show="!locked" class="transport">
      <span class="time">{{ clock(time) }}</span>
      <input class="seek-slider" type="range" :style="seekSliderStyle" aria-label="播放进度" :aria-valuetext="`${clock(time)} / ${clock(duration)}`" min="0" :max="duration || 1" step="0.1" :value="time" :disabled="!duration" @input="preview" @change="seek" @pointercancel="scrubbing = false; time = video.currentTime; seekNotice = ''; reveal()" />
      <span class="time">{{ clock(duration) }}</span>
      <div class="secondary-controls">
      <button type="button" class="mute-button" :aria-label="muted ? '取消静音' : '静音'" @click="toggleMute"><VolumeX v-if="muted" /><Volume2 v-else /></button>
      <input class="volume-slider" type="range" aria-label="音量" min="0" max="1" step="0.05" :value="muted ? 0 : volume" @input="changeVolume" />
      <select v-if="subtitles.length" aria-label="影片字幕" :value="subtitle" @change="selectSubtitle"><option value="off">字幕关</option><option v-for="track in subtitles" :key="track.id" :value="track.id">{{ track.label }}</option></select>
      <button type="button" class="fit-control" :aria-label="pictureFit === 'cover' ? '画面已填满，点击显示完整画面' : '画面完整显示，点击填满屏幕（裁切边缘）'" @click="emit('picture-fit')">{{ pictureFit === 'cover' ? '填满' : '适应' }}</button>
      <select aria-label="播放倍速" :value="speed" @change="changeSpeed"><option v-for="rate in rates" :key="rate" :value="rate">{{ rate }}×</option></select>
      <button
        type="button"
        :aria-label="fullscreenLabel"
        :title="desktop ? `${fullscreenLabel} (F)` : fullscreenLabel"
        @click="emit('fullscreen')"
      >
        <Shrink v-if="expanded" />
        <Expand v-else />
      </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mobile-controls { position: absolute; z-index: 4; inset: 0; color: #fff; pointer-events: none; background: linear-gradient(rgb(0 0 0 / .35), transparent 30%, transparent 48%, rgb(0 0 0 / .75)); transition: opacity .2s; }
.mobile-controls { --control-left: 12px; --control-right: 12px; --control-top: 8px; --control-bottom: 4px; }
.mobile-controls.expanded { --control-left: calc(16px + var(--player-inset-left, 0px)); --control-right: calc(16px + var(--player-inset-right, 0px)); --control-top: calc(8px + var(--player-inset-top, 0px)); --control-bottom: calc(8px + var(--player-inset-bottom, 0px)); }
.mobile-controls.concealed:not(:has(:focus-visible)) { opacity: 0; pointer-events: none; }
.mobile-controls.concealed:not(:has(:focus-visible)) :is(button, input, select) { pointer-events: none; }
button { display: grid; place-items: center; flex: 0 0 44px; width: 44px; height: 44px; padding: 10px; border: 0; border-radius: 50%; background: transparent; color: inherit; pointer-events: auto; cursor: pointer; transition: background .18s; }
button svg { width: 21px; height: 21px; }
input { min-width: 0; height: 44px; margin: 0; accent-color: #fff; touch-action: none; pointer-events: auto; }
.time { font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
select { max-width: 95px; min-width: 0; height: 44px; padding: 0 8px; border: 0; border-radius: 12px; color: #fff; background: rgb(0 0 0 / .4); font-size: 12px; pointer-events: auto; }
.control-notice { position: absolute; top: 56px; left: 12px; right: 12px; text-align: center; font-size: 12px; }
button:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid #fff; outline-offset: -2px; }
@media (prefers-reduced-motion: reduce) { .mobile-controls { transition: none; } }

.control-tools { position: absolute; inset: var(--control-top) var(--control-right) auto var(--control-left); display: flex; align-items: center; justify-content: end; gap: 8px; }
.control-tools button { display: inline-flex; justify-content: center; align-items: center; gap: 5px; width: auto; min-width: 44px; flex-basis: auto; padding: 8px 12px; border-radius: 14px; background: rgb(0 0 0 / .32); font-size: 12px; }
.control-tools button[aria-checked='true'] { background: rgb(255 255 255 / .25); }
.control-tools svg { width: 18px; height: 18px; }
.control-tools .back-control { width: 44px; flex: 0 0 44px; padding: 10px; border-radius: 50%; }
.playing-title { flex: 1; min-width: 0; display: grid; gap: 2px; text-shadow: 0 1px 4px #000; }
.playing-title > * { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.playing-title strong { font-size: 14px; font-weight: 600; }
.playing-title small { color: #e2e6ed; font-size: 12px; }
.playback-actions { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); display: flex; align-items: center; gap: clamp(20px, 4vw, 36px); }
.playback-actions button { background: rgb(0 0 0 / .24); }
.playback-actions .play-toggle { width: 52px; height: 52px; flex-basis: 52px; background: rgb(255 255 255 / .18); }
.play-toggle svg { width: 28px; height: 28px; fill: currentColor; }
.seek-symbol { position: relative; display: block; width: 24px; height: 24px; }
.seek-symbol svg { width: 24px; height: 24px; }
.seek-symbol > span { position: absolute; inset: 0; display: grid; place-items: center; padding-top: 2px; font-size: 9px; font-weight: 700; line-height: 1; }
.lock-control { position: absolute; top: 50%; left: var(--control-left); transform: translateY(-50%); background: rgb(0 0 0 / .4); }
.mobile-controls.locked { background: transparent; }
.speed-notice { position: absolute; top: calc(var(--control-top) + 48px); left: 50%; z-index: 1; transform: translateX(-50%); max-width: calc(100% - 24px); padding: 8px 14px; background: rgb(0 0 0 / .8); color: #fff; border-radius: 12px; font-size: 12px; white-space: nowrap; }
.gesture-feedback { position: absolute; top: 50%; z-index: 5; transform: translateY(-50%); pointer-events: none; display: grid; justify-items: center; gap: 6px; min-width: 96px; max-width: 210px; padding: 10px 14px; border-radius: 14px; background: rgb(12 12 15 / .86); backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px); color: #fff; font-size: 12px; text-align: center; font-variant-numeric: tabular-nums; }
.gesture-feedback.brightness { left: calc(72px + var(--player-inset-left, 0px)); }
.gesture-feedback.volume { right: calc(24px + var(--player-inset-right, 0px)); }
.gesture-feedback svg { width: 21px; height: 21px; }
.gesture-feedback small { color: rgb(255 255 255 / .78); font-size: 11px; }
.gesture-feedback i { width: 100%; height: 3px; border-radius: 2px; background: linear-gradient(to right, #fff var(--level), rgb(255 255 255 / .3) var(--level)); }
.transport { position: absolute; inset: auto var(--control-right) var(--control-bottom) var(--control-left); display: grid; grid-template-columns: 36px minmax(0, 1fr) 36px; align-items: center; column-gap: 8px; }
.mobile-controls.expanded .transport { row-gap: 0; }
.mobile-controls.expanded .seek-slider { height: 34px; }
.transport .time { text-align: center; }
.seek-slider {
  --played: 0%;
  --seek-buffer-color: #cdae7c;
  --seek-track: linear-gradient(to right, #fff var(--played), transparent var(--played)),
    var(--seek-buffered, linear-gradient(transparent, transparent)), rgb(255 255 255 / .22);
  width: 100%; appearance: none; -webkit-appearance: none; background: transparent; cursor: pointer;
}
.seek-slider::-webkit-slider-runnable-track { height: 4px; border-radius: 4px; background: var(--seek-track); }
.seek-slider::-moz-range-track { height: 4px; border-radius: 4px; background: var(--seek-track); }
.seek-slider::-webkit-slider-thumb { width: 12px; height: 12px; margin-top: -4px; border: 0; border-radius: 50%; -webkit-appearance: none; background: #fff; }
.seek-slider::-moz-range-thumb { width: 12px; height: 12px; border: 0; border-radius: 50%; background: #fff; }
.secondary-controls { grid-column: 1 / -1; display: flex; align-items: center; gap: 8px; }
.fit-control { font-size: 12px; white-space: nowrap; }
.secondary-controls .mute-button { margin-right: auto; }
.volume-slider, .desktop-shortcuts { display: none; }
.mobile-controls:not(.expanded):not(.desktop) .control-tools { display: none; }
.mobile-controls:not(.expanded):not(.desktop) .transport { grid-template-columns: 32px minmax(0, 1fr) 32px auto; column-gap: 6px; }
.mobile-controls:not(.expanded):not(.desktop) .secondary-controls { grid-column: auto; gap: 0; }
.mobile-controls:not(.expanded):not(.desktop) .secondary-controls :is(.mute-button, .fit-control, select[aria-label='影片字幕']) { display: none; }
.mobile-controls:not(.expanded):not(.desktop) .secondary-controls select { max-width: 48px; padding: 0 4px; background: transparent; }
.mobile-controls:not(.expanded):not(.desktop) .time { font-size: 10px; }
@media (max-width: 520px) {
  .mobile-controls.expanded .control-tools { gap: 6px; }
  .mobile-controls.expanded .control-tools button:not(.back-control) { padding: 8px 10px; }
  .mobile-controls.expanded .control-tools button span { display: none; }
}
@media (max-height: 320px) and (orientation: landscape) {
  .mobile-controls.expanded .transport { grid-template-columns: 36px minmax(0, 1fr) 36px auto; }
  .mobile-controls.expanded .secondary-controls { grid-column: auto; gap: 4px; }
  .mobile-controls.expanded .secondary-controls .mute-button { margin-right: 4px; }
}
@media (min-width: 1024px) and (pointer: fine) {
  .playback-actions { top: 46%; }
  .playback-actions .play-toggle { width: 64px; height: 64px; flex-basis: 64px; }
  .playback-actions .seek-step { width: 48px; height: 48px; flex-basis: 48px; }
  .secondary-controls .mute-button { margin-right: 0; }
  .volume-slider { display: block; flex: 0 1 80px; width: 80px; margin-right: auto; }
  .desktop-shortcuts { display: block; margin-right: auto; color: #dedee3; font-size: 11px; }
  button:hover { background: rgb(255 255 255 / .2); }
}
</style>
