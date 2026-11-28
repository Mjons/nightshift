-- Several companies under one owner login. The owner signs in once (owner_account); each company
-- keeps its own owner member row, linked to the account, so every per-company table is unchanged.

create table owner_account (
  id               uuid primary key default gen_random_uuid(),
  name             text not null,
  password_hash    text not null,
  last_company_id  uuid references company(id),
  created_at       timestamptz not null default now()
);
-- One owner per Nightshift.
create unique index owner_account_one on owner_account ((true));

alter table member add column account_id uuid references owner_account(id);
alter table session add column account_id uuid references owner_account(id);

-- Archived companies are hidden and do nothing (no ticker, no queue, no runs). Nothing is deleted.
alter table company add column archived_at timestamptz;

-- Existing install: the one owner becomes the account, and their company the last one used.
insert into owner_account (name, password_hash, last_company_id)
select m.name, m.password_hash, m.company_id
  from member m where m.role = 'owner'
 order by m.created_at limit 1;

update member m set account_id = a.id
  from owner_account a where m.role = 'owner';

update session s set account_id = m.account_id
  from member m where m.id = s.member_id;

grant select, insert, update on owner_account to nightshift_app;
