export interface NaiwaDesktopBridge {
  pickFolder?: () => Promise<string | null>;
  setAppearance?: (dark: boolean, surface: string, text: string) => void;
}

declare global {
  interface Window {
    naiwaDesktop?: NaiwaDesktopBridge;
  }
}

export function isNativeDesktop(): boolean {
  return typeof window !== 'undefined' && Boolean(window.naiwaDesktop);
}

export function syncNativeAppearance(root: HTMLElement, dark: boolean): void {
  const bridge = window.naiwaDesktop;
  if (!bridge?.setAppearance) return;
  const styles = getComputedStyle(root);
  const surface = styles.getPropertyValue('--window-surface').trim();
  const text = styles.getPropertyValue('--ink').trim();
  bridge.setAppearance(dark, surface, text);
}

export function hasNativeFolderPicker(): boolean {
  return typeof window !== 'undefined' && typeof window.naiwaDesktop?.pickFolder === 'function';
}

export async function pickNativeFolder(): Promise<string | null> {
  if (!hasNativeFolderPicker()) return null;
  const selected = await window.naiwaDesktop!.pickFolder!();
  return typeof selected === 'string' && selected.trim() ? selected.trim() : null;
}
