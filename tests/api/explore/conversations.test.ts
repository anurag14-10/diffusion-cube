import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSupabaseMock, type MockResponse, type SupabaseMock } from '../../helpers/supabase-mock';
import { jsonRequest } from '../../helpers/request';

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }));
vi.mock('@/lib/errors', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/errors')>()),
  logError: vi.fn(),
}));

import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { GENERIC_ERROR_MESSAGE } from '@/lib/errors';
import { visitorKeyForToken } from '@/lib/anonymous-conversations';
import { PATCH, POST } from '@/app/api/explore/conversations/route';

const URL = 'http://localhost/api/explore/conversations';
const TOKEN = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const CONV = '11111111-2222-4333-8444-555555555555';

let admin: SupabaseMock;

function useAdmin(opts: { allowed?: boolean; table?: MockResponse | ((op: { action: string }) => MockResponse) } = {}) {
  admin = createSupabaseMock({
    rpc: { check_rate_limit: { data: opts.allowed ?? true } },
    tables: {
      library_conversations:
        opts.table ?? ((op) => (op.action === 'insert' ? { data: { id: CONV } } : { data: [{ id: CONV }] })),
    },
  });
  vi.mocked(createAdminClient).mockReturnValue(admin.client);
}

function signIn(user: { id: string; email: string } | null) {
  vi.mocked(createClient).mockResolvedValue(createSupabaseMock({ user }).client);
}

const messages = [
  { role: 'user', content: 'What did it cost?', at: '2026-12-14T10:00:00.000Z' },
  { role: 'assistant', content: 'About ₹2 crore.', id: 'r1', at: '2026-12-14T10:00:05.000Z', pathwaySources: ['mahavistaar'] },
];

const post = (body: unknown, ip = '1.2.3.4') => POST(jsonRequest(URL, body, { ip }));
const patch = (body: unknown, ip = '1.2.3.4') => PATCH(jsonRequest(URL, body, { ip, method: 'PATCH' }));

beforeEach(() => {
  useAdmin();
  signIn(null);
});

describe('POST /api/explore/conversations — a signed-out visitor saving a new chat', () => {
  it('inserts the chat with no user_id and a hashed visitor key, and returns its id', async () => {
    const res = await post({ token: TOKEN, pathwaySlug: 'mahavistaar', pathwayTitle: 'MahaVISTAAR', messages });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: CONV });

    const [op] = admin.ops('library_conversations', 'insert');
    expect(op.payload).toEqual({
      user_id: null,
      visitor_key: visitorKeyForToken(TOKEN),
      pathway_slug: 'mahavistaar',
      pathway_title: 'MahaVISTAAR',
      messages,
    });
    // The raw token is never stored.
    expect(JSON.stringify(op.payload)).not.toContain(TOKEN);
    expect((op.payload as { visitor_key: string }).visitor_key).toMatch(/^anon:[0-9a-f]{64}$/);
  });

  it('stores a general question with null pathway fields', async () => {
    await post({ token: TOKEN, messages });
    const [op] = admin.ops('library_conversations', 'insert');
    expect(op.payload).toMatchObject({ pathway_slug: null, pathway_title: null });
  });

  it('keeps only the saved message fields and drops notice bubbles', async () => {
    await post({
      token: TOKEN,
      messages: [
        { role: 'user', content: 'q', extra: 'x', displayContent: 'not ours' },
        { role: 'assistant', content: 'Too many requests.', notice: true },
        { role: 'assistant', content: 'a', id: 'r2', feedback: 1, toolkitAssets: ['asset-1'] },
      ],
    });
    const [op] = admin.ops('library_conversations', 'insert');
    expect((op.payload as { messages: unknown }).messages).toEqual([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'a', id: 'r2', feedback: 1, toolkitAssets: ['asset-1'] },
    ]);
  });

  it('refuses a signed-in caller — their chats belong to their account — and writes nothing', async () => {
    signIn({ id: 'u1', email: 'me@example.com' });
    const res = await post({ token: TOKEN, messages });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Signed-in conversations are saved to your account.' });
    expect(admin.ops('library_conversations')).toHaveLength(0);
  });

  it('answers 429 when the per-IP save limit is spent, before reading the body', async () => {
    useAdmin({ allowed: false });
    const res = await post('not json');
    expect(res.status).toBe(429);
    expect(admin.ops('library_conversations')).toHaveLength(0);
  });

  it('answers 413 for a body over 4 MiB', async () => {
    const res = await post({ token: TOKEN, messages: [{ role: 'user', content: 'x'.repeat(4 * 1024 * 1024 + 1) }] });
    expect(res.status).toBe(413);
    expect(admin.ops('library_conversations')).toHaveLength(0);
  });

  it.each([
    ['malformed JSON', '{'],
    ['an array body', [1]],
    ['no token', { messages }],
    ['a token that is not a UUID', { token: 'abc', messages }],
    ['no messages', { token: TOKEN }],
    ['an empty conversation', { token: TOKEN, messages: [] }],
    ['only a notice bubble', { token: TOKEN, messages: [{ role: 'assistant', content: 'x', notice: true }] }],
    ['a message with a bad role', { token: TOKEN, messages: [{ role: 'system', content: 'x' }] }],
    ['a message with non-string content', { token: TOKEN, messages: [{ role: 'user', content: 1 }] }],
    ['a bad feedback value', { token: TOKEN, messages: [{ role: 'assistant', content: 'a', feedback: 'up' }] }],
    ['a non-string source slug', { token: TOKEN, messages: [{ role: 'assistant', content: 'a', pathwaySources: [3] }] }],
    ['too many messages', { token: TOKEN, messages: Array.from({ length: 501 }, () => ({ role: 'user', content: 'q' })) }],
    ['a message over 200,000 characters', { token: TOKEN, messages: [{ role: 'user', content: 'x'.repeat(200_001) }] }],
    ['a pathway slug over 500 characters', { token: TOKEN, messages, pathwaySlug: 's'.repeat(501) }],
    ['a pathway title over 1,000 characters', { token: TOKEN, messages, pathwayTitle: 't'.repeat(1_001) }],
    ['a non-string pathway title', { token: TOKEN, messages, pathwayTitle: 5 }],
  ])('answers 400 for %s and writes nothing', async (_label, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid conversation.' });
    expect(admin.ops('library_conversations')).toHaveLength(0);
  });

  it('hides a database error behind the generic message', async () => {
    useAdmin({ table: { error: { message: 'violates check constraint' } } });
    const res = await post({ token: TOKEN, messages });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: GENERIC_ERROR_MESSAGE });
  });
});

