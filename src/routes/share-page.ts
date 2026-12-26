import { readFile } from 'node:fs/promises';
import path from 'node:path';

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Raw text: escaping happens when it is written into the page. */
export interface ShareCard {
  title: string;
  description: string;
}

/** Reads the bundled index once; a missing bundle rejects and is retried next time. */
export function indexTemplate(webDir: string) {
  let template: Promise<string> | undefined;
  return async () => {
    template ??= readFile(path.join(webDir, 'index.html'), 'utf8');
    try {
      return await template;
    } catch (error) {
      template = undefined;
      throw error;
    }
  };
}

/** Link previews read the server HTML, so the card has to be in it before any script runs. */
export function withShareCard(page: string, card: ShareCard) {
  const title = escapeHtml(card.title),
    description = escapeHtml(card.description);
  const metadata = [
    `<meta name="description" content="${description}">`,
    `<meta property="og:title" content="${title}">`,
    `<meta property="og:description" content="${description}">`,
  ].join('\n');
  // Function replacements keep "$&" in user-provided names literal.
  return page
    .replace(/<title>.*?<\/title>/is, () => `<title>${title}</title>`)
    .replace(/<\/head>/i, () => `${metadata}\n</head>`);
}
