/**
 * Markdown for write-ups the agent attaches (explanations, side answers, branch reports). The text
 * comes from a model, so raw HTML is shown escaped, links keep only safe schemes and images render
 * as their alt text: the page never loads or runs anything a write-up names.
 */
import { Marked, type Tokens } from "marked";

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const SAFE_HREF = /^(https?:|mailto:|#|\/(?!\/)|\.{0,2}\/|[\w.-]+(?:\/|$))/i;

const marked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    html({ text }: Tokens.HTML | Tokens.Tag) {
      return escapeHtml(text);
    },
    link({ href, title, tokens }: Tokens.Link) {
      const text = this.parser.parseInline(tokens);
      if (!SAFE_HREF.test(href.trim()) || /^\s*(javascript|data|vbscript):/i.test(href)) return text;
      const external = /^https?:/i.test(href);
      return `<a href="${escapeHtml(href)}"${title ? ` title="${escapeHtml(title)}"` : ""}${external ? ' target="_blank" rel="noreferrer noopener"' : ""}>${text}</a>`;
    },
    image({ text }: Tokens.Image) {
      return escapeHtml(text);
    },
  },
});

const cache = new Map<string, string>();

export function renderMarkdown(text: string): string {
  const hit = cache.get(text);
  if (hit !== undefined) return hit;
  const html = marked.parse(text, { async: false }) as string;
  if (cache.size > 300) cache.clear();
  cache.set(text, html);
  return html;
}
