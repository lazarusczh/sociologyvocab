// 每周推荐变更的轻量事件（教师端「每周推荐」页 ↔ 顶部横幅）
// 单独成文件：组件文件只导出组件（React Fast Refresh 要求）。

export const PRACTICE_REC_EVENT = 'socio-practice-rec-changed';

/** 发布 / 撤回推荐后派发，让顶部横幅等刷新未设置班级数 */
export function announceRecChanged(): void {
  try {
    window.dispatchEvent(new Event(PRACTICE_REC_EVENT));
  } catch {
    // 非浏览器环境（selftest）忽略
  }
}
