import type { IconName, IconTone } from "./types";

export interface FileIconSpec {
  name: IconName;
  tone: IconTone;
}

const EXACT_FILES: Record<string, FileIconSpec> = {
  "pom.xml": { name: "build.maven-tool", tone: "java" },
  "build.gradle": { name: "build.gradle-tool", tone: "folder-src" },
  "build.gradle.kts": { name: "build.gradle-tool", tone: "folder-src" },
  "settings.gradle": { name: "build.gradle-tool", tone: "folder-src" },
  "settings.gradle.kts": { name: "build.gradle-tool", tone: "folder-src" },
  "gradle.properties": { name: "build.gradle-tool", tone: "muted" },
  "gradlew": { name: "file.shell", tone: "run" },
  "gradlew.bat": { name: "file.shell", tone: "run" },
  ".gitignore": { name: "git.branch", tone: "git-mod" },
  ".gitattributes": { name: "git.branch", tone: "git-mod" },
  ".gitmodules": { name: "git.branch", tone: "git-mod" },
  ".gitkeep": { name: "git.branch", tone: "git-mod" },
  "dockerfile": { name: "file.docker", tone: "info" },
  ".dockerignore": { name: "file.docker", tone: "info" },
  "docker-compose.yml": { name: "file.docker", tone: "info" },
  "docker-compose.yaml": { name: "file.docker", tone: "info" },
  "compose.yml": { name: "file.docker", tone: "info" },
  "compose.yaml": { name: "file.docker", tone: "info" },
  "license": { name: "file.license", tone: "warn" },
  "copying": { name: "file.license", tone: "warn" },
  "notice": { name: "file.license", tone: "warn" },
};

const EXT_GROUPS: Array<[readonly string[], FileIconSpec]> = [
  [[".java"], { name: "file.java", tone: "java" }],
  [[".gradle", ".gradle.kts"], { name: "build.gradle-tool", tone: "folder-src" }],
  [[".kt", ".kts"], { name: "file.kotlin", tone: "folder-src" }],
  [[".groovy", ".gvy"], { name: "file.groovy", tone: "folder-src" }],
  [[".json", ".json5", ".jsonc", ".mcmeta"], { name: "file.json", tone: "warn" }],
  [[".toml"], { name: "file.toml", tone: "warn" }],
  [[".xml", ".fxml", ".xsd", ".xsl", ".xslt", ".iml"], { name: "file.xml", tone: "warn" }],
  [[".yml", ".yaml"], { name: "file.yaml", tone: "info" }],
  [[".properties", ".ini", ".cfg", ".conf"], { name: "file.properties", tone: "muted" }],
  [[".md", ".mdx", ".markdown"], { name: "file.markdown", tone: "info" }],
  [[".txt", ".log", ".out", ".csv", ".tsv"], { name: "file.text-log", tone: "muted" }],
  [
    [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".ico", ".tiff", ".tif", ".tga", ".psd", ".avif"],
    { name: "file.image", tone: "folder-res" },
  ],
  [[".svg"], { name: "file.svg", tone: "folder-res" }],
  [[".ogg", ".mp3", ".wav", ".flac", ".aac", ".m4a", ".opus", ".wma", ".mid", ".midi"], { name: "file.audio", tone: "info" }],
  [[".mp4", ".webm", ".mkv", ".mov", ".avi", ".m4v"], { name: "file.video", tone: "info" }],
  [[".ttf", ".otf", ".woff", ".woff2", ".eot"], { name: "file.font", tone: "info" }],
  [[".sh", ".bash", ".zsh", ".fish", ".ps1", ".bat", ".cmd"], { name: "file.shell", tone: "run" }],
  [[".sql", ".db", ".sqlite", ".sqlite3"], { name: "file.sql", tone: "info" }],
  [
    [".html", ".htm", ".css", ".scss", ".sass", ".less", ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".vue"],
    { name: "file.web", tone: "folder-src" },
  ],
  [[".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar", ".jar", ".war", ".ear"], { name: "file.archive", tone: "muted" }],
  [[".class", ".exe", ".dll", ".so", ".dylib", ".bin", ".dat", ".nbt", ".mca"], { name: "file.binary", tone: "muted" }],
];

export function resolveFileIcon(fileName: string): FileIconSpec {
  const base = fileName.split(/[\\/]/).pop()?.toLowerCase() ?? fileName.toLowerCase();

  const exact = EXACT_FILES[base];
  if (exact)
    return exact;

  if (base === ".env" || base.startsWith(".env."))
    return { name: "file.env", tone: "warn" };

  if (base.startsWith("dockerfile."))
    return { name: "file.docker", tone: "info" };

  if (base.startsWith("license."))
    return { name: "file.license", tone: "warn" };

  for (const [exts, spec] of EXT_GROUPS)
    for (const ext of exts)
      if (base.endsWith(ext))
        return spec;

  return { name: "file.default", tone: "muted" };
}
