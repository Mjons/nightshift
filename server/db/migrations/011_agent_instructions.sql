-- Phase 1.9: your own agents. The owner can make a worker with its own instructions in the Roster,
-- and change the instructions of any general drafting worker (the Drafter and specialists too).
--
-- instructions null = the standard playbook (server/agents/playbooks/general-draft.md) as before.
-- With text, the run is told the owner's instructions in place of the playbook's "Your job" and
-- "Steps"; the playbook's rules and the company red lines still come after them and always win.
-- instructions_version goes up on every change (1 when an agent is made with text), so each run's
-- event can say which version wrote which draft. The full text of each version is in the event log
-- (agent.created, agent.instructions_changed).
--
-- agent is already granted to nightshift_app (001), so no new grants.

alter table agent add column instructions text;
alter table agent add column instructions_version integer not null default 0;
alter table agent add constraint agent_instructions_length
  check (instructions is null or length(instructions) between 1 and 4000);
alter table agent add constraint agent_instructions_version_positive
  check (instructions_version >= 0);
