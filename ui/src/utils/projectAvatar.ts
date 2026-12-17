const AVATAR_COLORS = [
  "#8fa35b",
  "#b85ea0",
  "#5a6ef0",
  "#5d8ec9",
  "#d97b59",
  "#c9972e",
  "#4ba38c",
  "#9a6bd6",
];

export function projectInitials(name: string): string {
  const cleaned = name.trim();
  if (!cleaned)
    return "P";
  const words = cleaned.split(/[\s_-]+/).filter(Boolean);
  if (words.length >= 2)
    return (words[0][0] + words[1][0]).toUpperCase();
  const camel = cleaned.match(/[A-Z]/g);
  if (camel && camel.length >= 2)
    return (camel[0] + camel[1]).toUpperCase();
  return cleaned[0].toUpperCase();
}

export function projectAvatarColor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++)
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

export function shortenHomePath(path: string): string {
  return path.replace(/^[A-Za-z]:\\Users\\[^\\]+/i, "~");
}
