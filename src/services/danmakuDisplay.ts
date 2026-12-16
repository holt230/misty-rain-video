import type { DanmakuComment } from './danmakuService';

type Effect = 'spotlight' | 'reaction' | 'prism';
type DisplayComment = DanmakuComment & { effect?: Effect };
// Platform stickers are sent as literal names. Keep unknown names and all
// surrounding text intact, including native emoji sequences and skin tones.
const stickers = new Map(Object.entries({
  '斜眼': '😏', '高血压': '🤯', '好会~': '😍', '撒花N': '🎉', '甜~': '🥰',
  '气到变形': '😤', '我裂开了': '🫠', '狗头': '🐶', 'doge': '🐶', '二哈': '🐶',
  '笑哭': '😂', '捂脸': '🤦', '捂脸哭': '😭', '破涕为笑': '😂', '笑出声': '🤣',
  '大笑': '😆', '呲牙': '😁', '偷笑': '🤭', '坏笑': '😏', '滑稽': '🙃',
  '害羞': '☺️', '可爱': '🥰', '色': '😍', '花痴': '😍', '亲亲': '😘',
  '流泪': '😢', '大哭': '😭', '哭': '😭', '委屈': '🥺', '泪目': '🥹',
  '疑问': '❓', '惊讶': '😮', '震惊': '😱', '惊恐': '😱', '吃瓜': '🍉',
  '白眼': '🙄', '无语': '😑', '尴尬': '😅', '汗': '😓', '生气': '😠',
  '发怒': '😡', '抓狂': '😫', '吐': '🤮', '睡': '😴', '嘘': '🤫',
  '赞': '👍', '强': '👍', '鼓掌': '👏', '比心': '🫶', '爱心': '❤️',
  '心碎': '💔', '玫瑰': '🌹', '撒花': '🎉', '庆祝': '🎉', '抱抱': '🤗'
}));
const emoji = /\p{Extended_Pictographic}/u;
const decodeStickers = (text: string) => text.replace(/\[([^\[\]]{1,16})\]/g,
  (token, name: string) => stickers.get(name) ?? token);
const effectSpacing = 12;
const moment = /^(?:高能(?:预警)?|名场面|封神了?|泪目了?|太燃了|好甜啊?)[\p{P}\s✨🔥]*$/u;
const effectFor = (comment: DanmakuComment): Effect | undefined => {
  if (comment.text.length > 14 || comment.mode === 'bottom') return;
  if (comment.mode === 'top') return 'spotlight';
  if (moment.test(comment.text.trim())) return 'reaction';
  if (/^#[0-9a-f]{6}$/i.test(comment.color) && !/^#(?:ffffff|000000)$/i.test(comment.color)) return 'prism';
};

function renderEffect(text: string, effect: Effect) {
  const badge = document.createElement('span');
  badge.className = `danmaku-highlight danmaku-highlight--${effect}`;
  const mark = document.createElement('span');
  mark.className = 'danmaku-highlight-mark';
  const content = document.createElement('span');
  content.className = 'danmaku-highlight-text';
  content.textContent = text;
  badge.append(mark, content);
  return badge;
}

/** Cap arrivals before rendering so dense platform segments cannot flood a phone. */
export function displayComments(comments: DanmakuComment[], density: 'low' | 'normal', offset: number, effects = true) {
  const buckets = new Map<number, DanmakuComment[]>();
  const seen = new Set<string>();
  const limit = density === 'low' ? 1 : 2;
  for (const comment of [...comments].sort((a, b) => a.time - b.time)) {
    const time = comment.time + offset;
    if (!Number.isFinite(time) || time < 0) continue;
    const text = decodeStickers(comment.text);
    if (text.length > 80 && Array.from(text).length > 80) continue;
    const bucket = Math.floor(time / 2);
    const items = buckets.get(bucket) || [];
    if (!buckets.has(bucket)) buckets.set(bucket, items);
    items.push(text === comment.text ? comment : { ...comment, text });
  }

  let lastEffect = -Infinity;
  let lastEmoji = -Infinity;
  const result: DisplayComment[] = [];
  const key = (item: DanmakuComment) => `${Math.floor((item.time + offset) / 10)}:${item.text}`;
  for (const items of buckets.values()) {
    // Reserve one existing slot when there's an eligible highlight. A busy segment
    // won't drown it out, and the total number of moving comments stays the same.
    const chosen: DisplayComment[] = [];
    if (effects) for (const item of items) {
      const time = item.time + offset;
      if (time < lastEffect + effectSpacing || seen.has(key(item))) continue;
      const effect = effectFor(item);
      if (!effect) continue;
      chosen.push({ ...item, time, effect });
      seen.add(key(item)); lastEffect = time;
      break;
    }
    // On crowded segments occasionally favor a real reaction in a free slot.
    if (chosen.length < limit && !chosen.some(item => emoji.test(item.text))) {
      const reaction = items.find(item => item.time + offset >= lastEmoji + 6 && emoji.test(item.text) && !seen.has(key(item)));
      if (reaction) {
        chosen.push({ ...reaction, time: reaction.time + offset });
        seen.add(key(reaction));
      }
    }
    for (const item of items) {
      if (chosen.length >= limit) break;
      if (seen.has(key(item))) continue;
      seen.add(key(item));
      chosen.push({ ...item, time: item.time + offset });
    }
    chosen.sort((a, b) => a.time - b.time);
    for (const item of chosen) if (emoji.test(item.text)) lastEmoji = item.time;
    result.push(...chosen);
  }
  return result.map(({ text, time, mode, color, effect }) => ({
    text, time, mode,
    style: { color, fontSize: '17px', fontWeight: '500', textShadow: '1px 1px 2px #000, -1px -1px 1px #000' },
    ...(effect ? { render: () => renderEffect(text, effect) } : {})
  }));
}
