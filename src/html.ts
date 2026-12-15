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
export function sanitizeHTML(value: string): string {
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
    // No attributes: removes URLs, event handlers, styles, pixels, and remote resources.
    return `<${tag}>${content}${["br", "hr"].includes(tag) ? "" : `</${tag}>`}`;
  }
  return render(parseFragment(value));
}
export function htmlText(value: string): string {
  const safe = sanitizeHTML(value);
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
    return prefix + node.childNodes.map(text).join("");
  }
  return text(fragment).trim();
}
