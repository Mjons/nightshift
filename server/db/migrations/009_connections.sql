-- Phase 1.7: a Google connection (Gmail drafts and Save to Drive), held by Nightshift only.
-- One active connection per company and provider. The refresh token is stored only as
-- AES-256-GCM ciphertext under KEYRING_KEY (server/flow/crypto.js), and wiped ('') once the
-- connection is disconnected or Google refuses it. Access tokens never touch the database.
-- Rows are never deleted: a reconnect marks the old row disconnected and adds a new one.

create table connection (
  id               uuid primary key default gen_random_uuid(),
  company_id       uuid not null references company(id),
  provider         text not null check (provider in ('google')),
  account_email    text not null default '',
  scopes           text not null default '',
  refresh_token    text not null default '',          -- 'v1:...' ciphertext, '' once disconnected
  status           text not null check (status in ('connected', 'disconnected', 'needs_reconnect')),
  drive_folder_id  text,                              -- the "Nightshift drafts" folder, once made
  connected_at     timestamptz not null default now(),
  connected_by     uuid references member(id),
  disconnected_at  timestamptz,
  updated_at       timestamptz not null default now()
);
-- At most one live connection (connected or waiting for a reconnect) per company and provider.
create unique index connection_one_active on connection (company_id, provider) where status <> 'disconnected';

-- The sign-in in progress. The browser holds the random state; this table holds only its sha256,
-- bound to the company and member that started it, with the PKCE verifier encrypted. Single use
-- (used_at) and short lived (expires_at, 10 minutes). Never deleted.
create table oauth_state (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references company(id),
  member_id       uuid not null references member(id),
  provider        text not null check (provider in ('google')),
  state_hash      text not null unique,
  code_verifier   text not null,                      -- 'v1:...' ciphertext
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null,
  used_at         timestamptz
);

grant select, insert, update on connection, oauth_state to nightshift_app;

-- The seventh piece on the path, locked for every existing company. New companies get it from
-- server/flow/companies.js (FRESH_MODULES).
insert into module_state (company_id, module, status)
select c.id, 'google', 'locked' from company c
on conflict (company_id, module) do nothing;
