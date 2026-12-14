import { createHash } from 'node:crypto';
import type { FeedbackVote } from '@/lib/message-feedback';

// SERVER-ONLY. Helpers for saving a signed-out visitor's /explore chat
// (library_conversations rows with visitor_key instead of user_id, migration
// 0047), written by app/api/explore/conversations/route.ts.
//
// The visitor's browser keeps a random token (crypto.randomUUID(), in
// localStorage — see app/explore/ExploreLibrary.tsx) and sends it with every
// save. Only a salted hash of it is stored, so the database never holds a
// value that could be replayed to take over someone's conversation; the same
// browser keeps updating its own rows because it sends the same token.

export const VISITOR_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The visitor_key stored for a token: 'anon:' + 64 hex characters (0047's check). */
export function visitorKeyForToken(token: string): string {
  const salt = process.env.RATE_LIMIT_SALT ?? '';
  return `anon:${createHash('sha256').update(`${salt}:explore-conversation:${token.toLowerCase()}`).digest('hex')}`;
}

// Generous ceilings, far above what a real chat reaches today: /api/chat
// refuses a library conversation past its own limits (lib/explore-guard.ts,
// env-tunable, 50 messages / 60,000 characters by default), and the saved
// copy adds only Cube's last reply and a few short fields. Set high so that
// raising the chat's limits never silently stops long chats being saved;
// they exist only so the route can't be used to park arbitrary data. The
// request body cap in the route (4 MiB) is the tighter bound in practice.
export const MAX_SAVED_MESSAGES = 500;
export const MAX_SAVED_MESSAGE_CHARS = 200_000;
const MAX_ID_CHARS = 128;
const MAX_AT_CHARS = 64;
const MAX_SLUGS = 200;
const MAX_SLUG_CHARS = 500;

export type SavedMessage = {
  role: 'user' | 'assistant';
  content: string;
  toolkitAssets?: string[];
  pathwaySources?: string[];
  id?: string;
  feedback?: FeedbackVote;
  at?: string;
};

function slugs(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_SLUGS) return null;
  if (!value.every((s) => typeof s === 'string' && s.length > 0 && s.length <= MAX_SLUG_CHARS)) return null;
  return value as string[];
}

/**
 * The messages to store, keeping only the fields ExploreLibrary's ChatMessage
 * saves (role, content, toolkitAssets, pathwaySources, id, feedback, at) —
 * anything else is dropped, and a client-made `notice` bubble is never kept.
 * null when the array or any message is malformed or over a ceiling, so the
 * route refuses the save rather than storing part of it.
 */
export function savedMessages(value: unknown): SavedMessage[] | null {
  if (!Array.isArray(value) || value.length > MAX_SAVED_MESSAGES) return null;
  const out: SavedMessage[] = [];
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const m = raw as Record<string, unknown>;
    if (m.role !== 'user' && m.role !== 'assistant') return null;
    if (typeof m.content !== 'string' || m.content.length > MAX_SAVED_MESSAGE_CHARS) return null;
    if (m.notice === true) continue;

    const message: SavedMessage = { role: m.role, content: m.content };
    if (m.toolkitAssets !== undefined) {
      const list = slugs(m.toolkitAssets);
      if (!list) return null;
      message.toolkitAssets = list;
    }
    if (m.pathwaySources !== undefined) {
      const list = slugs(m.pathwaySources);
      if (!list) return null;
      message.pathwaySources = list;
    }
    if (m.id !== undefined) {
      if (typeof m.id !== 'string' || m.id.length === 0 || m.id.length > MAX_ID_CHARS) return null;
      message.id = m.id;
    }
    if (m.feedback !== undefined) {
      if (m.feedback !== 1 && m.feedback !== -1) return null;
      message.feedback = m.feedback;
    }
    if (m.at !== undefined) {
      if (typeof m.at !== 'string' || m.at.length > MAX_AT_CHARS) return null;
      message.at = m.at;
    }
    out.push(message);
  }
  return out;
}
