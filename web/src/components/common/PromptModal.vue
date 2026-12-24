<template>
  <a-modal
    :open="open"
    :title="title"
    :width="480"
    :confirm-loading="loading"
    :ok-text="confirmText"
    cancel-text="取消"
    :ok-button-props="danger ? { danger: true } : {}"
    destroy-on-close
    @ok="handleOk"
    @cancel="handleCancel"
  >
    <p v-if="message" class="prompt-message">{{ message }}</p>
    <a-input
      ref="inputRef"
      v-model:value="value"
      :placeholder="placeholder"
      autocomplete="off"
      @press-enter="handleOk"
    />
  </a-modal>
</template>

<script setup>
import { nextTick, ref, watch } from 'vue';

const props = defineProps({
  open: { type: Boolean, default: false },
  title: { type: String, default: '' },
  message: { type: String, default: '' },
  initial: { type: String, default: '' },
  placeholder: { type: String, default: '' },
  confirmText: { type: String, default: '确定' },
  danger: { type: Boolean, default: false },
  loading: { type: Boolean, default: false },
});
const emit = defineEmits(['update:open', 'confirm']);
const value = ref('');
const inputRef = ref(null);

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) return;
    value.value = props.initial ?? '';
    nextTick(() => {
      setTimeout(() => {
        inputRef.value?.focus?.();
      }, 50);
    });
  },
  { immediate: true },
);

function handleOk() {
  if (props.loading) return;
  emit('confirm', String(value.value ?? '').trim());
}

function handleCancel() {
  if (props.loading) return;
  emit('update:open', false);
}
</script>

<style scoped>
.prompt-message {
  white-space: pre-wrap;
  line-height: 1.7;
  color: var(--text);
  margin-bottom: 12px;
}
</style>
