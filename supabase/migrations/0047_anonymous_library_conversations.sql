-- Saves signed-out visitors' /explore chats too — until now only a signed-in
-- visitor's were kept (0029). A signed-out row has no user_id; it carries
-- visitor_key instead: 'anon:' + a hash of a random token the visitor's
-- browser keeps (lib/anonymous-conversations.ts), so the same browser can go
-- on updating its own row through /api/explore/conversations. Exactly one of
-- the two is set on every row.
--
-- RLS is unchanged on purpose: every client policy is auth.uid() = user_id,
-- which a null user_id never satisfies, so signed-out rows can't be read or
-- written by any browser, signed in or not. Only the service role touches
-- them (the route above, and the admin pages that already read this table).
--
-- The Feedback Digest's admin_digest_stats() and admin_digest_input() (0045)
-- are REPLACED so a signed-out conversation counts as a person: its person is
-- now coalesce(user_id::text, visitor_key) instead of user_id, which is null
-- for these rows (count(distinct) skipped them and the input's join to
-- `voters` dropped their messages). Same signatures, same keys, otherwise
-- unchanged. A signed-out visitor's 👎 votes stay keyed by IP hash
-- (message_feedback.voter_key, 0044), so their votes and their conversations
-- count as two people — accepted; the two keys can't be linked.
--
-- admin_usage_stats() (0046) needs no change: its Explore conversation count
-- already counts every row, and its active-user figures count accounts only.
--
-- Otherwise additive: user_id loses NOT NULL, one column and one check.

alter table public.library_conversations alter column user_id drop not null;

alter table public.library_conversations add column if not exists visitor_key text;

alter table public.library_conversations drop constraint if exists library_conversations_owner_check;
alter table public.library_conversations
  add constraint library_conversations_owner_check check (
    (user_id is not null and visitor_key is null)
    or (user_id is null and visitor_key ~ '^anon:[0-9a-f]{64}$')
  );

create or replace function public.admin_digest_stats(p_days int, p_since timestamptz default null)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with
  conv as (
    select 'd:' || d.id as key, d.user_id::text as person, d.created_at, d.messages, null::text as pathway_slug
    from public.designs d
    union all
    select 'l:' || l.id, coalesce(l.user_id::text, l.visitor_key), l.created_at, l.messages, l.pathway_slug
    from public.library_conversations l
  ),
  msgs as (
    select c.key, m.value as msg
    from conv c
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(c.messages) = 'array' then c.messages else '[]'::jsonb end
    ) as m(value)
  ),
  in_period as (
    select key, person from conv
    where created_at >= now() - make_interval(days => p_days)
  ),
  mentions as (
    select msgs.key, r.slug
    from msgs
    cross join lateral jsonb_array_elements_text(
      case when jsonb_typeof(msgs.msg->'pathwaysReferenced') = 'array'
           then msgs.msg->'pathwaysReferenced' else '[]'::jsonb end
    ) as r(slug)
    where msgs.msg->>'role' = 'assistant'
    union
    select key, pathway_slug from conv where pathway_slug is not null
  ),
  pathway_counts as (
    select p.slug, p.title, count(distinct mn.key) as conversations
    from mentions mn
    join public.pathways p on p.slug = mn.slug and p.status = 'published'
    group by p.slug, p.title
  ),
  live_feedback as (
    select 'f:' || f.id as key
    from public.message_feedback f
    where f.conversation_id is null
       or exists (select 1 from public.designs d where d.id = f.conversation_id)
       or exists (select 1 from public.library_conversations l where l.id = f.conversation_id)
  )
  select case
    when p_days not in (7, 30) then null
    else jsonb_build_object(
      'users_period', (select count(distinct person) from in_period),
      'conversations_period', (select count(*) from in_period),
      'pathways', coalesce((
        select jsonb_agg(jsonb_build_object('slug', slug, 'title', title, 'conversations', conversations)
                         order by conversations desc, title)
        from (select * from pathway_counts order by conversations desc, title limit 10) top
      ), '[]'::jsonb),
      'live_keys', coalesce((
        select jsonb_agg(key) from (select key from conv union all select key from live_feedback) k
      ), '[]'::jsonb),
      'new_since', case
        when p_since is null then 0
        else (select count(*) from conv where created_at > p_since)
      end
    )
  end;
