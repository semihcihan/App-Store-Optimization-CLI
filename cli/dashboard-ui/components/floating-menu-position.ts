const FLOATING_MENU_PADDING = 8;

export function clampFloatingPosition(x: number, y: number, width: number, height: number) {
  const maxX = Math.max(FLOATING_MENU_PADDING, window.innerWidth - width - FLOATING_MENU_PADDING);
  const maxY = Math.max(FLOATING_MENU_PADDING, window.innerHeight - height - FLOATING_MENU_PADDING);
  return {
    x: Math.min(Math.max(x, FLOATING_MENU_PADDING), maxX),
    y: Math.min(Math.max(y, FLOATING_MENU_PADDING), maxY),
  };
}
