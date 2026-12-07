<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { apiUrl } from '../../services/appUrl';

interface MaintenanceItem {
  quarkFid: string;
  title: string;
  message: string;
  status: string;
  lastAction: string;
  lastActionAt: string;
  checkedAt?: string;
  nextCheckAt?: number;
}
interface MaintenanceStatus {
  enabled: boolean;
  running: boolean;
  intervalMinutes: number;
  checkedAt: string;
  message: string;
  items: MaintenanceItem[];
}
const status = ref<MaintenanceStatus | null>(null);
const error = ref('');
const loading = ref(false);
const triggering = ref(false);
const controller = new AbortController();
let timer: ReturnType<typeof setTimeout> | undefined;
const schedulePoll = () => {
  clearTimeout(timer);
  if (controller.signal.aborted) return;
  const delay = status.value?.running ? 5_000 : 60_000;
  timer = setTimeout(() => { if (!document.hidden) void refresh(); else schedulePoll(); }, delay);
};
const refresh = async () => {
  if (loading.value || controller.signal.aborted) return;
  loading.value = true;
  try {
    const response = await fetch(apiUrl('/api/library-maintenance'), { credentials: 'same-origin', signal: controller.signal });
    const payload = await response.json();
    if (!response.ok || payload.code !== 0) throw new Error('status unavailable');
    status.value = payload.data;
    error.value = '';
  } catch {
    if (!controller.signal.aborted) error.value = '暂时无法读取自动追更状态';
  } finally {
    loading.value = false;
    schedulePoll();
  }
};
const triggerNow = async () => {
  if (triggering.value || loading.value || status.value?.running || controller.signal.aborted) return;
  triggering.value = true;
  try {
    const response = await fetch(apiUrl('/api/library-maintenance/run'), { method: 'POST', credentials: 'same-origin', signal: controller.signal });
    const payload = await response.json();
    if (!response.ok || payload.code !== 0) throw new Error('trigger failed');
    status.value = payload.data;
    error.value = '';
  } catch {
    if (!controller.signal.aborted) error.value = '暂时无法启动自动补集巡检';
  } finally {
    triggering.value = false;
    schedulePoll();
  }
};
const timeLabel = (value: string | number) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '';
onMounted(() => {
  void refresh();
});
onUnmounted(() => { clearTimeout(timer); controller.abort(); });
</script>

<template>
  <div class="maintenance">
    <div class="maintenance-heading">
      <strong>电视剧自动补集</strong>
      <span>{{ error ? '待重试' : !status ? '读取中' : !status.enabled ? '未启用' : status.running ? '补集中' : '已开启' }}</span>
    </div>
    <p>对照官方最新集数，自动搜索核对并补充电视剧缺集（优先直传视频，无直传时自动云端解压），保留原目录与观看进度。</p>
    <p v-if="error" role="status">{{ error }}</p>
    <template v-else-if="status">
      <small v-if="status.enabled">约每 {{ status.intervalMinutes }} 分钟后台巡检，关闭页面后仍会运行。</small>
      <small v-else>后台维护未运行，请由管理员检查服务配置。</small>
      <small v-if="status.checkedAt">最近巡检：{{ timeLabel(status.checkedAt) }}</small>
      <small v-else-if="status.enabled">等待首次检查</small>
      <p v-if="status.message" role="status">{{ status.message }}</p>
      <details v-if="status.items.length">
        <summary>查看 {{ status.items.length }} 部电视剧的补集情况</summary>
        <ul>
          <li v-for="item in status.items" :key="item.quarkFid">
            <strong>{{ item.title }}</strong>
            <p>{{ item.message }}</p>
            <small v-if="item.checkedAt">本片检查：{{ timeLabel(item.checkedAt) }}</small>
            <small v-if="item.status === 'retrying' && item.nextCheckAt">下次自动复查：{{ timeLabel(item.nextCheckAt) }}</small>
            <small v-if="item.lastActionAt">{{ timeLabel(item.lastActionAt) }} · {{ item.lastAction }}</small>
          </li>
        </ul>
      </details>
    </template>
    <div class="maintenance-actions">
      <button type="button" :disabled="triggering || loading || !status?.enabled || status?.running" @click="triggerNow">{{ status?.running || triggering ? '正在巡检…' : '立即补集巡检' }}</button>
      <button type="button" :disabled="loading" @click="refresh">{{ loading ? '读取中…' : '刷新状态' }}</button>
    </div>
  </div>
</template>

<style scoped>
.maintenance { margin-top: 20px; padding-top: 18px; border-top: 1px solid var(--surface-2); }
.maintenance-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; font-size: .86rem; }
.maintenance-heading span { color: var(--liquid-accent); font-size: .75rem; }
p, small { display: block; margin-top: 7px; color: var(--text-tertiary); font-size: .75rem; line-height: 1.7; }
details { margin-top: 12px; font-size: .78rem; color: var(--text-secondary); }
summary { cursor: pointer; min-height: 32px; }
ul { padding: 0; list-style: none; max-height: 320px; overflow: auto; }
li { padding: 12px 0; border-top: 1px solid var(--surface-2); }
li p { margin-top: 3px; }
.maintenance-actions { display: flex; align-items: center; gap: 16px; margin-top: 8px; }
button { min-height: 44px; border: 0; background: transparent; color: var(--liquid-accent); font-size: .78rem; }
button:disabled { opacity: .5; }
</style>