describe('PATCH /api/explore/conversations — the same visitor updating their chat', () => {
  it("updates only that visitor's own signed-out row, by id, visitor key and a null user_id", async () => {
    const res = await patch({ id: CONV, token: TOKEN, messages });
    expect(res.status).toBe(204);

    const [op] = admin.ops('library_conversations', 'update');
    expect(op.payload).toMatchObject({ messages, updated_at: expect.any(String) });
    expect(op.filters).toEqual(
      expect.arrayContaining([
        ['eq', 'id', CONV],
        ['eq', 'visitor_key', visitorKeyForToken(TOKEN)],
        ['is', 'user_id', null],
      ])
    );
    // PATCH never moves the chat to another pathway.
    expect(op.payload).not.toHaveProperty('pathway_slug');
  });

  it("answers 404 when no row matches — another visitor's chat, or an unknown id", async () => {
    useAdmin({ table: { data: [] } });
    const res = await patch({ id: CONV, token: 'ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee', messages });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Conversation not found.' });
  });

  it('answers 400 for a missing or malformed id', async () => {
    for (const id of [undefined, 'conv-1', 42]) {
      const res = await patch({ id, token: TOKEN, messages });
      expect(res.status).toBe(400);
    }
    expect(admin.ops('library_conversations')).toHaveLength(0);
  });

  it('refuses a signed-in caller', async () => {
    signIn({ id: 'u1', email: 'me@example.com' });
    const res = await patch({ id: CONV, token: TOKEN, messages });
    expect(res.status).toBe(400);
    expect(admin.ops('library_conversations')).toHaveLength(0);
  });

  it('answers 429 when the per-IP save limit is spent', async () => {
    useAdmin({ allowed: false });
    const res = await patch({ id: CONV, token: TOKEN, messages });
    expect(res.status).toBe(429);
  });
});

describe('visitorKeyForToken', () => {
  it('is stable for a token, case-insensitive, and differs between tokens', () => {
    expect(visitorKeyForToken(TOKEN)).toBe(visitorKeyForToken(TOKEN.toUpperCase()));
    expect(visitorKeyForToken(TOKEN)).not.toBe(visitorKeyForToken('ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee'));
  });
});

describe('POST /api/explore/conversations — the raised ceilings', () => {
  it('accepts a chat right at every ceiling: 500 messages, a 200,000-character message, a 500-character slug and a 1,000-character title', async () => {
    const long = Array.from({ length: 500 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'q' }));
    long[0] = { role: 'user', content: 'x'.repeat(200_000) };
    const res = await post({ token: TOKEN, messages: long, pathwaySlug: 's'.repeat(500), pathwayTitle: 't'.repeat(1_000) });
    expect(res.status).toBe(201);
    const [op] = admin.ops('library_conversations', 'insert');
    expect((op.payload as { messages: unknown[] }).messages).toHaveLength(500);
  });
});
