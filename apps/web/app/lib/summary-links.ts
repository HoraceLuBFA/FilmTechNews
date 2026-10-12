export interface SummaryPart {
  text: string;
  href?: string;
}

/** Only explicit HTTP(S) Markdown links become anchors; all other content stays plain text. */
export function summaryParts(text: string): SummaryPart[] {
  const parts: SummaryPart[] = [];
  let offset = 0;
  for (const match of text.matchAll(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi)) {
    try {
      const url = new URL(match[2]!);
      if (!url.hostname || url.username || url.password) continue;
    } catch {
      continue;
    }
    if (match.index > offset) parts.push({ text: text.slice(offset, match.index) });
    parts.push({ text: match[1]!, href: match[2]! });
    offset = match.index + match[0].length;
  }
  if (offset < text.length) parts.push({ text: text.slice(offset) });
  return parts;
}
