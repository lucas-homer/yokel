-- 0016_window_subjects.sql — what each comment window is ABOUT: title, abstract, agencies, topics and CFR
-- parts, plus a full-text search vector, projected out of the raw payloads we already store.
--
-- Why: the observation log keeps every FR / Regs.gov payload whole (observations.raw), and those payloads
-- carry the subject data (FR: agencies on every doc, abstract on ~88%, CFR index topics on ~19%,
-- cfr_references on ~24%; Regs.gov: agencyId on every doc, topics ~21%, cfrPart ~25%). Nothing read it,
-- so "what's open on water" had no answer. This table makes it answerable with plain Postgres FTS.
--
-- Shape of the design:
--   • A SEPARATE projection keyed by ocd_id, not more columns on participation_windows. The subject is a
--     pure function of the observation log, independent of the deadline reconciliation, so it neither
--     touches persistReconciliation's upsert nor the frozen @yokel/contracts ParticipationWindow shape.
--     The API joins it in at read time (subject → the window's opaque `tags`; q/agency/topic filters).
--   • Derived IN THE DATABASE by docketclock_refresh_window_subjects(): the raw jsonb never crosses the
--     network (Neon transfer quota — see the slim-reads work, PR #171). The backfill below and every
--     later refresh are server-side only.
--   • Kept current by a STATEMENT-level trigger on observation_targets: whenever an ingest links
--     observations to windows, the touched windows' subjects are re-derived once per statement. A window
--     row need not exist yet (reconcile may run later); the join at read time is by ocd_id.
--   • Re-derivable at any time: `select docketclock_refresh_window_subjects();` rebuilds every row.
--
-- Which payloads feed a window's subject (a window has many observations, M:N via observation_targets):
--   • FR: the window's OWN document first (fr_document_number = the ocd_id suffix), newest fetch; an
--     extension notice that also targets the window is only a fallback, so its "Notice of extension"
--     title never replaces the rule's own.
--   • Regs.gov: the document matching the window (frDocNum = suffix, or objectId for regs-only windows
--     `.../regs:<objectId>`), newest fetch; otherwise the newest Regs.gov observation for the window.
--   • title / abstract: FR first, Regs.gov (title / docAbstract) as fallback.
--   • agencies: FR agency display names (FR `agencies[].name`, falling back to raw_name).
--   • agency_ids: the Regs.gov agencyId acronym (e.g. EPA, FAA). Two vocabularies, two columns.
--   • topics: FR CFR index terms ∪ Regs.gov topics, de-duplicated case-insensitively (FR's casing wins).
--   • cfr_parts: normalised "<title> CFR <part>" from FR's structured cfr_references, plus the simple
--     "40 CFR Parts 180 and 721" forms parsed out of Regs.gov's free-text cfrPart (part only; a
--     "51-3.5" section is cut to its part "51-3").
--   • search_tsv (english): A = title + topics; B = agencies, agency ids, CFR parts, FR toc_subject,
--     Regs.gov subject; C = abstract.
--
-- Idempotent: safe to re-run (IF NOT EXISTS / CREATE OR REPLACE / DROP TRIGGER IF EXISTS).

create table if not exists window_subjects (
  ocd_id               text primary key,
  title                text,
  abstract             text,
  agencies             text[] not null default '{}',
  agency_ids           text[] not null default '{}',
  topics               text[] not null default '{}',
  cfr_parts            text[] not null default '{}',
  search_tsv           tsvector not null default ''::tsvector,
  -- provenance: the exact observations the row was projected from
  fr_observation_id    text,
  regs_observation_id  text,
  derived_at           timestamptz not null default now()
);

create index if not exists window_subjects_search_idx on window_subjects using gin (search_tsv);

-- jsonb → text[] for a value that is SUPPOSED to be an array of strings (null / non-array → empty).
create or replace function docketclock_jsonb_text_array(v jsonb) returns text[]
  language sql immutable as $$
  select coalesce(
    array(
      select btrim(e) from jsonb_array_elements_text(
        case when jsonb_typeof(v) = 'array' then v else '[]'::jsonb end) e
      where btrim(e) <> ''),
    '{}')
$$;

-- Regs.gov free-text cfrPart ("12 CFR Parts 3, 6, and 32", "40 CFR Part 180", "25 CFR 273") → normalised
-- "<title> CFR <part>" entries. Anything not in that shape (e.g. "0", "91 FR 30774") yields nothing.
create or replace function docketclock_parse_cfr_text(t text) returns text[]
  language sql immutable as $$
  select coalesce(array(
    select distinct m[1] || ' CFR ' || split_part(p, '.', 1)
    from regexp_matches(
           coalesce(t, ''),
           '(\d+)\s*C\.?F\.?R\.?\s*(?:Parts?|Sections?|§+)?\s*([0-9][0-9A-Za-z.\-]*(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+|\s*&\s*)[0-9][0-9A-Za-z.\-]*)*)',
           'gi') m,
         regexp_split_to_table(m[2], '\s*,\s*(?:and\s+)?|\s+and\s+|\s*&\s*', 'i') p
    where p <> ''
  ), '{}')
$$;

-- Re-derive window_subjects for the given windows (NULL = every window in the log). Returns rows written.
create or replace function docketclock_refresh_window_subjects(p_ocd_ids text[] default null)
  returns integer language sql as $$
  with targets as (
    select distinct t.ocd_id, substring(t.ocd_id from '[^/]+$') as sfx
    from observation_targets t
    where p_ocd_ids is null or t.ocd_id = any (p_ocd_ids)
  ),
  fr as (
    select distinct on (tg.ocd_id) tg.ocd_id, o.observation_id, o.raw
    from targets tg
    join observation_targets t on t.ocd_id = tg.ocd_id
    join observations o on o.observation_id = t.observation_id
    where o.source = 'federal_register' and jsonb_typeof(o.raw) = 'object'
    order by tg.ocd_id, (o.fr_document_number is not distinct from tg.sfx) desc,
             o.fetched_at desc, o.observation_id desc
  ),
  rg as (
    select distinct on (tg.ocd_id) tg.ocd_id, o.observation_id, o.raw #> '{data,attributes}' as a
    from targets tg
    join observation_targets t on t.ocd_id = tg.ocd_id
    join observations o on o.observation_id = t.observation_id
    where o.source = 'regulations_gov' and jsonb_typeof(o.raw #> '{data,attributes}') = 'object'
    order by tg.ocd_id,
             (o.fr_document_number is not distinct from tg.sfx
               or 'regs:' || o.regs_object_id is not distinct from tg.sfx) desc,
             o.fetched_at desc, o.observation_id desc
  ),
  joined as (
    select tg.ocd_id,
           fr.observation_id as fr_observation_id,
           rg.observation_id as regs_observation_id,
           nullif(btrim(coalesce(nullif(btrim(fr.raw ->> 'title'), ''), rg.a ->> 'title')), '') as title,
           nullif(btrim(coalesce(nullif(btrim(fr.raw ->> 'abstract'), ''), rg.a ->> 'docAbstract')), '') as abstract,
           coalesce(array(
             select distinct on (lower(n)) n from (
               select btrim(coalesce(e ->> 'name', e ->> 'raw_name')) as n, i
               from jsonb_array_elements(
                      case when jsonb_typeof(fr.raw -> 'agencies') = 'array'
                           then fr.raw -> 'agencies' else '[]'::jsonb end)
                    with ordinality as x(e, i)
             ) s where n <> '' order by lower(n), i
           ), '{}') as agencies,
           case when nullif(btrim(rg.a ->> 'agencyId'), '') is null then '{}'::text[]
                else array[btrim(rg.a ->> 'agencyId')] end as agency_ids,
           coalesce(array(
             select v from (
               select v, ord, row_number() over (partition by lower(v) order by ord) as rn
               from (
                 select v, ord from unnest(docketclock_jsonb_text_array(fr.raw -> 'topics'))
                   with ordinality as u(v, ord)
                 union all
                 select v, ord + 100000 from unnest(docketclock_jsonb_text_array(rg.a -> 'topics'))
                   with ordinality as u(v, ord)
               ) both_sources
             ) ranked where rn = 1 order by ord
           ), '{}') as topics,
           coalesce(array(
             select distinct c from (
               select (e ->> 'title') || ' CFR ' || btrim(e ->> 'part') as c
               from jsonb_array_elements(
                      case when jsonb_typeof(fr.raw -> 'cfr_references') = 'array'
                           then fr.raw -> 'cfr_references' else '[]'::jsonb end) e
               where nullif(e ->> 'title', '') is not null and nullif(btrim(e ->> 'part'), '') is not null
               union all
               select unnest(docketclock_parse_cfr_text(rg.a ->> 'cfrPart'))
             ) cs order by c
           ), '{}') as cfr_parts,
           concat_ws(' ', fr.raw ->> 'toc_subject', rg.a ->> 'subject') as subject_text
    from targets tg
    left join fr on fr.ocd_id = tg.ocd_id
    left join rg on rg.ocd_id = tg.ocd_id
    where fr.ocd_id is not null or rg.ocd_id is not null
  ),
  upserted as (
    insert into window_subjects as ws (
      ocd_id, title, abstract, agencies, agency_ids, topics, cfr_parts, search_tsv,
      fr_observation_id, regs_observation_id, derived_at
    )
    select ocd_id, title, abstract, agencies, agency_ids, topics, cfr_parts,
           setweight(to_tsvector('english', coalesce(title, '')), 'A')
             || setweight(to_tsvector('english', array_to_string(topics, ' ')), 'A')
             || setweight(to_tsvector('english', concat_ws(' ',
                  array_to_string(agencies, ' '), array_to_string(agency_ids, ' '),
                  array_to_string(cfr_parts, ' '), subject_text)), 'B')
             || setweight(to_tsvector('english', coalesce(abstract, '')), 'C'),
           fr_observation_id, regs_observation_id, now()
    from joined
    on conflict (ocd_id) do update set
      title = excluded.title,
      abstract = excluded.abstract,
      agencies = excluded.agencies,
      agency_ids = excluded.agency_ids,
      topics = excluded.topics,
      cfr_parts = excluded.cfr_parts,
      search_tsv = excluded.search_tsv,
      fr_observation_id = excluded.fr_observation_id,
      regs_observation_id = excluded.regs_observation_id,
      derived_at = excluded.derived_at
    returning 1
  )
  select count(*)::int from upserted
$$;

-- Keep subjects current: once per INSERT statement on observation_targets, re-derive the touched windows.
create or replace function docketclock_window_subjects_on_targets() returns trigger
  language plpgsql as $$
begin
  perform docketclock_refresh_window_subjects(array(select distinct ocd_id from new_targets));
  return null;
end;
$$;

drop trigger if exists observation_targets_refresh_subjects on observation_targets;
create trigger observation_targets_refresh_subjects
  after insert on observation_targets
  referencing new table as new_targets
  for each statement execute function docketclock_window_subjects_on_targets();

-- Backfill from the observations already stored (server-side; no raw payload leaves the database).
select docketclock_refresh_window_subjects();
