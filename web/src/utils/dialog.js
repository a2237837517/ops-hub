import { h } from 'vue';

// 基于 useApp().modal 的确认框，返回 Promise<boolean>。
// 带输入的弹窗用 components/common/PromptModal.vue（可校验、可保持打开）。
export function confirmDialog(modal, { title, message = '', confirmText = '确定', danger = false }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    modal.confirm({
      title,
      content: message
        ? h(
            'div',
            { class: 'confirm-message' },
            String(message)
              .split('\n')
              .map((line, index) => h('div', { key: index }, line || '\u00a0')),
          )
        : undefined,
      okText: confirmText,
      okType: danger ? 'danger' : 'primary',
      cancelText: '取消',
      onOk: () => finish(true),
      onCancel: () => finish(false),
      afterClose: () => finish(false),
    });
  });
}
