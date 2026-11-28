-- Nightshift Phase 0 schema.
-- Run by the admin role. The server connects as nightshift_app (see grants at the bottom).
-- Every table carries company_id. event is append-only.

create table company (
  id          uuid primary key default gen_random_uuid(),
  -- company_id on the company row is the row itself, kept so every table has the column.
  company_id  uuid generated always as (id) stored,
  name        text not null,
  slug        text not null unique,
  framework   text not null default 'founder',
  red_lines   jsonb not null default '[]'::jsonb,
  spend_caps  jsonb not null default '{}'::jsonb,
  timezone    text not null default 'America/Toronto',
  created_at  timestamptz not null default now()
);

create table member (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references company(id),
  name          text not null,
  role          text not null check (role in ('owner', 'coach')),
  pods          jsonb not null default '[]'::jsonb,
  password_hash text,
  created_at    timestamptz not null default now()
);
-- Phase 0: exactly one owner per company.
create unique index member_one_owner on member (company_id) where role = 'owner';

create table session (
  id          text primary key,            -- sha256 of the cookie token, never the token itself
  company_id  uuid not null references company(id),
  member_id   uuid not null references member(id),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null
);

create table agent (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references company(id),
  kind            text not null check (kind in ('chief', 'worker')),
  name            text,                    -- null until the owner names it
  playbook        text not null,           -- key of a playbook, e.g. 'chief' or 'applicant-review'
  model           text not null,
  coach_member_id uuid references member(id),
  status          text not null default 'idle' check (status in ('idle', 'running', 'paused')),
  daily_cap_usd   numeric(10,2),
  created_at      timestamptz not null default now()
);
create unique index agent_one_chief on agent (company_id) where kind = 'chief';

create table task_type (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references company(id),
  key         text not null,
  label       text not null,
  unique (company_id, key)
);

create table brief (
  id                    uuid primary key default gen_random_uuid(),
  company_id            uuid not null references company(id),
  task_type_id          uuid references task_type(id),
  created_by_member_id  uuid references member(id),
  drafted_by_agent_id   uuid references agent(id),
  source_answer         text,              -- what the owner said that led to this brief
  goal                  text not null default '',
  done_looks_like       text not null default '',
  limits                text not null default '',
  check_in              text not null default '',
  access_needed         text not null default '',
  chief_note            text,              -- Chief's one line shown with the card
  state                 text not null default 'draft'
                          check (state in ('drafting', 'draft', 'confirmed', 'completed', 'discarded', 'failed')),
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  confirmed_at          timestamptz,
  completed_at          timestamptz
);

create table task (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references company(id),
  brief_id        uuid not null references brief(id),
  task_type_id    uuid not null references task_type(id),
  owner_agent_id  uuid not null references agent(id),
  subject_ref     text,                    -- e.g. the applicant id in the source system
  subject_label   text,                    -- e.g. the applicant's name
  state           text not null default 'queued'
                    check (state in ('queued', 'running', 'needs_you', 'done', 'failed', 'blocked')),
  result          jsonb,                   -- the draft the agent produced
  result_state    text check (result_state in ('draft', 'approved_untouched', 'approved_edited', 'sent_back')),
  review_note     text,
  error           text,
  simulated       boolean not null default false,
  created_at      timestamptz not null default now(),
  started_at      timestamptz,
  finished_at     timestamptz,
  reviewed_at     timestamptz
);
create index task_brief on task (brief_id);

create table trust (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references company(id),
  agent_id      uuid not null references agent(id),
  task_type_id  uuid not null references task_type(id),
  rung          text not null default 'shadow' check (rung in ('shadow', 'copilot', 'solo', 'silent')),
  streak        integer not null default 0,
  updated_at    timestamptz not null default now(),
  unique (agent_id, task_type_id)
);

create table access_grant (
  id                  uuid primary key default gen_random_uuid(),
  company_id          uuid not null references company(id),
  agent_id            uuid not null references agent(id),
  credential          text not null,
  scope               text not null,
  expires_at          timestamptz not null,
  approver_member_id  uuid references member(id),
  created_at          timestamptz not null default now(),
  revoked_at          timestamptz
);

-- The one log. Append-only: see triggers below.
create table event (
  id                  bigint generated always as identity primary key,
  company_id          uuid not null references company(id),
  ts                  timestamptz not null default now(),
  actor_type          text not null check (actor_type in ('member', 'agent', 'system')),
  actor_id            uuid,
  kind                text not null,
  subject_type        text,
  subject_id          uuid,
  details             jsonb not null default '{}'::jsonb,
  model               text,
  tokens_in           integer,
  tokens_out          integer,
  tokens_cache_read   integer,
  tokens_cache_write  integer,
  cost_usd            numeric(12,6)
);
create index event_company_ts on event (company_id, ts);
create index event_company_kind on event (company_id, kind);

create function event_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'event is append-only (% blocked)', tg_op using errcode = '42501';
end $$;

create trigger event_no_update_delete before update or delete on event
  for each row execute function event_append_only();
create trigger event_no_truncate before truncate on event
  for each statement execute function event_append_only();

create table module_state (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references company(id),
  module      text not null,
  status      text not null default 'locked' check (status in ('locked', 'offered', 'unlocked', 'snoozed')),
  updated_at  timestamptz not null default now(),
  unique (company_id, module)
);

create table offer (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references company(id),
  module       text not null,
  trigger      jsonb not null default '{}'::jsonb,
  say          text not null,
  answer       text check (answer in ('accepted', 'tweaked', 'snoozed')),
  created_at   timestamptz not null default now(),
  answered_at  timestamptz
);

create table thread (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references company(id),
  title       text not null default '',
  created_at  timestamptz not null default now()
);

create table thread_participant (
  thread_id         uuid not null references thread(id),
  company_id        uuid not null references company(id),
  participant_type  text not null check (participant_type in ('member', 'agent')),
  participant_id    uuid not null,
  primary key (thread_id, participant_type, participant_id)
);

create table message (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references company(id),
  thread_id    uuid not null references thread(id),
  author_type  text not null check (author_type in ('member', 'agent', 'system')),
  author_id    uuid,
  kind         text not null default 'text' check (kind in ('text', 'brief_card', 'notice')),
  body         text not null default '',
  meta         jsonb not null default '{}'::jsonb,
  created_at   timestamptz not null default now()
);
create index message_thread on message (thread_id, created_at);

-- The Needs You inbox. Anything waiting on a person lands here.
create table needs_you (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references company(id),
  kind         text not null check (kind in ('draft_review', 'spend_cap', 'agent_error', 'approval')),
  task_id      uuid references task(id),
  agent_id     uuid references agent(id),
  title        text not null,
  body         jsonb not null default '{}'::jsonb,
  state        text not null default 'open' check (state in ('open', 'resolved')),
  resolution   text,
  created_at   timestamptz not null default now(),
  resolved_at  timestamptz,
  resolved_by  uuid references member(id)
);
create index needs_you_open on needs_you (company_id, state, created_at);

-- Grants for the server's runtime role.
grant usage on schema public to nightshift_app;
grant select, insert, update on all tables in schema public to nightshift_app;
grant delete on session to nightshift_app;
-- The log: insert and read only. No update, delete or truncate, on top of the triggers.
revoke update, delete, truncate on event from nightshift_app;
grant usage, select on all sequences in schema public to nightshift_app;
