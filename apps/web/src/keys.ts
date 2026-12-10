export interface KeyEventLike {
  key?: string;
  keyCode?: number;
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}

/**
 * True while an IME is composing, including WebKit's keydown right after `compositionend`
 * (where `isComposing` is already `false` while `keyCode` is still 229).
 */
export function isComposing(event: KeyEventLike): boolean {
  return Boolean(event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229 || event.nativeEvent?.keyCode === 229 || event.key === "Process");
}
