// Called only after the Host has checked the local model files.
export async function loadPipeline(dir: string, cache: string) {
  const { pipeline } = await import("@huggingface/transformers");
  const pipe = await pipeline("feature-extraction", dir, {
    dtype: "q8",
    local_files_only: true,
    cache_dir: cache,
  });
  return async (texts: string[]) => {
    const out = await pipe(texts, { pooling: "mean", normalize: true });
    return (out.tolist() as number[][]).map((v) => Float32Array.from(v));
  };
}
