<script setup lang="ts">
import EditImage from './EditImage.vue';
/**
 * The files a turn made (create_file, generate_image), under its answer:
 * pictures as thumbnails, everything else as a card with its size. Each
 * opens in the file viewer, which steps through the turn's other outputs;
 * the arrow beside a card saves the file itself.
 */
import { computed } from 'vue';
import type { OutputRef } from '../../../../shared/output_note.ts';
import { formatSize } from '../../../../shared/output_note.ts';
import { useViewer, isPictureMime, outputUrl } from '../../stores/viewer.ts';
import Icon from '../../ui/Icon.vue';

const props = defineProps<{ outputs: OutputRef[] }>();
const viewer = useViewer();

const pictures = computed(() => props.outputs.filter((o) => isPictureMime(o.mime)));
const files = computed(() => props.outputs.filter((o) => !isPictureMime(o.mime)));

function open(out: OutputRef) {
  const list = [...pictures.value, ...files.value];
  viewer.show(list.map((o) => ({ kind: 'output' as const, name: o.filename, id: o.id, mime: o.mime })), list.indexOf(out));
}
</script>

<template>
  <div class="turn-outputs">
    <div v-if="pictures.length" class="msg-images output-images">
      <div v-for="o in pictures" :key="o.id" class="picture-actions">
        <button type="button" class="msg-image-btn" :title="`Open ${o.filename}`" @click="open(o)">
          <img class="msg-image-thumb output-image" :src="outputUrl(o.id)" :alt="o.filename" loading="lazy">
        </button>
        <EditImage :src="outputUrl(o.id)" :name="o.filename" again />
      </div>
    </div>
    <div v-if="files.length" class="output-files">
      <div v-for="o in files" :key="o.id" class="output-file">
        <button type="button" class="output-open" :title="`Open ${o.filename}`" @click="open(o)">
          <Icon name="doc" size="1.1rem" />
          <span class="output-name">{{ o.filename }}</span>
          <span class="output-size">{{ formatSize(o.size) }}</span>
        </button>
        <a class="icon-btn" :href="outputUrl(o.id, true)" :download="o.filename" :title="`Download ${o.filename}`" :aria-label="`Download ${o.filename}`">
          <Icon name="download" size="1rem" />
        </a>
      </div>
    </div>
  </div>
</template>
