<script setup lang="ts">
/**
 * The paperclip's menu: attach a document, attach or take an image (two kinds
 * of file with their own paths: a document is read for its text, an image
 * goes to the model as is), or bring one in from an earlier chat. Tools are
 * a menu of their own (ToolsMenu), so this one is only about what goes with
 * the message.
 */
import { FEATURE } from '../../../../shared/features.ts';
import { useChatTools } from '../../stores/tools.ts';
import { useSession } from '../../stores/session.ts';
import Icon from '../../ui/Icon.vue';

const emit = defineEmits<{ pickDocs: [], pickImages: [], takePhoto: [], library: [] }>();
const session = useSession();
const imageTools = useChatTools();
</script>

<template>
  <button v-if="session.can(FEATURE.ATTACHMENTS)" id="attachDoc" type="button" class="pop-item" role="menuitem" @click="emit('pickDocs')">
    <Icon name="paperclip" /><span>Attach file</span>
  </button>
  <template v-if="session.can(FEATURE.IMAGES)">
    <button id="attachImage" type="button" class="pop-item" role="menuitem" :disabled="!(session.modelAcceptsImages || imageTools.imageEditor)" @click="emit('pickImages')">
      <Icon name="image" /><span>Attach image</span>
    </button>
    <button id="takePhoto" type="button" class="pop-item" role="menuitem" :disabled="!(session.modelAcceptsImages || imageTools.imageEditor)" @click="emit('takePhoto')">
      <Icon name="camera" /><span>Take photo</span>
    </button>
    <div v-if="!(session.modelAcceptsImages || imageTools.imageEditor)" class="pop-note">The current model does not take images.</div>
  </template>
  <!-- Documents and images both: an image is fetched and attached again, as Files does. -->
  <button type="button" class="pop-item" role="menuitem" @click="emit('library')">
    <Icon name="history" /><span>Attach from earlier chats</span>
  </button>
</template>
