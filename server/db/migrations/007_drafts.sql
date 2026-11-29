-- Phase 1.5: the Drafts list, a sixth piece on the path. Every existing company gets its row,
-- locked, like the five Phase 1 pieces in 003. New companies get it from server/flow/companies.js.
-- module_state is already granted to nightshift_app (001), so no new grants.

insert into module_state (company_id, module, status)
select c.id, 'drafts', 'locked' from company c
on conflict (company_id, module) do nothing;
