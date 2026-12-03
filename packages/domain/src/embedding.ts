// Deterministic hashed-token embedding. It needs no model and makes no network
// call, so it is safe to run inside the tenant boundary. It captures lexical
// overlap (words and adjacent word pairs) rather than meaning; a model embedding
// of the same dimension can replace it later without a schema change, provided
// every stored vector is recomputed with the same model.

export const embeddingDimension = 384;
export const embeddingModel = "hashed-tokens-v1";

function fnv1a(text: string, seed: number) {
  let hash = 0x811c9dc5 ^ seed;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function tokens(text: string) {
  return (text
    .toLowerCase()
    .normalize("NFKC")
    .match(/[\p{L}\p{N}]{2,}/gu) ?? []) as string[];
}

/**
 * Returns an L2-normalised vector of embeddingDimension numbers rounded to six
 * decimals, or null when the text has no tokens to embed.
 */
export function hashedEmbedding(
  text: string,
  dimension = embeddingDimension,
): number[] | null {
  if (!Number.isInteger(dimension) || dimension < 8 || dimension > 4096)
    throw new RangeError(
      "Embedding dimension must be an integer from 8 to 4096",
    );
  const words = tokens(text).slice(0, 20000);
  if (words.length === 0) return null;
  const features = new Map<string, number>();
  const add = (feature: string) =>
    features.set(feature, (features.get(feature) ?? 0) + 1);
  for (let i = 0; i < words.length; i++) {
    add("w:" + words[i]);
    if (i + 1 < words.length) add("b:" + words[i] + " " + words[i + 1]);
  }
  const vector = new Array<number>(dimension).fill(0);
  for (const [feature, count] of features) {
    const slot = fnv1a(feature, 0) % dimension;
    const sign = fnv1a(feature, 0x9e3779b9) & 1 ? 1 : -1;
    vector[slot] += sign * (1 + Math.log(count));
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (norm === 0) return null;
  return vector.map((value) => Math.round((value / norm) * 1e6) / 1e6);
}

/** Cosine similarity of two equal-length vectors; 0 when either is all zeros. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]) {
  if (a.length !== b.length) throw new RangeError("Vectors differ in length");
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/** Text form accepted by pgvector, for example "[0.1,-0.2,0.3]". */
export function toPgVector(vector: readonly number[]) {
  if (!vector.every(Number.isFinite))
    throw new RangeError("Vector has a non-finite value");
  return "[" + vector.join(",") + "]";
}
