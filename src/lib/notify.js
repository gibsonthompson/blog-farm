import supabase from './supabase.js';
import { sendSms } from './sms.js';

// Where the texted review links point. Set APP_URL in Vercel if the farm ever
// moves to its own domain.
export function appUrl() {
  return (process.env.APP_URL || 'https://blog-farm.vercel.app').replace(/\/$/, '');
}

export function reviewUrl(postId) {
  return `${appUrl()}/review/${postId}`;
}

/**
 * Text Gibson that a post is waiting for him. Sent once per post per draft
 * (notified_at guards against repeats). A post with open problems still goes to
 * review, the text just says so.
 */
export async function notifyReviewReady(post, biz) {
  if (!post?.id) return { sent: false };
  if (post.notified_at) return { sent: false, reason: 'already_notified' };

  const problems = post.status === 'revision_needed';
  const title = String(post.title || post.primary_keyword || 'New post').slice(0, 90);
  const msg = problems
    ? `Blog Farm: a ${biz?.name || 'blog'} post needs a look before it can go live.\n"${title}"\n${reviewUrl(post.id)}`
    : `Blog Farm: a new ${biz?.name || 'blog'} post is ready for your review.\n"${title}"\n${reviewUrl(post.id)}`;

  const result = await sendSms(msg);
  if (result.sent) {
    await supabase.from('blog_generated_posts')
      .update({ notified_at: new Date().toISOString() })
      .eq('id', post.id);
  }
  return result;
}
