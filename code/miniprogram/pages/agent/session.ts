// Tab 切走时实例仍存活。账号在「我的」变化时同步清空助手，不等待下一次 onShow。
type Assistant = { resetPage(): void };
let assistant: Assistant | undefined;

export function bindAssistant(page: Assistant) {
  assistant = page;
}

export function unbindAssistant(page: Assistant) {
  if (assistant === page) assistant = undefined;
}

export function resetAssistant() {
  assistant?.resetPage();
}
