const TOKEN_KEY = 'microseg.viewer.token';
export const MAX_BYTES = 32 * 1024 ** 2;
export const MAX_PIXELS = 16_000_000;

export function readToken(
  hash: string,
  scrub: () => void,
  storage: Pick<Storage, 'getItem' | 'setItem'>,
): string | null {
  const incoming = new URLSearchParams(hash.slice(1)).get('token');
  if (hash) scrub();
  const token = incoming && /^[A-Za-z0-9_-]+$/.test(incoming) ? incoming : null;
  try {
    if (token) storage.setItem(TOKEN_KEY, token);
    return token ?? storage.getItem(TOKEN_KEY);
  } catch {
    return token;
  }
}

export class PreviewError extends Error {
  readonly status: number;

  constructor(status: number, message = '') {
    super(message);
    this.status = status;
  }
}

export async function postOriginal(
  endpoint: '/api/images/preview' | '/api/images/suggest',
  file: File, token: string | null, signal?: AbortSignal, send = fetch,
  prompt?: string,
) {
  if (!token) throw new PreviewError(401);
  if (file.size > MAX_BYTES) throw new PreviewError(413);
  // An ROI dropped onto the image workspace must also stay in the browser.
  if (/\.roi$/i.test(file.name)) throw new PreviewError(415);

  const response = await send(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream',
      ...(prompt === undefined ? {} : { 'X-MicroSeg-Prompt': prompt }) },
    body: file,
    signal,
    redirect: 'error',
    cache: 'no-store',
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new PreviewError(response.status, typeof error?.detail === 'string' ? error.detail : '');
  }

  return response;
}

export async function requestPreview(
  file: File, token: string | null, signal?: AbortSignal, send = fetch,
) {
  const response = await postOriginal('/api/images/preview', file, token, signal, send);
  const depth = response.headers.get('X-Image-Bit-Depth');
  if (response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'image/png'
      || (depth !== '8' && depth !== '16')) throw new PreviewError(422);

  return { blob: await response.blob(), bitDepth: depth === '8' ? 8 : 16 };
}

export type Preview = {
  file: File;
  url: string;
  width: number;
  height: number;
  bitDepth: number;
};

export async function decodePreview(file: File, token: string | null, signal: AbortSignal): Promise<Preview> {
  const { blob, bitDepth } = await requestPreview(file, token, signal);
  signal.throwIfAborted();
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const { naturalWidth: width, naturalHeight: height } = img;
    if (!width || !height || width * height > MAX_PIXELS) throw new PreviewError(422);
    return { file, url, width, height, bitDepth };
  } catch {
    URL.revokeObjectURL(url);
    throw new PreviewError(422);
  }
}

export class PreviewSlot {
  private pending?: AbortController;
  private current?: Preview;

  private readonly revoke: (url: string) => void;

  constructor(revoke = URL.revokeObjectURL) {
    this.revoke = revoke;
  }

  async load(
    run: (signal: AbortSignal) => Promise<Preview>,
    publish: (result: { image: Preview } | { error: unknown } | { discarded: true }) => void,
    accept = () => true,
  ) {
    this.pending?.abort();
    const request = new AbortController();
    this.pending = request;
    let image: Preview;
    try {
      image = await run(request.signal);
    } catch (error) {
      if (this.pending === request) {
        this.pending = undefined;
        publish({ error });
      }
      return;
    }
    if (this.pending !== request) {
      this.revoke(image.url);
      return;
    }
    this.pending = undefined;
    if (!accept()) {
      this.revoke(image.url);
      publish({ discarded: true });
      return;
    }
    if (this.current) this.revoke(this.current.url);
    this.current = image;
    publish({ image });
  }

  dispose() {
    this.pending?.abort();
    this.pending = undefined;
    if (this.current) this.revoke(this.current.url);
    this.current = undefined;
  }
}
