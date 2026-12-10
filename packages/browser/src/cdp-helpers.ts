/**
 * Small CDP shapes shared by every `BrowserTarget` adapter.
 *
 * Both the Electron and Chrome adapters dispatch the same synthetic input and
 * read the same PNG header, so the mapping lives here once.
 */
import type { BrowserInputEvent } from './target.ts';

/** When to use: a command sender that needs no session argument. */
export type CdpSender = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;

/** Read the pixel size from a PNG header (signature 8 bytes, length 4, "IHDR", width, height). */
export function pngSize(png: Uint8Array): { width: number; height: number } {
  if (png.length < 24) return { width: 0, height: 0 };
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** When to use: translating a portable input event into `Input.dispatch*` calls. */
export async function dispatchCdpInput(send: CdpSender, event: BrowserInputEvent): Promise<void> {
  if (event.type === 'mouse') {
    const type =
      event.action === 'move' ? 'mouseMoved' : event.action === 'down' ? 'mousePressed' : 'mouseReleased';
    await send('Input.dispatchMouseEvent', {
      type,
      x: event.x,
      y: event.y,
      button: event.button ?? 'left',
      clickCount: event.clickCount ?? 1,
      modifiers: event.modifiers ?? 0,
    });
    return;
  }
  const type = event.action === 'down' ? 'keyDown' : event.action === 'up' ? 'keyUp' : 'char';
  await send('Input.dispatchKeyEvent', {
    type,
    key: event.key,
    ...(event.code ? { code: event.code } : {}),
    ...(event.text ? { text: event.text } : {}),
    modifiers: event.modifiers ?? 0,
  });
}
