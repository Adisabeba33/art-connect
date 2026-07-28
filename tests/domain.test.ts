import { describe, expect, it } from "vitest";
import { InvalidDomainError, normalizeDomain, slugFor, uniqueSlug } from "@/lib/ingest/domain";
import { sanitizeDescription, htmlToText } from "@/lib/html/sanitize";

describe("normalising what someone typed", () => {
  it("reduces every way of writing a site to one domain", () => {
    // All of these are the same gallery. Treating them as different ones is how
    // duplicates appear before a single artwork has been fetched.
    for (const input of [
      "anna-art.com",
      "ANNA-ART.COM",
      "  anna-art.com  ",
      "https://anna-art.com",
      "http://www.anna-art.com/",
      "https://www.anna-art.com/gallery?ref=instagram",
    ]) {
      expect(normalizeDomain(input).domain, input).toBe("anna-art.com");
    }
  });

  it("always fetches over https", () => {
    expect(normalizeDomain("http://anna-art.com").origin).toBe("https://anna-art.com");
  });

  it("refuses things that are not public domains", () => {
    for (const input of ["", "   ", "localhost", "intranet", "anna art", "http://"]) {
      expect(() => normalizeDomain(input), input).toThrow(InvalidDomainError);
    }
  });

  it("keeps a subdomain, since it is a different site", () => {
    expect(normalizeDomain("studio.anna-art.com").domain).toBe("studio.anna-art.com");
  });
});

describe("slugs", () => {
  it("reads as the artist's name, not their DNS", () => {
    expect(slugFor("anna-art.com")).toBe("anna-art");
    expect(slugFor("dukelume.com")).toBe("dukelume");
    expect(slugFor("studio.anna-art.co.uk")).toBe("studio-anna-art");
  });

  it("does not collide", () => {
    const taken = new Set(["anna-art", "anna-art-2"]);
    expect(uniqueSlug("anna-art", taken)).toBe("anna-art-3");
    expect(uniqueSlug("free", taken)).toBe("free");
  });
});

describe("sanitising someone else's HTML (§10)", () => {
  it("keeps the prose and drops the capability", () => {
    const dirty = `
      <p>An oil study, <strong>2024</strong>.</p>
      <script>fetch("/steal")</script>
      <img src=x onerror="alert(1)">
      <iframe src="https://evil.example"></iframe>
      <a href="javascript:alert(1)">click</a>
      <a href="https://anna-art.com">the artist's site</a>
    `;
    const clean = sanitizeDescription(dirty);

    expect(clean).toContain("<strong>2024</strong>");
    expect(clean).toContain('href="https://anna-art.com"');
    expect(clean).not.toMatch(/script|iframe|onerror|javascript:/i);
    // The script's text must not survive as bare words either.
    expect(clean).not.toContain("fetch(");
  });

  it("makes outbound links unable to reach back into our page", () => {
    const clean = sanitizeDescription('<a href="https://anna-art.com">site</a>');
    expect(clean).toMatch(/rel="[^"]*noopener/);
    expect(clean).toMatch(/rel="[^"]*noreferrer/);
  });

  it("falls back to readable plain text", () => {
    expect(htmlToText("<p>Two  lines</p>\n<p>of prose</p>")).toBe("Two lines of prose");
  });
});
