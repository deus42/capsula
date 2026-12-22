import type { DB } from '../server/schema.ts';
import type { OnboardingGrant, Plan, QuotaKind, QuotaStatus, StarterBucket } from '../server/quota.ts';
import { t } from './i18n.ts';
export type * from '../server/schema.ts';
export type { OnboardingGrant, Plan, QuotaKind, QuotaStatus, StarterBucket };

export interface RunnerState {
  running: boolean;
  currentJobId: string | null;
  lastError: string | null;
  codexBin?: string;
}

export interface AppState {
  db: DB;
  runner: RunnerState;
  recovered: boolean;
  dataDir: string;
}

/** `paywall`: a `free` account asked for what needs Capsula Pro (402); `bucket` names the used-up part of the free setup. */
export class ApiError extends Error {
  status: number;
  paywall?: boolean;
  code?: string;
  bucket?: StarterBucket;
  constructor(status: number, message: string, extra: { paywall?: boolean; code?: string; bucket?: StarterBucket } = {}) {
    super(message);
    this.status = status;
    if (extra.paywall) this.paywall = true;
    if (extra.code) this.code = extra.code;
    if (extra.bucket) this.bucket = extra.bucket;
  }
}

async function parse<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const body = data as { error?: string; paywall?: boolean; code?: string; bucket?: StarterBucket };
    throw new ApiError(res.status, t(body.error || 'Помилка {status}', { status: res.status }), { paywall: res.status === 402 && body.paywall === true, code: body.code, bucket: body.bucket });
  }
  return data as T;
}

/** Accounts mode signs people in with Google; the owner's local site has no accounts. */
/** `owner`: the site's owner, who is also its admin; `test`: one of the owner's test accounts. */
export interface SessionUser { id: string; name: string; email: string; image: string | null; owner: boolean; test?: boolean }
/**
 * `invites: false` when only the owner may have an account. `plan` (null for the owner), `paywallRequired` (a `free`
 * account whose free setup is over) and `onboardingGrant` (what is left of the free setup) exist in accounts mode only.
 */
export interface Session {
  mode: 'local' | 'accounts';
  user: SessionUser | null;
  quota?: QuotaStatus | null;
  plan?: Plan | null;
  paywallRequired?: boolean;
  onboardingGrant?: OnboardingGrant | null;
  support?: string | null;
  invites?: boolean;
  aiEngine?: 'codex' | 'openai-api';
}

/** What is left of one bucket of the free setup, or null where the free setup does not apply (local site, owner, pro). */
export function starterLeft(session: Session | null, bucket: StarterBucket): number | null {
  const g = session?.onboardingGrant;
  return session?.plan === 'free' && g?.active ? g.remaining[bucket] : null;
}

const QUOTA_OUT: Record<QuotaKind, string> = {
  tryon: 'Ліміт примірок на цей місяць вичерпано',
  packshot: 'Ліміт фото речей на цей місяць вичерпано',
  intake: 'Ліміт розпізнавання фото на цей місяць вичерпано',
  styling: 'Ліміт підборів на цей місяць вичерпано',
  advice: 'Ліміт порадника на цей місяць вичерпано',
};

/** Accounts mode: why this kind of AI work cannot start now (allowance used up or the budget paused), else null. */
export function quotaNote(session: Session | null, kind: QuotaKind): string | null {
  const q = session?.quota;
  if (!q || q.owner) return null;
  if (q.paused) return t('Генерацію призупинено до 1-го числа');
  const k = q.kinds[kind];
  return k.limit !== null && k.used >= k.limit ? t(QUOTA_OUT[kind]) : null;
}
export async function getSession(): Promise<Session> {
  return parse(await fetch('/api/session', { cache: 'no-store' }));
}

export async function getState(): Promise<AppState> {
  return parse(await fetch('/api/state', { cache: 'no-store' }));
}

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', 'x-capsula': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return parse<T>(res);
}

/** Accounts mode converts big or HEIC photos in the browser; the owner's local site keeps original bytes (owner rule). */
let convertUploads = false;
export const setUploadConversion = (on: boolean) => { convertUploads = on; };

/** A JPEG of at most 2560 px from what the browser can decode (Safari decodes HEIC); otherwise the file as it is. */
async function browserJpeg(file: File): Promise<File> {
  const heic = /heic|heif/i.test(file.type) || /\.(heic|heif)$/i.test(file.name);
  if (!heic && file.size < 4 * 1024 * 1024) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.9));
    return blob ? new File([blob], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' }) : file;
  } catch {
    return file;
  }
}

export async function uploadFile(original: File, params: Record<string, string>) {
  const file = convertUploads ? await browserJpeg(original) : original;
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`/api/upload?${qs}`, {
    method: 'POST',
    headers: { 'x-capsula': '1', 'x-filename': encodeURIComponent(file.name), 'content-type': file.type || 'application/octet-stream' },
    body: file,
  });
  return parse<{ id: string }>(res);
}

export async function getLog(jobId: string) {
  return parse<{ log: string }>(await fetch(`/api/jobs/${encodeURIComponent(jobId)}/log`));
}

/** `cut`: the picture without its empty studio margin (collages). */
export const thumb = (p: string, w = 720, cut = false) => `/thumb/${p.split('/').map(encodeURIComponent).join('/')}?w=${w}${cut ? '&cut=1' : ''}`;
export const media = (p: string) => `/media/${p.split('/').map(encodeURIComponent).join('/')}`;
