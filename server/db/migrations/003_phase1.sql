-- Phase 1: guide engine and offers, Load Map, Roster, Trust Ladder, Keyring, Scoreboard, first boss.
-- Additive only: existing Phase 0 rows keep working. Every new table carries company_id.

-- Task types grow beyond applicant review. Each names the playbook its tasks run with.
alter table task_type add column playbook text not null default 'general-draft';
alter table task_type add column specialist_agent_id uuid references agent(id);
alter table task_type add column created_at timestamptz not null default now();
update task_type set playbook = 'applicant-review' where key = 'applicant_review';

-- Agents: specialists are bound to one task type and carry what the owner corrected.
alter table agent add column specialist boolean not null default false;
alter table agent add column task_type_id uuid references task_type(id);
alter table agent add column lessons jsonb not null default '[]'::jsonb;

-- The Load Map: everything still on the owner, sorted into keep or hand off.
create table load_item (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references company(id),
  title        text not null,
  detail       text not null default '',
  bucket       text not null default 'undecided' check (bucket in ('keep', 'hand_off', 'undecided')),
  reason       text not null default '',
  type_key     text,
  type_label   text,
  source       text not null check (source in ('answer', 'owner', 'chief')),
  source_event_id bigint,
  state        text not null default 'open' check (state in ('open', 'handed_off', 'done', 'dropped')),
  brief_id     uuid,
  created_at   timestamptz not null,
  updated_at   timestamptz not null
);
create index load_item_company on load_item (company_id, state);

-- Briefs: a standing brief keeps picking up new work (new applicants); a brief can come from a Load Map item.
alter table brief add column standing boolean not null default false;
alter table brief add column load_item_id uuid references load_item(id);
alter table brief add column worker_agent_id uuid references agent(id);
alter table load_item add constraint load_item_brief_fk foreign key (brief_id) references brief(id);

-- Tasks remember the rung they ran at, why they are blocked, and whether Solo sampled them.
alter table task add column rung text;
alter table task add column block_reason text check (block_reason in ('spend_cap', 'access'));
alter table task add column sampled boolean;
alter table task drop constraint task_result_state_check;
alter table task add constraint task_result_state_check
  check (result_state in ('draft', 'approved_untouched', 'approved_edited', 'sent_back', 'shipped'));

-- Trust: Solo samples 1 in N for review.
alter table trust add column since_sample integer not null default 0;
alter table trust add column promoted_at timestamptz;

-- Needs You gains approvals for outward actions.
alter table needs_you drop constraint needs_you_kind_check;
alter table needs_you add constraint needs_you_kind_check
  check (kind in ('draft_review', 'spend_cap', 'agent_error', 'approval', 'action_approval'));

-- Modules and offers: what Chief offered, when, and what the owner said.
alter table module_state add column snoozed_until timestamptz;
alter table module_state add column unlocked_at timestamptz;
alter table offer add column kind text not null default 'unlock'
  check (kind in ('unlock', 'promote', 'access', 'specialist', 'boss'));
alter table offer add column subject jsonb not null default '{}'::jsonb;
alter table offer add column subject_key text not null default '';
alter table offer add column day text;
alter table offer add column status text not null default 'open' check (status in ('open', 'answered', 'withdrawn'));
alter table offer add column tweak jsonb;
alter table offer add column snoozed_until timestamptz;
alter table offer add column answered_by uuid references member(id);
create index offer_company on offer (company_id, status, created_at);

-- Keyring: grants are encrypted at rest (credential holds ciphertext, never plain text).
alter table access_grant add column task_type_id uuid references task_type(id);
alter table access_grant add column action text;
alter table access_grant add column offer_id uuid references offer(id);

-- Outward actions an agent asked for. The server performs them, never the agent.
create table pending_action (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references company(id),
  task_id       uuid references task(id),
  agent_id      uuid not null references agent(id),
  action        text not null,
  params        jsonb not null default '{}'::jsonb,
  state         text not null default 'waiting'
                  check (state in ('waiting', 'blocked', 'approved', 'done', 'declined', 'failed')),
  needs_you_id  uuid references needs_you(id),
  grant_id      uuid references access_grant(id),
  result        jsonb,
  error         text,
  created_at    timestamptz not null,
  decided_at    timestamptz,
  done_at       timestamptz
);
create index pending_action_company on pending_action (company_id, state);

-- Bosses: a stretch of time the company runs without the owner.
create table boss (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references company(id),
  kind        text not null default 'afternoon' check (kind in ('afternoon', 'day', 'weekend', 'week')),
  state       text not null default 'running' check (state in ('running', 'cleared', 'interrupted', 'ended_early')),
  started_at  timestamptz not null,
  ends_at     timestamptz not null,
  ended_at    timestamptz,
  report      jsonb,
  created_at  timestamptz not null
);

-- Existing companies: a general drafting task type and the Drafter that runs it.
insert into task_type (company_id, key, label, playbook)
select id, 'general', 'General drafting', 'general-draft' from company
on conflict (company_id, key) do nothing;

insert into agent (company_id, kind, name, playbook, model, daily_cap_usd)
select c.id, 'worker', 'Drafter', 'general-draft', 'claude-sonnet-5-5', 5 from company c
where not exists (select 1 from agent a where a.company_id = c.id and a.playbook = 'general-draft');

insert into trust (company_id, agent_id, task_type_id, rung, streak)
select a.company_id, a.id, t.id, 'shadow', 0
  from agent a join task_type t on t.company_id = a.company_id and t.key = 'general'
 where a.playbook = 'general-draft'
on conflict (agent_id, task_type_id) do nothing;

-- The Phase 0 applicant brief becomes standing, so new applicants get prepped as they arrive.
update brief b set standing = true
 where b.state in ('confirmed', 'completed')
   and b.task_type_id in (select id from task_type where key = 'applicant_review');

-- Brief and worker links for Phase 0 rows.
update brief b set worker_agent_id = (
  select a.id from agent a where a.company_id = b.company_id and a.playbook = 'applicant-review' limit 1)
 where b.worker_agent_id is null
   and b.task_type_id in (select id from task_type where key = 'applicant_review');

insert into module_state (company_id, module, status)
select c.id, m.module, 'locked' from company c,
  (values ('load_map'), ('roster'), ('trust_ladder'), ('keyring'), ('scoreboard')) as m(module)
on conflict (company_id, module) do nothing;

grant select, insert, update on load_item, pending_action, boss to nightshift_app;
