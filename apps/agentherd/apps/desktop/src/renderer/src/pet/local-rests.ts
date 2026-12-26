// The optional build and the renderer share IDs and timing, never filesystem paths.
export const localRests = [
  { file: "resting-slow-look-up.webp", name: "慢慢仰头", frames: 42, first: 3000, step: 100 },
  { file: "resting-hands-back.webp", name: "背手发呆", frames: 31, first: 4000, step: 40 },
] as const;

export const previewAsset = (file: string) => `assets/${file.replace(/\.webp$/, "-local.webp")}`;
