import { shallowRef } from 'vue';
import { defineStore } from 'pinia';

type Decision = { title: string, detail?: string, label: string };

export const useConfirmation = defineStore('confirmation', () => {
  const request = shallowRef<Decision | null>(null);
  let resolve: ((accepted: boolean) => void) | undefined;

  function ask(decision: Decision): Promise<boolean> {
    if (request.value) return Promise.resolve(false);
    request.value = decision;
    return new Promise((done) => { resolve = done; });
  }

  function finish(accepted: boolean) {
    request.value = null;
    resolve?.(accepted);
    resolve = undefined;
  }

  return { request, ask, finish };
});
