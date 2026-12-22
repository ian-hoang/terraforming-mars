import {Message} from '@/common/logs/Message';

/* Renders an input title (plain string or templated Message) as plain English text. */
export function titleText(title: string | Message | undefined): string {
  if (title === undefined) {
    return '';
  }
  if (typeof title === 'string') {
    return title;
  }
  return title.message.replace(/\$\{(\d+)\}/g, (_, i) => String(title.data[Number(i)]?.value ?? ''));
}

/* Case-insensitive "does the text mention any of these". */
export function mentions(text: string, ...needles: Array<string>): boolean {
  const lower = text.toLowerCase();
  return needles.some((n) => lower.includes(n.toLowerCase()));
}

/* Case-insensitive "does the text mention any of these as whole words", so "red" doesn't match "Predators". */
export function mentionsWord(text: string, ...words: Array<string>): boolean {
  return words.some((w) => w.length > 0 && new RegExp(`(^|[^\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'iu').test(text));
}
