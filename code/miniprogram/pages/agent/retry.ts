import type { AgentTurn } from '../../core/agent';

// 合并图片和处理文字分两次写草稿。每次写入都有 change 和一次版本递增。
// 只在所有写入都能归到 merge 之前、且 edit 明确失败时才可单独放回文字。
export function retryState(turn: AgentTurn) {
  const failed = turn.status === 'failed' || turn.status === 'interrupted';
  if (!failed) return { canRetry: false, partial: false, textOnly: false, hint: '' };
  let writes = 0, merged = false, edited = false, failedEdit = false, reason = '';
  const end = turn.events.find(e => e.kind === 'end')?.payload;
  for (const event of turn.events) {
    if (event.kind === 'change') {
      writes++;
      if (merged) edited = true;
    }
    if (event.kind !== 'step') continue;
    const { id, state, result } = event.payload;
    if (id === 'merge' && (state === 'done' || state === 'needs_input')) merged = true;
    if (id === 'edit' && state === 'failed') failedEdit = true;
    // 编辑失败时服务端也会补齐未执行的 check=skipped。
    if (id === 'check' && ['running', 'done', 'failed', 'needs_input'].includes(state)) edited = true;
    if (id === 'edit' && (state === 'done' || state === 'needs_input')) edited = true;
    if (state === 'failed' && result) reason = result;
  }
  const advanced = end ? end.revision - turn.revision : 0;
  const partial = !!writes || advanced > 0;
  const text = !!turn.text?.trim();
  if (!partial && !merged && !edited) return { canRetry: text || !!turn.materialIds?.length, partial, textOnly: false, hint: '' };
  const canRetry = text && merged && !edited && failedEdit && !!end && writes === advanced;
  const message = (end?.text || reason || '本轮处理未完成').replace(/，可以重试(?=。|$)/g, '');
  const hint = canRetry ? '文字未处理完成，请核对后补录' :
    `${message} 请先核对本趟订单本，避免重复录入。`;
  return { canRetry, partial, textOnly: canRetry, hint };
}
