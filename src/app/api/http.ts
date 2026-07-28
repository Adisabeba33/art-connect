/**
 * 303, not 302: after a POST it tells the browser to follow up with a GET, so
 * a refresh on the destination does not re-submit the form and re-run an import.
 */
export const seeOther = (location: string) =>
  new Response(null, { status: 303, headers: { Location: location } });

/** A browser form gets a redirect; a script asking for JSON gets JSON. */
export const wantsJson = (request: Request) =>
  (request.headers.get("accept") ?? "").includes("application/json");
