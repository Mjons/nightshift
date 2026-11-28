-- Your company, not High Signal: setup names the company, picks a template, a folder agents may
-- read, and the red lines. High Signal becomes the optional "highsignal" template.

alter table company add column description text not null default '';
alter table company add column template text not null default 'blank' check (template in ('blank', 'highsignal'));
alter table company add column workspace_dir text;          -- absolute folder agents may read; null = the default for the template
alter table company add column web_search boolean not null default false;
alter table company add column setup_done boolean not null default false;

-- Agents a template does not use are retired: kept for history, never shown or run.
alter table agent add column retired boolean not null default false;

-- Installs that already have an owner were set up as High Signal in Phase 0 and Phase 1.
update company c set template = 'highsignal', web_search = true, setup_done = true
 where exists (select 1 from member m where m.company_id = c.id and m.role = 'owner');
