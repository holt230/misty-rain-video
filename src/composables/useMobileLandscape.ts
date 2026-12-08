import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { playerViewport } from '../services/playerViewport';

/** Follow the viewport by default. An explicit toggle rotates only the player. */
export function useMobileLandscape(mobile: boolean, isOpen: () => boolean, isFullscreen: () => boolean = () => false) {
  const explicit = ref(false);
  const dismissed = ref(false);
  const width = ref(window.innerWidth);
  const height = ref(window.innerHeight);
  const top = ref(0);
  const left = ref(0);
  const portraitRotation = ref(-90);
  const insets = ref({ top: 0, right: 0, bottom: 0, left: 0 });
  const settling = new Set<ReturnType<typeof setTimeout>>();
  const landscape = computed(() => mobile && width.value > height.value);
  const immersive = computed(() => isOpen() && (isFullscreen() || explicit.value || (landscape.value && !dismissed.value)));
  const rotation = computed(() => {
    if (!mobile || !isOpen() || isFullscreen()) return 0;
    if (explicit.value && !landscape.value) return 90;
    if (dismissed.value && landscape.value) return portraitRotation.value;
    return 0;
  });
  const immersiveStyle = computed(() => {
    const safe = insets.value;
    const logicalInsets = rotation.value === 90
      ? { top: safe.right, right: safe.bottom, bottom: safe.left, left: safe.top }
      : rotation.value === -90
        ? { top: safe.left, right: safe.top, bottom: safe.right, left: safe.bottom }
        : safe;
    return {
      '--player-width': `${width.value}px`, '--player-height': `${height.value}px`,
      '--player-top': `${top.value}px`, '--player-left': `${left.value}px`,
      '--player-content-height': `${rotation.value ? width.value : height.value}px`,
      '--player-rotation': `${rotation.value}deg`,
      '--player-inset-top': `${logicalInsets.top}px`, '--player-inset-right': `${logicalInsets.right}px`,
      '--player-inset-bottom': `${logicalInsets.bottom}px`, '--player-inset-left': `${logicalInsets.left}px`
    };
  });
  function sync() {
    const root = document.documentElement;
    const css = window.getComputedStyle(root);
    const safe = (edge: string) => parseFloat(css.getPropertyValue('--safe-area-' + edge)) || 0;
    const visual = window.visualViewport;
    const viewport = playerViewport({ width: window.innerWidth, height: window.innerHeight,
      visualWidth: visual?.width, visualHeight: visual?.height, offsetTop: visual?.offsetTop, offsetLeft: visual?.offsetLeft,
      safeArea: { top: safe('top'), right: safe('right'), bottom: safe('bottom'), left: safe('left') } });
    width.value = viewport.width; height.value = viewport.height; insets.value = viewport.insets;
    top.value = viewport.top; left.value = viewport.left;
    const angle = window.screen.orientation?.angle;
    // Viewport angles describe how the system already rotated the document.
    // Undo that rotation when showing the in-app portrait layout.
    const legacyAngle = (window as Window & { orientation?: number }).orientation;
    portraitRotation.value = angle === 270 || (angle !== 90 && legacyAngle === 90) ? 90 : -90;
    if (!landscape.value) dismissed.value = false;
  }
  function settle() {
    settling.forEach(clearTimeout); settling.clear(); sync();
    for (const delay of [80, 240, 600]) {
      const timer = setTimeout(() => { settling.delete(timer); sync(); }, delay);
      settling.add(timer);
    }
  }
  function toggleWebFullscreen() {
    if (immersive.value) { explicit.value = false; dismissed.value = landscape.value; }
    else { sync(); dismissed.value = false; explicit.value = true; }
  }
  function resetLandscape() { explicit.value = false; dismissed.value = false; }
  watch(isOpen, open => { if (!open) resetLandscape(); else settle(); });
  onMounted(() => {
    settle();
    window.addEventListener('resize', sync, { passive: true });
    window.addEventListener('orientationchange', settle, { passive: true });
    window.screen.orientation?.addEventListener('change', settle);
    window.addEventListener('pageshow', settle);
    window.visualViewport?.addEventListener('resize', sync, { passive: true });
    window.visualViewport?.addEventListener('scroll', sync, { passive: true });
  });
  onBeforeUnmount(() => {
    settling.forEach(clearTimeout); settling.clear();
    window.removeEventListener('resize', sync);
    window.removeEventListener('orientationchange', settle);
    window.screen.orientation?.removeEventListener('change', settle);
    window.removeEventListener('pageshow', settle);
    window.visualViewport?.removeEventListener('resize', sync);
    window.visualViewport?.removeEventListener('scroll', sync);
  });
  return { immersive, immersiveStyle, rotation, toggleWebFullscreen, resetLandscape };
}