$$;

create or replace function public.admin_digest_input(p_days int)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with
  conv as (
    select 'd:' || d.id as key, d.user_id::text as person,
           case when d.meta->>'flow' = 'contributor' then 'contribute' else 'analyse' end as area,
           d.updated_at, d.messages, null::text as pathway_slug
    from public.designs d
    where d.created_at >= now() - make_interval(days => p_days)
    union all
    select 'l:' || l.id, coalesce(l.user_id::text, l.visitor_key), 'explore', l.updated_at, l.messages, l.pathway_slug
    from public.library_conversations l
    where l.created_at >= now() - make_interval(days => p_days)
  ),
  msgs as (
    select c.key, c.person, c.area, c.updated_at, c.pathway_slug, m.value as msg, m.pos
    from conv c
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(c.messages) = 'array' then c.messages else '[]'::jsonb end
    ) with ordinality as m(value, pos)
  ),
  user_msgs as (
    select u.key, u.person, u.area,
           public.digest_message_time(u.msg->>'at', u.updated_at) as at,
           left(coalesce(nullif(u.msg->>'displayContent', ''), u.msg->>'content', ''), 400) as question,
           left(r.msg->>'content', 400) as reply,
           case
             when jsonb_typeof(r.msg->'pathwaysReferenced') = 'array' then r.msg->'pathwaysReferenced'
             when u.pathway_slug is not null then jsonb_build_array(u.pathway_slug)
             else '[]'::jsonb
           end as pathways
    from msgs u
    left join msgs r on r.key = u.key and r.pos = u.pos + 1 and r.msg->>'role' = 'assistant'
    where u.msg->>'role' = 'user' and coalesce(u.msg->>'hidden', '') <> 'true'
  ),
  period_msgs as (
    select * from user_msgs
    where question <> ''
  ),
  ranked as (
    select p.*, row_number() over (partition by p.person order by p.at desc) as rn
    from period_msgs p
  ),
  newest as (
    select * from ranked where rn <= 80 order by at desc limit 400
  ),
  down_votes as (
    select 'f:' || f.id as key,
           coalesce(f.user_id::text, f.voter_key) as voter,
           f.surface as area, f.pathway_slug, f.updated_at as at,
           left(f.message_excerpt, 300) as excerpt
    from public.message_feedback f
    where f.vote = -1 and f.updated_at >= now() - make_interval(days => p_days)
      and (f.conversation_id is null
           or exists (select 1 from public.designs d where d.id = f.conversation_id)
           or exists (select 1 from public.library_conversations l where l.id = f.conversation_id))
  ),
  voters as (
    select voter, row_number() over (order by random()) as person
    from (
      select distinct person as voter from newest
      union
      select distinct voter from down_votes
    ) v
  )
  select case
    when p_days not in (7, 30) then null
    else jsonb_build_object(
      'messages_total', (select count(*) from period_msgs),
      'messages', coalesce((
        select jsonb_agg(jsonb_build_object(
          'key', n.key, 'area', n.area, 'person', vo.person, 'at', n.at,
          'question', n.question, 'reply', n.reply, 'pathways', n.pathways
        ) order by n.at)
        from newest n join voters vo on vo.voter = n.person
      ), '[]'::jsonb),
      'feedback', coalesce((
        select jsonb_agg(jsonb_build_object(
          'key', dv.key, 'area', dv.area, 'person', vo.person, 'at', dv.at,
          'pathway_slug', dv.pathway_slug, 'excerpt', dv.excerpt
        ) order by dv.at)
        from down_votes dv join voters vo on vo.voter = dv.voter
      ), '[]'::jsonb)
    )
  end;
$$;

-- create or replace keeps existing grants; restated so this file alone shows
-- that only the server may call them.
revoke all on function public.admin_digest_stats(int, timestamptz) from public, anon, authenticated;
grant execute on function public.admin_digest_stats(int, timestamptz) to service_role;
revoke all on function public.admin_digest_input(int) from public, anon, authenticated;
grant execute on function public.admin_digest_input(int) to service_role;
