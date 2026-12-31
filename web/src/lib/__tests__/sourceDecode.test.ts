import { afterEach, expect, spyOn, test } from 'bun:test';
import { decodeSourceImage } from '../../components/SourcePane';

const scan = { mime: 'image/png', data: 'AQID' };
const originalImage = Object.getOwnPropertyDescriptor(globalThis, 'Image');

function delayedScan() {
  let src = '';
  let complete!: () => void;
  let fail!: () => void;
  const decoded = new Promise<void>((resolve, reject) => { complete = resolve; fail = reject; });
  class Scan {
    naturalWidth = 2480;
    naturalHeight = 3508;
    set src(url: string) { src = url; }
    decode() { return decoded; }
  }
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: Scan });
  return { complete, fail, url: () => src };
}

afterEach(() => {
  if (originalImage) Object.defineProperty(globalThis, 'Image', originalImage);
  else Reflect.deleteProperty(globalThis, 'Image');
});

test('a scan is not published until decoded and reserves its natural aspect ratio', async () => {
  const probe = delayedScan();
  let published = false;
  const result = decodeSourceImage(scan, new AbortController().signal).then(value => {
    published = true;
    return value;
  });
  try {
    await Promise.resolve();
    expect(published).toBe(false);
    expect(probe.url()).toStartWith('blob:');
    probe.complete();
    expect(await result).toEqual({ url: probe.url(), width: 2480, height: 3508 });
  } finally {
    URL.revokeObjectURL(probe.url());
  }
});

test('leaving during decode immediately releases the scan and ignores a late result', async () => {
  const probe = delayedScan();
  const revoke = spyOn(URL, 'revokeObjectURL');
  try {
    const controller = new AbortController();
    const result = decodeSourceImage(scan, controller.signal);
    controller.abort();
    expect(revoke).toHaveBeenCalledWith(probe.url());
    probe.complete();
    expect(await result).toBeNull();
    expect(revoke).toHaveBeenCalledTimes(1);
  } finally {
    revoke.mockRestore();
  }
});

test('bad scans fall back to text and release any created URL', async () => {
  const probe = delayedScan();
  const revoke = spyOn(URL, 'revokeObjectURL');
  try {
    const { signal } = new AbortController();
    const result = decodeSourceImage(scan, signal);
    probe.fail();
    expect(await result).toBeNull();
    expect(revoke).toHaveBeenCalledWith(probe.url());
    expect(await decodeSourceImage({ ...scan, data: 'invalid!' }, signal)).toBeNull();
    expect(revoke).toHaveBeenCalledTimes(1);
  } finally {
    revoke.mockRestore();
  }
});
