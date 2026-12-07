export interface PlaybackHealthSnapshot {
  active: boolean;
  elapsedMs: number;
  highBitrate?: boolean;
  bufferAdvancing?: boolean;
}

/** Media events may be absent when Safari's native pipeline stalls. */
export const playbackHealth = ({ active, elapsedMs, highBitrate = false, bufferAdvancing = false }: PlaybackHealthSnapshot) => {
  if (!active || elapsedMs < 3_000) return 'playing';
  if (elapsedMs < 8_000) return 'buffering';
  const interruptMs = highBitrate
    ? (bufferAdvancing ? 45_000 : 30_000)
    : (bufferAdvancing ? 30_000 : 20_000);
  if (elapsedMs < interruptMs) return 'stalled';
  return 'interrupted';
};
