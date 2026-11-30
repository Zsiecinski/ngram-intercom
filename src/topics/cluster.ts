// Clustering maths for topics. Pure functions over normalised vectors, no I/O.

export type Vec = Float32Array;

export function dot(a: Vec, b: Vec): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

export function normalize(v: Vec): Vec {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i]! * v[i]!;
  n = Math.sqrt(n) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i]! / n;
  return out;
}

export function meanVector(vectors: Vec[]): Vec {
  const dims = vectors[0]?.length ?? 0;
  const mean = new Float32Array(dims);
  for (const v of vectors) for (let i = 0; i < dims; i++) mean[i] = mean[i]! + v[i]!;
  for (let i = 0; i < dims; i++) mean[i] = mean[i]! / Math.max(1, vectors.length);
  return mean;
}

/**
 * Sentence embeddings of one domain all point roughly the same way (random pairs here score 0.83).
 * Subtracting the corpus mean and renormalising removes that shared direction, so similarity
 * reflects topic rather than "this is a support message".
 */
export function center(v: Vec, mean: Vec): Vec {
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i]! - mean[i]!;
  return normalize(out);
}

/** Small deterministic generator so a fit is reproducible. */
export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

export interface KMeansResult {
  centroids: Vec[];
  /** Index of the centroid each vector belongs to. */
  assign: Int32Array;
  /** Similarity of each vector to its centroid. */
  sims: Float32Array;
}

/** Spherical k-means with k-means++ seeding. Vectors must be normalised. */
export function kmeans(vectors: Vec[], k: number, iterations = 20, seed = 7): KMeansResult {
  const n = vectors.length;
  const dims = vectors[0]?.length ?? 0;
  k = Math.max(1, Math.min(k, n));
  const random = rng(seed);
  const centroids: Vec[] = [vectors[Math.floor(random() * n)]!.slice()];
  const best = new Float32Array(n).fill(-1);
  while (centroids.length < k) {
    const last = centroids[centroids.length - 1]!;
    let total = 0;
    const weight = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const s = dot(vectors[i]!, last);
      if (s > best[i]!) best[i] = s;
      const d = Math.max(0, 1 - best[i]!);
      weight[i] = d * d;
      total += weight[i]!;
    }
    let pick = random() * total;
    let chosen = n - 1;
    for (let i = 0; i < n; i++) {
      pick -= weight[i]!;
      if (pick <= 0) {
        chosen = i;
        break;
      }
    }
    centroids.push(vectors[chosen]!.slice());
  }
  const assign = new Int32Array(n);
  const sims = new Float32Array(n);
  for (let iter = 0; iter < iterations; iter++) {
    let moved = 0;
    for (let i = 0; i < n; i++) {
      let bi = 0;
      let bs = -2;
      const v = vectors[i]!;
      for (let c = 0; c < centroids.length; c++) {
        const s = dot(v, centroids[c]!);
        if (s > bs) {
          bs = s;
          bi = c;
        }
      }
      if (assign[i] !== bi) moved += 1;
      assign[i] = bi;
      sims[i] = bs;
    }
    const sums = centroids.map(() => new Float32Array(dims));
    const counts = new Int32Array(centroids.length);
    for (let i = 0; i < n; i++) {
      const s = sums[assign[i]!]!;
      const v = vectors[i]!;
      for (let d = 0; d < dims; d++) s[d] = s[d]! + v[d]!;
      counts[assign[i]!] = counts[assign[i]!]! + 1;
    }
    for (let c = 0; c < centroids.length; c++) if (counts[c]! > 0) centroids[c] = normalize(sums[c]!);
    if (iter > 0 && moved < n * 0.002) break;
  }
  return { centroids, assign, sims };
}

/** How many clusters to ask for: finer for big apps, at least a handful for small ones. */
export function chooseK(n: number): number {
  if (n < 30) return Math.max(1, Math.floor(n / 8));
  return Math.max(4, Math.min(160, Math.round(Math.sqrt(n) * 1.3)));
}

export interface Cluster {
  centroid: Vec;
  members: number[];
  sims: number[];
}

/**
 * Fits topics for one set of vectors:
 * 1. k-means,
 * 2. merge clusters whose centroids are nearly the same (k-means often splits one topic in two),
 * 3. drop the loosest members of each cluster (they are "miscellaneous", not that topic),
 * 4. drop clusters that end up too small.
 * Returns clusters with member indexes into `vectors`. Unassigned vectors are in none.
 */
export function fitClusters(vectors: Vec[], opts: { k?: number; mergeSim?: number; minSim?: number; minSize?: number; seed?: number } = {}): Cluster[] {
  if (vectors.length === 0) return [];
  const mergeSim = opts.mergeSim ?? 0.8;
  const minSim = opts.minSim ?? 0.3;
  const minSize = opts.minSize ?? 4;
  const km = kmeans(vectors, opts.k ?? chooseK(vectors.length), 20, opts.seed ?? 7);

  // Merge near-identical centroids with a simple union-find, largest clusters first.
  const sizes = km.centroids.map(() => 0);
  for (let i = 0; i < vectors.length; i++) sizes[km.assign[i]!] = sizes[km.assign[i]!]! + 1;
  const parent = km.centroids.map((_, i) => i);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x]!)));
  for (let a = 0; a < km.centroids.length; a++) {
    for (let b = a + 1; b < km.centroids.length; b++) {
      if (dot(km.centroids[a]!, km.centroids[b]!) >= mergeSim) {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) parent[sizes[ra]! >= sizes[rb]! ? rb : ra] = sizes[ra]! >= sizes[rb]! ? ra : rb;
      }
    }
  }
  const groups = new Map<number, number[]>();
  for (let i = 0; i < vectors.length; i++) {
    const root = find(km.assign[i]!);
    const list = groups.get(root);
    if (list) list.push(i);
    else groups.set(root, [i]);
  }
  const clusters: Cluster[] = [];
  for (const members of groups.values()) {
    const centroid = normalize(meanVector(members.map((i) => vectors[i]!)));
    const kept: number[] = [];
    const sims: number[] = [];
    for (const i of members) {
      const s = dot(vectors[i]!, centroid);
      if (s >= minSim) {
        kept.push(i);
        sims.push(s);
      }
    }
    if (kept.length >= minSize) clusters.push({ centroid: normalize(meanVector(kept.map((i) => vectors[i]!))), members: kept, sims });
  }
  return clusters.sort((a, b) => b.members.length - a.members.length);
}

export function nearest(v: Vec, centroids: Vec[]): { index: number; sim: number } {
  let index = -1;
  let sim = -2;
  for (let c = 0; c < centroids.length; c++) {
    const s = dot(v, centroids[c]!);
    if (s > sim) {
      sim = s;
      index = c;
    }
  }
  return { index, sim };
}
