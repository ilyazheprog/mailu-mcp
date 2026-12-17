import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
const tags = new Set([
  "p",
  "br",
  "b",
  "strong",
  "i",
  "em",
  "u",
  "s",
  "ul",
  "ol",
  "li",
  "blockquote",
  "pre",
  "code",
  "h1",
  "h2",
  "h3",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "div",
  "span",
  "hr",
  "a",
]);
const suppress = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "svg",
  "math",
  "template",
  "form",
  "input",
  "button",
  "img",
  "video",
  "audio",
  "link",
  "meta",
]);
export function escapeHTML(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
function webLink(raw: string): string | undefined {
  if (!/^https?:\/\/[^/\\?#]/i.test(raw) || /[\p{Cc}\\ ]/u.test(raw)) return;
  try {
    const url = new URL(raw);
    if (!url.hostname || url.username || url.password) return;
    return url.href;
  } catch {
    return;
  }
}

// Received mail never retains attributes, even for apparently safe destinations.
export function sanitizeHTML(value: string): string {
  return rebuild(value, false);
}

export function sanitizeDraftHTML(value: string): string {
  return rebuild(value, true);
}

function rebuild(value: string, outgoing: boolean): string {
  type Node = DefaultTreeAdapterMap["node"];
  function render(node: Node, depth = 0): string {
    if (depth > 100) return "";
    if (node.nodeName === "#text")
      return escapeHTML((node as DefaultTreeAdapterMap["textNode"]).value);
    if (!("childNodes" in node)) return "";
    const tag = "tagName" in node ? node.tagName : "";
    if (suppress.has(tag)) return "";
    const content = node.childNodes
      .map((child) => render(child, depth + 1))
      .join("");
    if (!tags.has(tag)) return content;
    if (outgoing && tag === "a" && "attrs" in node) {
      const raw = node.attrs.find(
        (a) => a.name === "href" && !a.namespace,
      )?.value;
      const href = raw && webLink(raw);
      return href ? `<a href="${escapeHTML(href)}">${content}</a>` : content;
    }
    return `<${tag}>${content}${["br", "hr"].includes(tag) ? "" : `</${tag}>`}`;
  }
  return render(parseFragment(value));
}
export function htmlText(value: string): string {
  return extractText(sanitizeHTML(value));
}

export function draftText(value: string): string {
  return extractText(sanitizeDraftHTML(value));
}

function extractText(safe: string): string {
  const fragment = parseFragment(safe);
  function text(node: DefaultTreeAdapterMap["node"]): string {
    if (node.nodeName === "#text")
      return (node as DefaultTreeAdapterMap["textNode"]).value;
    if (!("childNodes" in node)) return "";
    const prefix =
      "tagName" in node &&
      ["p", "br", "div", "li", "tr", "blockquote"].includes(node.tagName)
        ? "\n"
        : "";
    const label = node.childNodes.map(text).join("");
    if ("tagName" in node && node.tagName === "a") {
      const href = node.attrs.find((a) => a.name === "href")?.value;
      if (href && label.trim() !== href)
        return label ? `${label} (${href})` : href;
    }
    return prefix + label;
  }
  return text(fragment).trim();
}
