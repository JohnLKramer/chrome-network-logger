const MAX_FOLDER_NAME_LENGTH = 60;

export function kebabCase(title: string): string {
  const kebab = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_FOLDER_NAME_LENGTH)
    .replace(/-+$/, "");
  return kebab === "" ? "untitled" : kebab;
}

export function uniqueFolderName(
  base: string,
  taken: ReadonlySet<string>,
): string {
  if (!taken.has(base)) return base;
  let suffix = 2;
  while (taken.has(`${base}-${suffix}`)) suffix++;
  return `${base}-${suffix}`;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function logFileName(startedAt: Date, pageUrl: string): string {
  const stamp =
    `${startedAt.getFullYear()}-${pad(startedAt.getMonth() + 1)}-${pad(startedAt.getDate())}` +
    `T${pad(startedAt.getHours())}-${pad(startedAt.getMinutes())}`;
  // IPv6 literals bring "[", "]" and ":"; about: and file: URLs have no
  // hostname at all.
  const host = new URL(pageUrl).hostname
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${stamp}-session-${host === "" ? "local" : host}.jsonl`;
}
