import { and, asc, desc, eq, type SQL, sql } from 'drizzle-orm';
import { getDB } from '@/lib/db.ts';
import { posts, series } from '@/lib/db-schema.ts';
import type { Post, Series } from '@/lib/db-schema.ts';

type DB = ReturnType<typeof getDB>;

export interface ListPostsOptions {
  /**
   * Search term; skipped when empty/undefined. A leading `#` matches one of the
   * post's tags exactly, anything else is a title substring. Both are
   * case-insensitive for ASCII, which is all SQLite's `like`/`lower` fold.
   */
  q?: string;
  /** Gate drafts. Callers decide based on auth (public listings pass `true`). */
  publishedOnly: boolean;
  limit: number;
  offset: number;
}

export interface ListPostsResult {
  rows: Post[];
  total: number;
}

/**
 * Neutralise the `LIKE` wildcards in a user-supplied term so it matches
 * literally. Without this a search for `%` matched every post, and `_` any
 * single character. The backslash itself is escaped first, so a searched-for
 * `\` stays a `\` rather than escaping whatever follows it.
 */
function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * `#tag` searches the `tags` array, everything else the title.
 *
 * `tags` is a JSON array in a text column, so `json_each` expands it and each
 * element is compared whole — a substring match over the raw JSON would blur
 * `#rust` into `rustacean`. The column is nullable and `json_each(NULL)` is an
 * error, hence the coalesce. A lone `#` has no tag to match and falls through
 * to the title, which is also what the search box's `#tag` hint implies.
 */
function searchCondition(q: string): SQL {
  const tag = q.startsWith('#') ? q.slice(1).trim() : '';
  if (tag) {
    return sql`exists (select 1 from json_each(coalesce(${posts.tags}, '[]')) where lower(value) = lower(${tag}))`;
  }
  // drizzle's `like()` has no place for an ESCAPE clause, so the comparison is
  // spelled out; without it the backslashes above would be matched literally.
  return sql`${posts.title} like ${`%${escapeLike(q)}%`} escape '\\'`;
}

/**
 * Paginated post listing used by the `/` and `/posts` pages. The caller owns
 * page/limit → offset math and response shaping; this only runs the filtered
 * query and its matching count.
 *
 * Newest first, by `publishedAt`. SQLite sorts NULL below every other value, so
 * a DESC ordering puts unpublished drafts last when the caller asks for them.
 * `id` breaks ties: without a total order the same row can appear on two pages
 * (or on none) as the offset moves.
 */
export async function listPosts(
  db: DB,
  { q, publishedOnly, limit, offset }: ListPostsOptions,
): Promise<ListPostsResult> {
  const conditions = [];
  if (q) conditions.push(searchCondition(q));
  if (publishedOnly) conditions.push(eq(posts.published, true));
  const where = conditions.length ? and(...conditions) : undefined;

  const [rows, [{ count }]] = await Promise.all([
    db.select().from(posts).where(where).orderBy(desc(posts.publishedAt), desc(posts.id)).limit(limit).offset(offset),
    db
      .select({ count: sql<number>`count(*)` })
      .from(posts)
      .where(where),
  ]);

  return { rows, total: count };
}

export async function getPostBySlug(db: DB, slug: string): Promise<Post | null> {
  const [post] = await db.select().from(posts).where(eq(posts.slug, slug)).limit(1);
  return post ?? null;
}

export interface SeriesLink {
  slug: string;
  title: string;
}

export interface SeriesNav {
  slug: string;
  title: string;
  part: number;
  total: number;
  prev: SeriesLink | null;
  next: SeriesLink | null;
}

/**
 * Position of `post` among the published parts of its series, with prev/next
 * links. Returns undefined when the post isn't in a series, the series row is
 * missing, or the post isn't among its published members.
 */
export async function getSeriesNav(db: DB, post: Post): Promise<SeriesNav | undefined> {
  if (post.seriesId === null) return undefined;

  const [s] = await db.select().from(series).where(eq(series.id, post.seriesId)).limit(1);
  if (!s) return undefined;

  const members = await db
    .select({ slug: posts.slug, title: posts.title })
    .from(posts)
    .where(and(eq(posts.seriesId, s.id), eq(posts.published, true)))
    .orderBy(asc(posts.seriesOrder));
  const index = members.findIndex((m) => m.slug === post.slug);
  if (index === -1) return undefined;

  return {
    slug: s.slug,
    title: s.title,
    part: index + 1,
    total: members.length,
    prev: members[index - 1] ?? null,
    next: members[index + 1] ?? null,
  };
}

export async function getSeriesBySlug(db: DB, slug: string): Promise<Series | null> {
  const [s] = await db.select().from(series).where(eq(series.slug, slug)).limit(1);
  return s ?? null;
}

export interface SeriesMember {
  slug: string;
  title: string;
  excerpt: string | null;
  publishedAt: Date | null;
}

/** Published parts of a series, in reading order (by `seriesOrder`). */
export async function getSeriesMembers(db: DB, seriesId: number): Promise<SeriesMember[]> {
  const members = await db
    .select({
      slug: posts.slug,
      title: posts.title,
      excerpt: posts.excerpt,
      publishedAt: posts.publishedAt,
    })
    .from(posts)
    .where(and(eq(posts.seriesId, seriesId), eq(posts.published, true)))
    .orderBy(asc(posts.seriesOrder));
  return members;
}

export interface SitemapEntry {
  slug: string;
  updatedAt: Date;
}

export interface SitemapEntries {
  posts: SitemapEntry[];
  series: SitemapEntry[];
}

/**
 * Everything `/sitemap.xml` lists besides the fixed pages: every published
 * post, newest first, and every series with at least one published part. A
 * series has no modification time of its own, so it takes the latest
 * `updatedAt` among its published parts; one with none is left out, since its
 * page would only say that nothing is published yet.
 */
export async function listSitemapEntries(db: DB): Promise<SitemapEntries> {
  const [postRows, seriesRows] = await Promise.all([
    db
      .select({ slug: posts.slug, updatedAt: posts.updatedAt, seriesId: posts.seriesId })
      .from(posts)
      .where(eq(posts.published, true))
      .orderBy(desc(posts.publishedAt), desc(posts.id)),
    db.select({ id: series.id, slug: series.slug }).from(series).orderBy(asc(series.id)),
  ]);

  const seriesUpdatedAt = new Map<number, Date>();
  for (const post of postRows) {
    if (post.seriesId === null) continue;
    const latest = seriesUpdatedAt.get(post.seriesId);
    if (!latest || post.updatedAt > latest) seriesUpdatedAt.set(post.seriesId, post.updatedAt);
  }

  return {
    posts: postRows.map(({ slug, updatedAt }) => ({ slug, updatedAt })),
    series: seriesRows.flatMap(({ id, slug }) => {
      const updatedAt = seriesUpdatedAt.get(id);
      return updatedAt ? [{ slug, updatedAt }] : [];
    }),
  };
}
