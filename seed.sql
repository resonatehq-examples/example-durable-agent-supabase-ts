-- Demo data for the durable analyst agent, plus two conveniences for the
-- human-in-the-loop flow. Apply after resonate.sql:
--   supabase db query --linked -f seed.sql

-- ── demo data ────────────────────────────────────────────────────────────────
create table if not exists public.orders (
  id        serial primary key,
  customer  text        not null,
  amount    numeric(10,2) not null,
  status    text        not null default 'paid',   -- paid | refunded | pending
  placed_at timestamptz not null
);

truncate public.orders;   -- idempotent: re-running this file resets the demo data
insert into public.orders (customer, amount, status, placed_at) values
  ('Northwind Traders',  1250.00, 'paid',     '2026-06-02T14:10:00Z'),
  ('Acme Corp',           480.50, 'paid',     '2026-06-03T09:21:00Z'),
  ('Initech',             920.00, 'refunded', '2026-06-05T16:45:00Z'),
  ('Acme Corp',          1310.25, 'paid',     '2026-06-09T11:02:00Z'),
  ('Globex',              210.00, 'paid',     '2026-06-11T19:30:00Z'),
  ('Northwind Traders',   670.75, 'paid',     '2026-06-14T08:12:00Z'),
  ('Initech',            1500.00, 'paid',     '2026-06-17T13:55:00Z'),
  ('Globex',             3200.00, 'pending',  '2026-06-20T10:05:00Z'),
  ('Acme Corp',           150.00, 'refunded', '2026-06-22T15:40:00Z'),
  ('Umbrella LLC',        980.10, 'paid',     '2026-06-25T12:18:00Z'),
  ('Northwind Traders',  2100.00, 'paid',     '2026-06-27T17:26:00Z'),
  ('Umbrella LLC',        455.00, 'paid',     '2026-06-30T09:58:00Z')
on conflict do nothing;

-- ── human-in-the-loop conveniences ───────────────────────────────────────────

-- Pending questions the agent is durably waiting on (newest first).
create or replace view public.agent_questions as
select
  id,
  convert_from(decode(param_data, 'base64'), 'utf8')::jsonb ->> 'question'
    as question,
  to_timestamp(created_at / 1000.0) as asked_at
from resonate.promises
where state = 'pending'
  and tags ->> 'agent:ask' = 'true'  -- tag set by the agent's ctx.promise call
order by created_at desc;

-- Answer one: select public.answer_agent('<id from agent_questions>', 'yes');
create or replace function public.answer_agent(p_id text, p_answer text)
returns jsonb language sql as $$
  select resonate.resonate_rpc(jsonb_build_object(
    'kind', 'promise.settle', 'head', '{}'::jsonb,
    'data', jsonb_build_object(
      'id', p_id, 'state', 'resolved',
      'value', jsonb_build_object(
        'headers', '{}'::jsonb,
        'data', replace(encode(convert_to(to_jsonb(p_answer)::text, 'utf8'),
                               'base64'), e'\n', '')))));
$$;
