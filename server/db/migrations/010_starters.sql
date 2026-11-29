-- Starters: the catalog of premade pieces for common kinds of work (config/starters, read by
-- server/starters.js). The catalog itself is files, not a table: it is the same for every company.
-- What a company keeps is which of its kinds of work came from the catalog, so a later phase can
-- look up the List, Routine or Note that fits that work.
--
-- starter_key is the starter's key (the same as task_type.key for these rows). starter_version is
-- the version of the starter file when the kind of work was first linked. Both are null for a kind
-- of work the catalog does not cover.

alter table task_type add column starter_key text;
alter table task_type add column starter_version integer;
alter table task_type add constraint task_type_starter_pair
  check ((starter_key is null) = (starter_version is null));
