import type { Violation } from '@studio/shared';
import type { SourcePost } from './template.js';

const UNITS = (
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen ' +
  'sixteen seventeen eighteen nineteen'
).split(' ');
const TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const SCALES: Record<string, number> = { thousand: 1_000, million: 1_000_000 };

interface FoundNumber {
  value: string;
  /** As written in the text. */
  raw: string;
}

/**
 * Every number in AI text must be in the stored post, as digits or as words. Links, hashtags and
 * list markers are ignored, and so is the word "one", which is rarely a number ("one after another").
 */
export function checkNumbers(text: string, post: SourcePost): Violation[] {
  const source = `${post.title}\n${post.contentMarkdown}`;
  const known = new Set([...digitNumbers(source), ...wordNumbers(source)].map((n) => n.value));

  const own = text
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/(^|\s)#[\p{L}\p{N}_]+/gu, ' ')
    .replace(/^\s*\d+[.)]\s/gm, ' ');
  const unknown = new Map<string, string>();
  for (const { value, raw } of [...digitNumbers(own), ...wordNumbers(own)]) {
    if (!known.has(value) && raw !== 'one') unknown.set(value, raw);
  }

  return [...unknown].map(([value, raw]) => ({
    rule: 'number_not_in_source',
    actual: value,
    message: `The number ${raw} is not in the source post`,
  }));
}

function digitNumbers(text: string): FoundNumber[] {
  return (text.match(/\d+(?:[.,]\d+)*/g) ?? []).map((raw) => {
    const plain = /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(raw) ? raw.replaceAll(',', '') : raw;
    const isDecimal = plain.includes('.') && Number.isFinite(Number(plain));
    return { value: isDecimal ? String(Number(plain)) : plain, raw };
  });
}

/** Reads "twenty-four" as 24 and "one thousand four hundred" as 1400. */
function wordNumbers(text: string): FoundNumber[] {
  const found: FoundNumber[] = [];
  let words: string[] = [];
  let total = 0;
  let current = 0;

  const finish = () => {
    if (words.length > 0) found.push({ value: String(total + current), raw: words.join(' ') });
    words = [];
    total = 0;
    current = 0;
  };

  // Punctuation is kept as its own token, so a number never runs across a sentence.
  for (const token of text.toLowerCase().match(/\p{L}+|[^\s\p{L}-]/gu) ?? []) {
    const unit = UNITS.indexOf(token);
    const ten = TENS.indexOf(token);
    const last = current % 100;

    if (unit >= 0) {
      const joinsTens = unit > 0 && unit < 10 && last >= 20 && last % 10 === 0;
      if (words.length > 0 && last !== 0 && !joinsTens) finish();
      if (words.at(-1) === 'zero') finish();
      current += unit;
    } else if (ten >= 0) {
      if (last !== 0) finish();
      current += (ten + 2) * 10;
    } else if (token === 'hundred' && current > 0 && current < 100) {
      current *= 100;
    } else if (token in SCALES && current > 0) {
      total += current * SCALES[token]!;
      current = 0;
    } else {
      finish();
      continue;
    }
    words.push(token);
  }
  finish();
  return found;
}
