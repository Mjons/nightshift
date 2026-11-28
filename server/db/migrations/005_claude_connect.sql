-- Claude connection in the app: a test-mode switch and the last connection check.
alter table company add column test_mode boolean not null default false;

create table claude_status (
  company_id  uuid primary key references company(id),
  state       text not null check (state in ('connected', 'not_signed_in', 'blocked', 'unknown', 'error')),
  email       text,
  plan        text,
  source      text,             -- apiKeySource as Claude Code reported it ('oauth' on a plan login)
  depth       text not null default 'light' check (depth in ('light', 'full')),
  message     text,
  checked_at  timestamptz not null
);
grant select, insert, update on claude_status to nightshift_app;
