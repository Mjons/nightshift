-- Phase 1.6: agent settings. The owner's standing rules for one agent, for one kind of work
-- (task_type_id) or for all its work (task_type_id null). Stored one row per rule, with where it
-- came from, so a later phase can gather them into Notes (docs/design-growing-pieces.md) without
-- redoing them. Rows are never deleted: removing a rule sets removed_at (and logs an event).
-- Times come from the server's clock (server/clock.js), so the defaults below are only a fallback.

create table agent_rule (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references company(id),
  agent_id        uuid not null references agent(id),
  task_type_id    uuid references task_type(id),          -- null = all of this agent's work
  text            text not null check (length(text) between 1 and 300),
  source          text not null check (source in ('send_back', 'owner')),
  source_task_id  uuid references task(id),               -- the task sent back, for 'send_back'
  created_by      uuid references member(id),
  created_at      timestamptz not null default now(),
  removed_at      timestamptz,
  removed_by      uuid references member(id)
);
create index agent_rule_active on agent_rule (company_id, agent_id) where removed_at is null;

-- The server reads, adds and marks rules removed. It never deletes one.
grant select, insert, update on agent_rule to nightshift_app;
