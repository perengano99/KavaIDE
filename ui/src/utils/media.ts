export type MediaKind = "image" | "video" | "audio";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "ogv"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "flac", "m4a"]);

export function getMediaKind(path: string | null | undefined): MediaKind | null {
  if (!path)
    return null;
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const name = (slash >= 0 ? path.slice(slash + 1) : path).split("?")[0].split("#")[0];
  const dot = name.lastIndexOf(".");
  if (dot <= 0)
    return null;
  const ext = name.slice(dot + 1).toLowerCase();
  if (IMAGE_EXTS.has(ext))
    return "image";
  if (VIDEO_EXTS.has(ext))
    return "video";
  if (AUDIO_EXTS.has(ext))
    return "audio";
  return null;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024)
    return `${Math.max(0, Math.round(bytes))} B`;
  const units = ["KB", "MB", "GB"];
  let val = bytes / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}
