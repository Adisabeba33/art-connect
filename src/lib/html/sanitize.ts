// §10: HTML arriving from someone else's site goes through an allow-list
// before it is ever rendered.
//
// This delegates to sanitize-html rather than doing it by hand. A hand-rolled
// sanitiser is a standing invitation — the bypasses live in the parts nobody
// thinks about (mutation XSS, `javascript:` behind entities, `<svg><script>`),
// and getting those right is a library's full-time job, not a helper function's.

import sanitizeHtml from "sanitize-html";

/**
 * Deliberately narrow. This is artwork prose — paragraphs, emphasis, the
 * occasional list or link. Anything an artist's description genuinely needs is
 * here; everything else is a capability we have no reason to accept.
 */
const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    "p", "br", "strong", "em", "b", "i", "u", "s",
    "ul", "ol", "li", "blockquote", "a", "h2", "h3", "h4", "figure", "figcaption",
  ],
  allowedAttributes: {
    // rel and target are here because transformTags below adds them, and the
    // allow-list is applied afterwards — leaving them out silently strips the
    // very protection the transform exists to add.
    a: ["href", "title", "rel", "target"],
  },
  // No data:, no javascript:, no mailto surprises.
  allowedSchemes: ["http", "https"],
  allowedSchemesAppliedToAttributes: ["href"],
  // Someone else's link should not be able to reach back into our page, and
  // should not pass our referrer along either.
  transformTags: {
    a: sanitizeHtml.simpleTransform("a", {
      rel: "nofollow noopener noreferrer ugc",
      target: "_blank",
    }),
  },
  // Drop the contents of anything disallowed rather than leaving script text
  // sitting in the output as bare words.
  nonTextTags: ["style", "script", "textarea", "option", "noscript"],
};

export function sanitizeDescription(html: string): string {
  return sanitizeHtml(html, OPTIONS);
}

/** Plain-text fallback: strip everything, collapse whitespace. */
export function htmlToText(html: string): string {
  const stripped = sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} });
  return stripped.replace(/\s+/g, " ").trim();
}
