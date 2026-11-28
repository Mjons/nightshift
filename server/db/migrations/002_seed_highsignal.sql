-- First company: High Signal. Chief starts unnamed. One worker at the Shadow rung.
-- Models and caps here are starting values; config/nightshift.config.json overrides them at boot.

with c as (
  insert into company (name, slug, framework, red_lines, spend_caps, timezone)
  values (
    'High Signal',
    'high-signal',
    'founder',
    '["No agent accepts an applicant.", "No agent rejects an applicant.", "No agent contacts an applicant."]'::jsonb,
    '{"daily_cap_usd": 10}'::jsonb,
    'America/Toronto'
  )
  returning id
),
tt as (
  insert into task_type (company_id, key, label)
  select id, 'applicant_review', 'Applicant review' from c
  returning id, company_id
),
chief as (
  insert into agent (company_id, kind, name, playbook, model, daily_cap_usd)
  select id, 'chief', null, 'chief', 'claude-opus-5-5', 5 from c
  returning id
),
worker as (
  insert into agent (company_id, kind, name, playbook, model, daily_cap_usd)
  select id, 'worker', 'Applicant Reader', 'applicant-review', 'claude-sonnet-5-5', 5 from c
  returning id, company_id
),
tr as (
  insert into trust (company_id, agent_id, task_type_id, rung, streak)
  select worker.company_id, worker.id, tt.id, 'shadow', 0 from worker, tt
  returning id
)
insert into module_state (company_id, module, status)
select c.id, m.module, m.status
from c, (values
  ('map', 'unlocked'),
  ('briefs', 'locked'),
  ('needs_you', 'locked'),
  ('load_map', 'locked'),
  ('roster', 'locked'),
  ('coaches', 'locked'),
  ('trust_ladder', 'locked'),
  ('keyring', 'locked'),
  ('scoreboard', 'locked'),
  ('morning_brief', 'locked'),
  ('vacation_test', 'locked')
) as m(module, status);
