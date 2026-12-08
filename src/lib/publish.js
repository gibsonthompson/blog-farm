import supabase from './supabase.js';
import { commitMultipleFiles, fetchFileContent } from './github.js';
import { submitSitemap } from './google-search-console.js';
import { submitToIndexNow } from './indexnow.js';
import { checkPublishCadence } from './cadence.js';
import { buildBacklinkUpdates } from './reverse-links.js';
import { applyNextjsReverseLinks } from './reverse-links-nextjs.js';
import { generateRssFeed } from './rss.js';
import { addressConflict, loadRegistry } from './site-sync.js';

function buildBlogCard(post, domain, prefix) {
  const dateStr = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
  return `
        <!-- AUTO-GENERATED: ${post.slug} -->
        <a href="${prefix}${post.slug}.html" class="post-card">
            <div class="post-image">${post.emoji || '📝'}</div>
            <div class="post-content">
                <span class="post-category">${post.category || 'Guide'}</span>
                <h3 class="post-title">${post.title}</h3>
                <p class="post-excerpt">${post.excerpt || post.meta_description || ''}</p>
                <div class="post-meta">
                    <span>📅 ${dateStr}</span>
                    <span>•</span>
                    <span>${post.read_time || '10 min read'}</span>
                </div>
            </div>
        </a>`;
}

function insertCardIntoBlogHtml(blogHtml, cardHtml) {
  const markerPattern = '<!-- NEW_POSTS_INSERTION_POINT -->';
  if (blogHtml.includes(markerPattern)) return blogHtml.replace(markerPattern, markerPattern + '\n' + cardHtml);
  const gridPattern = /<div class="posts-grid">/i;
  if (gridPattern.test(blogHtml)) return blogHtml.replace(gridPattern, `<div class="posts-grid">\n${cardHtml}`);
  const sectionPattern = /<h2[^>]*class="section-title"[^>]*>.*?<\/h2>/i;
  const match = blogHtml.match(sectionPattern);
  if (match) { const p = blogHtml.indexOf(match[0]) + match[0].length; return blogHtml.slice(0, p) + '\n' + cardHtml + blogHtml.slice(p); }
  throw new Error('Could not find insertion point in blog.html.');
}

function insertUrlIntoSitemap(sitemapXml, url, date) {
  const entry = `\n  <url>\n    <loc>${url}</loc>\n    <lastmod>${date}</lastmod>\n    <changefreq>monthly</changefreq>\n    <priority>0.7</priority>\n  </url>`;
  const updated = sitemapXml.replace('</urlset>', `${entry}\n</urlset>`);
  const pat = /(<loc>https?:\/\/[^<]*\/blog(?:\.html)?<\/loc>\s*<lastmod>)[^<]*(<\/lastmod>)/;
  return updated.replace(pat, `$1${date}$2`);
}

/**
 * Full publish pipeline.
 * Branches on biz.publish_mode:
 *   'static'  → commit HTML to GitHub (CallBird)
 *   'nextjs'  → DB update + ISR revalidation (VoiceAI Connect)
 */
