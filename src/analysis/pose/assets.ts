/** Loading of model and wasm files that may sit next to the page or on a CDN. */

export async function firstReachable(urls: string[], probe: (u: string) => string = (u) => u): Promise<string> {
  for (const u of urls) {
    try {
      // GET and drop the body: some static hosts do not answer HEAD
      const r = await fetch(probe(u));
      void r.body?.cancel();
      if (r.ok) return u;
    } catch {
      /* try the next one */
    }
  }
  throw new Error(`None of these could be loaded: ${urls.join(", ")}`);
}

export type ModelSource = { modelAssetPath: string } | { modelAssetBuffer: Uint8Array };

/** First reachable model. A .json file holds the model as { "base64": "..." }. */
export async function loadModel(urls: string[]): Promise<ModelSource> {
  const url = await firstReachable(urls);
  if (!url.endsWith(".json")) return { modelAssetPath: url };
  const { base64 } = (await (await fetch(url)).json()) as { base64: string };
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { modelAssetBuffer: bytes };
}
