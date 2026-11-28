-- Sample stand-in for the High Signal applications store.
-- Lives in its own database (highsignal_sample). Agents read it through the
-- highsignal_readonly role, which can only SELECT.

create table applicant (
  id                 text primary key,
  full_name          text not null,
  email              text not null,
  company            text,
  role_title         text,
  company_revenue    text,          -- self-reported, free text, as typed on the form
  website            text,
  linkedin_url       text,
  why_join           text,
  track_record       text,
  referral_source    text,
  status             text not null default 'new' check (status in ('new', 'reviewed')),
  submitted_at       timestamptz not null
);

grant usage on schema public to highsignal_readonly;
grant select on applicant to highsignal_readonly;
