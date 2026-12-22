import type { Doc, Img, Item, Turn } from '../../model/turn_model.ts';
import { isNothingToday } from '../../../../shared/assistant.ts';
import { markdownLinks } from '../../core/md.ts';

type Attachment = { source: string; at: number | null } & (
  | { kind: 'image'; key: string; image: Img }
  | { kind: 'document'; key: string; document: Doc }
  | { kind: 'output'; key: string; output: Turn['outputs'][number] });

export function threadContents(items: Item[], progressUpdates: boolean) {
  const links = new Map<string, { url: string; title: string; host: string; mine: boolean; source: string; at: number | null }>();
  const attachments = new Map<string, Attachment>();
  function take(text: string, mine: boolean, source: string, at: number | null) {
    for (const link of markdownLinks(text)) {
      links.delete(link.url);
      links.set(link.url, { ...link, mine, source, at });
    }
  }
  for (const item of items) {
    if (item.kind === 'user') {
      take(item.text, true, item.id, item.at);
      for (const document of item.docs) {
        const key = `document:${document.id}`;
        attachments.delete(key);
        attachments.set(key, { kind: 'document', key, document, source: item.id, at: item.at });
      }
      item.images.forEach((image, index) => {
        const key = `image:${item.seq ?? item.id}:${index}`;
        attachments.set(key, { kind: 'image', key, image, source: item.id, at: item.at });
      });
    } else if (item.kind === 'turn' && !isNothingToday(item.answer)) {
      for (const output of item.outputs) {
        const key = `output:${output.id}`;
        if (!attachments.has(key)) attachments.set(key, { kind: 'output', key, output, source: item.id, at: item.answeredAt ?? item.startedAt });
      }
      if (progressUpdates) {
        for (const entry of item.activity) if (entry.kind === 'note' && !entry.draft) take(entry.text, false, item.id, entry.at);
      }
      if ((item.done || item.replied) && item.answer) take(item.answer, false, item.id, item.answeredAt);
    }
  }
  return { attachments: [...attachments.values()].reverse(), links: [...links.values()].reverse() };
}
