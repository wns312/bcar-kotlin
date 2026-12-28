// The old site must expose its own crawl rules before the domain move is checked.
// Match SiteRenderer.robots() but keep this independent of inventory and sign-in.
const robots = `User-agent: *
Disallow: /admin
Disallow: /staff
Disallow: /api/
Disallow: /reports/
Disallow: /cars/disclosures/
Disallow: /_geo-
Allow: /

Sitemap: https://chakeycatch.com/sitemap.xml
`;

export default {
  fetch(request) {
    const url = new URL(request.url);
    if (!["bcarmotors.com", "www.bcarmotors.com"].includes(url.hostname) || url.pathname !== "/robots.txt") {
      return new Response(null, { status: 404 });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    return new Response(request.method === "HEAD" ? null : robots, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    });
  },
};
