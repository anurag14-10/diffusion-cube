import { NotFoundError, ValidationError, withErrorHandling } from '@/lib/errors';
import { checkRateLimit } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { VISITOR_TOKEN, savedMessages, visitorKeyForToken, type SavedMessage } from '@/lib/anonymous-conversations';

// Saves a signed-out visitor's /explore chat (library_conversations with
// visitor_key instead of user_id, migration 0047). A signed-in visitor's chat
// is saved by the browser itself under RLS (app/explore/ExploreLibrary.tsx),
// so a caller with a session is refused here — its rows belong to its account.
//
// POST creates the row and returns its id; PATCH replaces its messages. Both
// carry the browser's visitor token, and PATCH only touches a row whose
// visitor_key matches it, so one visitor can never overwrite another's chat.
// Written with the service role: no client policy can match a row without a
// user_id. Rate-limited per IP first, then size-capped and shape-checked.

// Counted in UTF-8 bytes. A long chat with sources is well under this. Kept
// under Vercel's 4.5 MB request-body limit, which refuses a larger body
// before this route runs — raising this past it would change nothing there.
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SLUG_CHARS = 500;
const MAX_TITLE_CHARS = 1_000;

type Checked =
  | { error: Response }
  | { body: Record<string, unknown>; visitorKey: string; messages: SavedMessage[] };

// Everything both methods check, cheapest first, before any database write.
async function check(req: Request): Promise<Checked> {
  if (!(await checkRateLimit(req, 'explore-save'))) {
    return { error: Response.json({ error: 'Too many requests. Please try again later.' }, { status: 429 }) };
  }

  const raw = await req.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
    return { error: Response.json({ error: 'Request too large.' }, { status: 413 }) };
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new ValidationError('Invalid conversation.');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new ValidationError('Invalid conversation.');
  const fields = body as Record<string, unknown>;

  if (typeof fields.token !== 'string' || !VISITOR_TOKEN.test(fields.token)) throw new ValidationError('Invalid conversation.');
  const messages = savedMessages(fields.messages);
  if (!messages || messages.length === 0) throw new ValidationError('Invalid conversation.');

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (user) throw new ValidationError('Signed-in conversations are saved to your account.');

  return { body: fields, visitorKey: visitorKeyForToken(fields.token), messages };
}

async function handlePOST(req: Request) {
  const checked = await check(req);
  if ('error' in checked) return checked.error;
  const { body, visitorKey, messages } = checked;

  const { pathwaySlug, pathwayTitle } = body;
  if (pathwaySlug != null && (typeof pathwaySlug !== 'string' || pathwaySlug.length > MAX_SLUG_CHARS)) {
    throw new ValidationError('Invalid conversation.');
  }
  if (pathwayTitle != null && (typeof pathwayTitle !== 'string' || pathwayTitle.length > MAX_TITLE_CHARS)) {
    throw new ValidationError('Invalid conversation.');
  }

  const { data, error } = await createAdminClient()
    .from('library_conversations')
    .insert({
      user_id: null,
      visitor_key: visitorKey,
      pathway_slug: (pathwaySlug as string | null | undefined) || null,
      pathway_title: (pathwayTitle as string | null | undefined) || null,
      messages,
    })
    .select('id')
    .single();
  if (error) throw error;
  return Response.json({ id: (data as { id: string }).id }, { status: 201 });
}

async function handlePATCH(req: Request) {
  const checked = await check(req);
  if ('error' in checked) return checked.error;
  const { body, visitorKey, messages } = checked;

  if (typeof body.id !== 'string' || !UUID.test(body.id)) throw new ValidationError('Invalid conversation.');

  const { data, error } = await createAdminClient()
    .from('library_conversations')
    .update({ messages, updated_at: new Date().toISOString() })
    .eq('id', body.id)
    .eq('visitor_key', visitorKey)
    .is('user_id', null)
    .select('id');
  if (error) throw error;
  // No row: unknown id, or another visitor's — the same answer for both.
  if (!Array.isArray(data) || data.length === 0) throw new NotFoundError('Conversation not found.');
  return new Response(null, { status: 204 });
}

export const POST = withErrorHandling('api/explore/conversations', handlePOST);
export const PATCH = withErrorHandling('api/explore/conversations', handlePATCH);
