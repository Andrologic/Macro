interface CompositionKeyEvent {
  isComposing?: boolean;
  keyCode?: number;
  which?: number;
}

export function isCompositionKeyEvent(
  event: (CompositionKeyEvent & { nativeEvent?: CompositionKeyEvent }) | null,
  compositionActive = false,
): boolean {
  const native = event?.nativeEvent ?? event;
  return Boolean(compositionActive || event?.isComposing || native?.isComposing ||
    event?.keyCode === 229 || event?.which === 229 || native?.keyCode === 229 || native?.which === 229);
}
