import { define } from '@/utils.ts';

/**
 * `/robots.txt` — nothing is off limits, so this exists to tell crawlers where
 * the sitemap is. The `Sitemap` line has to be an absolute URL, hence a route
 * built from the request's origin (the same way `_app.tsx` builds the
 * canonical link) rather than a static file.
 *
 * Which crawlers reach the site at all is decided in front of the worker, by
 * the Cloudflare rules; this file only speaks to the ones let through.
 */
export const handler = define.handlers({
  GET(ctx) {
    const body = ['User-agent: *', 'Allow: /', '', `Sitemap: ${ctx.url.origin}/sitemap.xml`, ''].join('\n');

    return new Response(body, {
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'public, max-age=3600',
      },
    });
  },
});
