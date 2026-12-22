export function showMessage(matches: (node: HTMLElement) => boolean): boolean {
  const log = document.getElementById('log');
  const target = Array.from(log?.querySelectorAll<HTMLElement>('[data-item], [data-part]') ?? []).find(matches);
  if (!target) return false;
  target.scrollIntoView({ block: 'center' });
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
  target.classList.add('flash');
  setTimeout(() => target.classList.remove('flash'), 1200);
  return true;
}

export function showThreadItem(id: string): boolean {
  return showMessage((node) => node.dataset.item === id);
}
