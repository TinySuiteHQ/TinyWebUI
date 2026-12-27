/**
 * Whether a menu (ui/Popover.vue) is open, and what closes it: Escape, and a
 * press outside. `root` is the element holding the button and the menu, `pop`
 * the Popover, whose own element is elsewhere in the page on a phone (a sheet).
 * Listens only while open, as a page can hold a menu per row.
 */
import { nextTick, onBeforeUnmount, ref, watch } from 'vue';

export function useMenu() {
  const open = ref(false);
  const root = ref<HTMLElement>();
  const pop = ref<{ el?: HTMLElement }>();
  let from: HTMLElement | null = null;

  function onPointer(e: PointerEvent) {
    const t = e.target as Node;
    if (!root.value?.contains(t) && !pop.value?.el?.contains(t)) open.value = false;
  }
  // Before a dialog around it hears the key: Escape closes the menu, not the dialog.
  function onKey(e: KeyboardEvent) {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    open.value = false;
    void nextTick(() => from?.focus());
  }
  function stop() {
    document.removeEventListener('pointerdown', onPointer);
    document.removeEventListener('keydown', onKey, true);
  }
  watch(open, (on) => {
    if (!on) { stop(); return; }
    from = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey, true);
  }, { flush: 'sync' });
  onBeforeUnmount(stop);

  return { open, root, pop };
}
