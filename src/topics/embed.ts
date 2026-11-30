// Local sentence embeddings. The model runs on this machine's CPU: no text is sent anywhere.
// After the one-time model download the library is told not to contact the network at all.
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export interface Embedder {
  readonly model: string;
  readonly dims: number;
  /** Returns one L2-normalised vector per text. */
  embed(texts: string[], prefix?: 'query' | 'passage'): Promise<Float32Array[]>;
}

export const DEFAULT_MODEL = 'Xenova/multilingual-e5-small';
export const DEFAULT_DIMS = 384;
/** Characters of a request that are embedded. The model reads about 512 tokens at most. */
export const MAX_CHARS = 1200;

/**
 * The text that represents a conversation: what the merchant asked, which is the opening
 * message plus the next one or two if the opening is short. Later messages are mostly
 * "ok thanks" and follow-up detail, which blur the topic.
 */
export function requestText(messages: string[]): string {
  let text = '';
  for (const m of messages.slice(0, 3)) {
    if (text.length >= 400) break;
    text += (text ? '\n' : '') + m;
  }
  return text.slice(0, MAX_CHARS).trim();
}

export async function createLocalEmbedder(dataDir: string, model = DEFAULT_MODEL): Promise<Embedder> {
  const { pipeline, env } = await import('@huggingface/transformers');
  const cacheDir = join(dataDir, 'models');
  mkdirSync(cacheDir, { recursive: true });
  env.cacheDir = cacheDir;
  // Once the files are on disk, never touch the network again.
  const present = existsSync(join(cacheDir, ...model.split('/')));
  env.allowRemoteModels = !present;
  const extractor = await pipeline('feature-extraction', model, { dtype: 'q8' });
  env.allowRemoteModels = false;
  return {
    model,
    dims: DEFAULT_DIMS,
    async embed(texts: string[], prefix: 'query' | 'passage' = 'query'): Promise<Float32Array[]> {
      if (texts.length === 0) return [];
      // e5 models expect a task prefix. "query: " is the one for symmetric similarity and for
      // questions; "passage: " is for documents that answer them (help articles).
      const output = await extractor(texts.map((t) => `${prefix}: ${t}`), { pooling: 'mean', normalize: true });
      const data = output.data as Float32Array;
      const dims = output.dims[output.dims.length - 1] as number;
      const out: Float32Array[] = [];
      for (let i = 0; i < texts.length; i++) out.push(data.slice(i * dims, (i + 1) * dims));
      return out;
    },
  };
}

/** Vectors are stored as int8 (one byte per dimension): 384 bytes per conversation. */
export function toInt8(vector: Float32Array): Buffer {
  const out = Buffer.alloc(vector.length);
  for (let i = 0; i < vector.length; i++) out.writeInt8(Math.max(-127, Math.min(127, Math.round(vector[i]! * 127))), i);
  return out;
}

export function fromInt8(buffer: Buffer): Float32Array {
  const out = new Float32Array(buffer.length);
  let norm = 0;
  for (let i = 0; i < buffer.length; i++) {
    const v = buffer.readInt8(i) / 127;
    out[i] = v;
    norm += v * v;
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < out.length; i++) out[i] = out[i]! / norm;
  return out;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  return dot;
}
