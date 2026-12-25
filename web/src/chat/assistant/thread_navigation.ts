import { nextTick } from 'vue';
import { questionSeqs } from '../../model/turn_model.ts';
import { useChat } from '../../stores/chat.ts';

export function showMessage(matches: (node: HTMLElement) => boolean, passage?: string): boolean {
  const log = document.getElementById('log');
  const target = Array.from(log?.querySelectorAll<HTMLElement>('[data-item], [data-part]') ?? []).find(matches);
  if (!target) return false;
  const term = passage?.toLocaleLowerCase();
  const block = term && Array.from(target.querySelectorAll<HTMLElement>('p, li, pre, td, blockquote'))
    .find((el) => el.textContent?.toLocaleLowerCase().includes(term));
  (block || target).scrollIntoView({ block: 'center' });
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
  target.classList.add('flash');
  setTimeout(() => target.classList.remove('flash'), 1200);
  return true;
}

export async function revealThreadItem(id: string) {
  const chat = useChat();
  chat.transcriptTarget = null;
  chat.transcriptTarget = id;
  await nextTick();
}

export async function showThreadItem(id: string, passage?: string): Promise<boolean> {
  await revealThreadItem(id);
  return showMessage((node) => node.dataset.item === id, passage);
}

export async function revealStoredItem(seq: number, answer: boolean) {
  const chat = useChat();
  if (!await chat.ensureHistorySeq(seq)) return null;
  const seqs = questionSeqs(chat.model);
  const target = chat.model.items.find((item) => item.kind === (answer ? 'turn' : 'user') && seqs.get(item.id) === seq);
  if (!target) return null;
  await revealThreadItem(target.id);
  return target.id;
}

export async function showStoredItem(seq: number, answer: boolean, passage?: string): Promise<boolean> {
  const id = await revealStoredItem(seq, answer);
  return id !== null && showMessage((node) => node.dataset.item === id, passage);
}
