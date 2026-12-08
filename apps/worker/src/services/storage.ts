import { bytesToHex } from '../lib/crypto.js';
import type { Env } from '../types.js';

/** 正文对象：完整 text/html 的 JSON（见 mail-body.ts） */
export function bodyKey(seed?: string): string {
  return `body/${seed ?? crypto.randomUUID()}.json`;
}

/**
 * 一次写入尝试的随机后缀（16 位十六进制）。失败、被拒或被替换的对象会登记清理台账，而 R2 删除与 D1 不在
 * 同一事务里，清理判定之后才写回同名对象的话仍会被删掉；所以重试一律换新对象名，登记过清理的名字不再写入。
 */
export function attemptSuffix(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 16);
}

/** attempt：收件链路每次尝试的后缀（见 attemptSuffix），发信不带 */
export function attachmentKey(
  messageId: number,
  seq: number,
  hash16: string,
  ext: string,
  attempt?: string,
): string {
  return `att/${messageId}/${seq}_${hash16}${attempt ? `_${attempt}` : ''}${ext}`;
}

export async function sha256Hex16(buffer: ArrayBuffer | Uint8Array): Promise<string> {
  const data = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return bytesToHex(new Uint8Array(digest)).slice(0, 16);
}

export function getExt(filename: string | undefined | null): string {
  const name = String(filename || '');
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  const ext = name.slice(dot).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '';
}

export async function putJson(env: Env, key: string, obj: unknown): Promise<void> {
  await env.r2.put(key, JSON.stringify(obj), {
    httpMetadata: { contentType: 'application/json' },
  });
}

export async function getJson<T>(env: Env, key: string): Promise<T | null> {
  const obj = await env.r2.get(key);
  if (!obj) return null;
  return (await obj.json()) as T;
}

export async function putObject(
  env: Env,
  key: string,
  body: ArrayBuffer | Uint8Array,
  contentType: string,
): Promise<void> {
  await env.r2.put(key, body, { httpMetadata: { contentType } });
}

export async function getObject(env: Env, key: string): Promise<R2ObjectBody | null> {
  return env.r2.get(key);
}
