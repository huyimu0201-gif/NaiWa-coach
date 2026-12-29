import { afterEach, expect, it } from 'bun:test';
import { ApiError } from '../api';
import { isUnusableVerification, verificationStore } from '../verificationDraft';

const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
  else Reflect.deleteProperty(globalThis, 'sessionStorage');
});

it('expires only structured stale_check responses and retains local answers across reload', () => {
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => data.get(k),
      setItem: (k: string, v: string) => data.set(k, v),
      removeItem: (k: string) => data.delete(k),
    },
  });
  expect(isUnusableVerification(new ApiError('题源变更', 409, { error: 'stale_check' }))).toBe(true);
  expect(isUnusableVerification(new ApiError('Source changed', 400))).toBe(false);
  expect(isUnusableVerification(new ApiError('gateway', 404))).toBe(false);
  const key = 'lesson-A';
  const store = verificationStore(key);
  store.save({ check: { token: 'retired-token' }, answer: '213' });
  store.expire('71 × 3', '213', '用乘法计算');
  expect(verificationStore(key).draft).toBeNull();
  expect(verificationStore(key).expired).toEqual(['71 × 3\n用乘法计算\n213']);
  expect(verificationStore('lesson-B').expired).toEqual([]);
  expect(Array.from(data.values()).join('')).not.toContain('retired-token');
  store.save({ check: { token: 'next-token' }, answer: '' });
  expect(verificationStore(key).draft).toEqual({ check: { token: 'next-token' }, answer: '' });
});
