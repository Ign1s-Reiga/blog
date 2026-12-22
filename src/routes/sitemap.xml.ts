import { define } from '@/utils.ts';
import { getDB } from '@/lib/db.ts';
import { listSitemapEntries } from '@/lib/posts.ts';

interface SitemapUrl {
  path: string;
  lastmod?: Date;
}

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function renderSitemap(origin: string, urls: SitemapUrl[]): string {
  const entries = urls.map(({ path, lastmod }) => {
    const loc = `<loc>${escapeXml(`${origin}${path}`)}</loc>`;
    return lastmod ? `  <url>${loc}<lastmod>${lastmod.toISOString()}</lastmod></url>` : `  <url>${loc}</url>`;
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...entries,
    '</urlset>',
    '',
  ].join('\n');
}

/**
 * `/sitemap.xml` — the listing pages, every published post and every series
 * with a published part. Built per request from D1, like the pages themselves,
 * so a post the CMS publishes shows up without a deploy.
 *
 * URLs use the request's origin, the same way `_app.tsx` builds the canonical
 * link, so the two always agree.
 */
export const handler = define.handlers({
  async GET(ctx) {
    const { posts, series } = await listSitemapEntries(getDB(ctx));

    // Posts come newest-published first, but an older one may have been edited
    // since; the listings change whenever any of them does.
    const latest = posts.reduce<Date | undefined>(
      (max, post) => (!max || post.updatedAt > max ? post.updatedAt : max),
      undefined,
    );

    const xml = renderSitemap(ctx.url.origin, [
      { path: '/', lastmod: latest },
      { path: '/posts', lastmod: latest },
      { path: '/about' },
      ...posts.map((post) => ({ path: `/posts/${encodeURIComponent(post.slug)}`, lastmod: post.updatedAt })),
      ...series.map((s) => ({ path: `/series/${encodeURIComponent(s.slug)}`, lastmod: s.updatedAt })),
    ]);

    return new Response(xml, {
      headers: {
        'content-type': 'application/xml; charset=utf-8',
        'cache-control': 'public, max-age=3600',
      },
    });
  },
});