export async function publishPost(postId, opts = {}) {
  const startTime = Date.now();

  const { data: post, error: postError } = await supabase
    .from('blog_generated_posts').select('*, blog_businesses(*)').eq('id', postId).single();
  if (postError || !post) throw new Error(`Post not found: ${postError?.message}`);
  if (post.status === 'published') throw new Error('Post is already published');

  const biz = post.blog_businesses;
  const today = new Date().toISOString().split('T')[0];
  const publishMode = biz.publish_mode || 'static';
  const results = { steps: [], errors: [] };

  // Cadence check. Skipped when Gibson approves a post himself (his approval is
  // the gate); still applies to anything that publishes without him.
  if (!opts.skipCadence) {
    const cadence = await checkPublishCadence(biz.id, post.category);
    if (!cadence.allowed) return { steps: [], errors: [{ step: 'cadence_check', error: cadence.reason }], blocked: true, suggestedDate: cadence.suggestedDate };
    results.steps.push({ step: 'cadence_check', status: 'passed' });
  }

  // ─── STATIC MODE (CallBird) ───────────────────────────────────────────────
  if (publishMode === 'static') {
    const owner = biz.github_owner, repo = biz.github_repo, branch = biz.github_branch || 'main';
    const blogFilePath = `${biz.blog_file_prefix}${post.slug}.html`;
    const blogUrl = `https://${biz.domain}/${blogFilePath}`;
    const sitemapUrl = blogUrl.replace(/\.html$/, '');

    try {
      const [blogHtmlFile, sitemapFile] = await Promise.all([
        fetchFileContent(owner, repo, biz.blog_index_path, branch),
        fetchFileContent(owner, repo, biz.sitemap_path, branch),
      ]);
      if (!blogHtmlFile) throw new Error(`Could not fetch ${biz.blog_index_path}`);
      if (!sitemapFile) throw new Error(`Could not fetch ${biz.sitemap_path}`);

      const cardHtml = buildBlogCard(post, biz.domain, biz.blog_file_prefix);
      const updatedBlogHtml = insertCardIntoBlogHtml(blogHtmlFile.content, cardHtml);
      const updatedSitemap = insertUrlIntoSitemap(sitemapFile.content, sitemapUrl, today);

      let backlinkUpdates = [];
      try {
        backlinkUpdates = await buildBacklinkUpdates(owner, repo, branch, biz.id, post, biz.blog_file_prefix);
        if (backlinkUpdates.length > 0) results.steps.push({ step: 'reverse_links', status: 'success', count: backlinkUpdates.length });
      } catch (err) { results.errors.push({ step: 'reverse_links', error: err.message }); }

      const allFiles = [
        { path: blogFilePath, content: post.html_content },
        { path: biz.blog_index_path, content: updatedBlogHtml },
        { path: biz.sitemap_path, content: updatedSitemap },
        ...backlinkUpdates,
      ];
      const commitResult = await commitMultipleFiles(owner, repo, allFiles,
        `blog: add ${post.slug}${backlinkUpdates.length > 0 ? ` + ${backlinkUpdates.length} backlinks` : ''}`, branch);
      results.steps.push({ step: 'github_commit', status: 'success', sha: commitResult.sha, filesCommitted: allFiles.length });

      await supabase.from('blog_generated_posts').update({
        status: 'published', publish_date: today, github_commit_sha: commitResult.sha, updated_at: new Date().toISOString(),
      }).eq('id', postId);

      await supabase.from('blog_existing_posts').upsert({
        business_id: biz.id, url: blogUrl, title: post.title, slug: post.slug,
        primary_keyword: post.primary_keyword, secondary_keywords: post.secondary_keywords,
        meta_description: post.meta_description, category: post.category,
        publish_date: today, word_count: post.word_count,
      }, { onConflict: 'business_id,slug', ignoreDuplicates: false });
      results.steps.push({ step: 'database_update', status: 'success' });

    } catch (err) {
      results.errors.push({ step: 'static_publish', error: err.message });
      await logStep(postId, 'publish', 'error', { error: err.message }, Date.now() - startTime);
      throw err;
    }

    // RSS feed (static — commit file)
    try {
      const feedXml = await generateRssFeed(biz.id);
      if (feedXml) {
        await commitMultipleFiles(biz.github_owner, biz.github_repo,
          [{ path: 'feed.xml', content: feedXml }],
          `rss: update feed after ${post.slug}`, biz.github_branch || 'main');
        results.steps.push({ step: 'rss_feed', status: 'success' });
      }
    } catch (err) { results.errors.push({ step: 'rss_feed', error: err.message }); }

  // ─── REWRITE OF A LIVE POST (nextjs) ──────────────────────────────────────
  // The approved rewrite replaces the live post's content at the same address.
  // The address, publish date and links to it stay; the draft row is archived.
  } else if (publishMode === 'nextjs' && post.rewrite_of) {
    try {
      const { data: orig } = await supabase.from('blog_generated_posts').select('*').eq('id', post.rewrite_of).single();
      if (!orig) throw new Error('The live post this rewrite replaces no longer exists');
      const now = new Date().toISOString();
      const { error: upErr } = await supabase.from('blog_generated_posts').update({
        title: post.title,
        meta_description: post.meta_description,
        excerpt: post.excerpt,
        html_content: post.html_content,
        source_content: post.source_content,
        word_count: post.word_count,
        secondary_keywords: post.secondary_keywords,
        read_time: post.read_time,
        emoji: post.emoji,
        qc_score: post.qc_score,
        qc_notes: post.qc_notes,
        qc_passed: post.qc_passed,
        validation: post.validation,
        review_notes: [orig.review_notes, `[${today}] Rewritten and re-approved.`].filter(Boolean).join('\n'),
        status: 'published',
        updated_at: now,
      }).eq('id', orig.id);
      if (upErr) throw new Error(upErr.message);
      await supabase.from('blog_generated_posts').update({
        status: 'archived', reviewed_at: now, updated_at: now,
        review_notes: [post.review_notes, `[${today}] Approved and published as the new version of /blog/${orig.slug}.`].filter(Boolean).join('\n'),
      }).eq('id', postId);
      await supabase.from('blog_existing_posts').update({
        title: post.title, meta_description: post.meta_description, secondary_keywords: post.secondary_keywords,
        word_count: post.word_count, last_refreshed: now,
      }).eq('business_id', biz.id).eq('slug', orig.slug);
      results.steps.push({ step: 'rewrite_replaced', status: 'success', slug: orig.slug });
      post.slug = orig.slug; // search engine pings below use the live address

      if (biz.revalidate_url) {
        try {
          const res = await fetch(biz.revalidate_url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ secret: process.env.REVALIDATION_SECRET, slug: orig.slug }),
          });
          results.steps.push({ step: 'isr_revalidation', status: res.ok ? 'success' : `http_${res.status}` });
        } catch (err) { results.errors.push({ step: 'isr_revalidation', error: err.message }); }
      }
    } catch (err) {
      results.errors.push({ step: 'rewrite_publish', error: err.message });
      await logStep(postId, 'publish', 'error', { error: err.message }, Date.now() - startTime);
      throw err;
    }

  // ─── NEXTJS MODE (VoiceAI Connect) ────────────────────────────────────────
  } else if (publishMode === 'nextjs') {
    const blogUrl = `https://${biz.domain}/blog/${post.slug}`;

    // Last check before going live: the address must not already show another
    // page (a hand-built post wins the route, so this one would never be seen)
    // or redirect away.
    const conflict = await addressConflict(biz, post.slug, { registry: await loadRegistry(biz), ownSlugPublished: !!post.publish_date });
    if (conflict) {
      await logStep(postId, 'publish', 'error', { error: conflict }, Date.now() - startTime);
      throw new Error(`${conflict} Change the address (slug) before publishing.`);
    }

    try {
      // DB updates only — no GitHub commits
      await supabase.from('blog_generated_posts').update({
        status: 'published', publish_date: today, updated_at: new Date().toISOString(),
      }).eq('id', postId);

      await supabase.from('blog_existing_posts').upsert({
        business_id: biz.id, url: blogUrl, title: post.title, slug: post.slug,
        primary_keyword: post.primary_keyword, secondary_keywords: post.secondary_keywords,
        meta_description: post.meta_description, category: post.category,
        cluster: post.cluster || null, status: 'published',
        publish_date: today, word_count: post.word_count,
      }, { onConflict: 'business_id,slug', ignoreDuplicates: false });
      results.steps.push({ step: 'database_update', status: 'success' });

      // Cluster-aware reverse-linking: update 2-3 related published posts to
      // link to this new one. nextjs equivalent of the static backlink commit.
      let revalidateExtra = [];
      try {
        const rl = await applyNextjsReverseLinks(biz.id, post, 3);
        revalidateExtra = rl.updatedSlugs;
        if (rl.count > 0) results.steps.push({ step: 'reverse_links', status: 'success', count: rl.count, slugs: rl.updatedSlugs });
      } catch (err) { results.errors.push({ step: 'reverse_links', error: err.message }); }

      // Trigger ISR revalidation
      if (biz.revalidate_url) {
        try {
          const res = await fetch(biz.revalidate_url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ secret: process.env.REVALIDATION_SECRET, slug: post.slug }),
          });
          const data = await res.json().catch(() => ({ raw: 'non-json response' }));
          results.steps.push({ step: 'isr_revalidation', status: 'success', ...data });

          // Also revalidate any existing posts we injected backlinks into,
          // so the new internal links appear without waiting for ISR expiry.
          for (const slug of revalidateExtra) {
            try {
              await fetch(biz.revalidate_url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ secret: process.env.REVALIDATION_SECRET, slug }),
              });
            } catch { /* best-effort */ }
          }
        } catch (err) {
          results.errors.push({ step: 'isr_revalidation', error: err.message });
        }
      }
    } catch (err) {
      results.errors.push({ step: 'nextjs_publish', error: err.message });
      await logStep(postId, 'publish', 'error', { error: err.message }, Date.now() - startTime);
      throw err;
    }
    // RSS/sitemap are dynamic routes in nextjs mode — no file commits needed
  }

  // ─── SHARED: Search engine notifications ──────────────────────────────────
  try {
    if (biz.gsc_property_url) {
      const sitemapUrl = publishMode === 'nextjs' ? `https://${biz.domain}/sitemap.xml` : `https://${biz.domain}/${biz.sitemap_path}`;
      await submitSitemap(biz.gsc_property_url, sitemapUrl);
      await supabase.from('blog_generated_posts').update({ gsc_submitted: true }).eq('id', postId);
      results.steps.push({ step: 'gsc_sitemap', status: 'success' });
    }
  } catch (err) { results.errors.push({ step: 'gsc_sitemap', error: err.message }); }

  try {
    if (biz.indexnow_key) {
      const postUrl = publishMode === 'nextjs' ? `https://${biz.domain}/blog/${post.slug}` : `https://${biz.domain}/${biz.blog_file_prefix}${post.slug}`;
      await submitToIndexNow(biz.domain, biz.indexnow_key, [postUrl, `https://${biz.domain}/blog`]);
      await supabase.from('blog_generated_posts').update({ indexnow_submitted: true }).eq('id', postId);
      results.steps.push({ step: 'indexnow', status: 'success' });
    }
  } catch (err) { results.errors.push({ step: 'indexnow', error: err.message }); }

  await logStep(postId, 'publish', 'success', results, Date.now() - startTime);
  return results;
}

async function logStep(postId, step, status, details, durationMs) {
  await supabase.from('blog_generation_logs').insert({ post_id: postId, step, status, details, duration_ms: durationMs });
}