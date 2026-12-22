import { nextTick } from 'vue';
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
