const windowsDrivePattern = /^[A-Za-z]:[\\/]/;

function isWindowsPath(value: string): boolean {
  return windowsDrivePattern.test(value) || value.startsWith("\\\\");
}

// The filesystem belongs to the server. A Windows browser can be connected
// to Linux and a POSIX filename may itself contain backslashes.
export function serverBasename(value: string): string {
  return value.split(isWindowsPath(value) ? /[\\/]/ : "/").pop() || value;
}

export function resolveChangedFile(value: string, cwd?: string): string {
  if (value.startsWith("/") || isWindowsPath(value)) return value;
  if (cwd && isWindowsPath(cwd)) return cwd.replace(/[\\/]$/, "") + "\\" + value.replaceAll("/", "\\");
  return (cwd ?? "").replace(/\/$/, "") + "/" + value;
}

function normalizeLocalPath(value: string): string {
  const drive = windowsDrivePattern.test(value);
  const parts: string[] = [];
  for (const part of (drive ? value.slice(3) : value).split(drive ? /[\\/]/ : "/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return drive ? value.slice(0, 2) + "\\" + parts.join("\\") : "/" + parts.join("/");
}

export function resolveLocalFileHref(href: string | undefined, cwd?: string): { path: string; pdfPage?: number } | null {
  if (!href) return null;
  let source = href.trim();
  if (!source || source.startsWith("#") || source.startsWith("//")) return null;
  if (/^(?:file:\/\/\/|sandbox:\/)/i.test(source)) {
    source = source.replace(/^(?:file:\/\/|sandbox:)/i, "");
    if (/^\/[A-Za-z]:[\\/]/.test(decodePath(source))) source = source.slice(1);
  } else if (
    !windowsDrivePattern.test(decodePath(source)) &&
    (/^(?:https?|mailto|tel|data|blob|javascript|file|sandbox):/i.test(source) ||
      (/^[a-z][a-z\d+.-]*:/i.test(source) && !/:\d+(?::\d+)?$/.test(source)))
  ) {
    return null;
  }
  const hash = source.indexOf("#");
  const beforeHash = decodePath(hash < 0 ? source : source.slice(0, hash));
  let pdfPage: number | undefined;
  let value: string;
  if (/\.pdf$/i.test(beforeHash) && hash >= 0) {
    const page = new URLSearchParams(source.slice(hash + 1)).get("page");
    const number = page && /^\d+$/.test(page) ? Number(page) : 0;
    if (Number.isSafeInteger(number) && number > 0) pdfPage = number;
    value = beforeHash;
  } else {
    value = decodePath(source.replace(/#L\d+(?:C\d+)?$/i, "")).replace(/:\d+(?::\d+)?$/, "");
  }
  if (!value || value.includes("\0")) return null;
  // Do not turn a UNC authority or Windows device namespace from Markdown
  // into an automatic, authenticated file request from the server.
  if (/^[\\/]{2}/.test(value)) return null;
  if (!cwd && !value.startsWith("/") && !windowsDrivePattern.test(value)) return null;
  const filePath = resolveChangedFile(value, cwd);
  if (filePath.startsWith("\\\\")) return null;
  return { path: normalizeLocalPath(filePath), ...(pdfPage ? { pdfPage } : {}) };
}

function decodePath(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}
