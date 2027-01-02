// The anchor determines alignment. The current chat, including a side chat,
// owns the available space. Keep portalled menus out of neighbouring panes.
export function chatMenu(anchor: Element | null) {
  return {
    collisionBoundary: anchor?.closest('.thread-main,.thread-companion,.pane') ?? undefined,
    collisionPadding: 8,
    sticky: 'always' as const,
  }
}
