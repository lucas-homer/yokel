-- 0019_sam_superseded_notices.sql — link SAM.gov notice versions, so a superseded notice stops looking open.
--
-- SAM never edits a notice in place: an amendment is a NEW noticeId under the same solicitation number,
-- and the old one keeps `active: Yes` and its old deadline (docs/plans/sam-gov.md, live check item 2:
-- 1,390 solicitation numbers with 2+ notices, 2026-12-23). The search payload carries no link between
-- versions, so the link is OUR inference, recorded with the rule that made it:
--
--   chain       same solicitation number (trimmed, upper-cased) AND same department.sub-tier (the first two
--               segments of fullParentPathCode; the office segment moves, e.g. DLA awards post from SPE7L3).
--   reposted    a later notice of the same type (Solicitation and Combined Synopsis/Solicitation count as
--               one type), e.g. Solicitation amended 12-22 → new Solicitation.
--   converted   a notice whose baseType is the earlier one's type and whose type differs from its baseType
--               (SAM's "converted from", e.g. Solicitation with baseType Presolicitation). Same-day allowed.
--   progressed  a later notice further along Sources Sought → Presolicitation → Solicitation.
--   award       a later Award Notice closes an earlier Sources Sought / Presolicitation / Solicitation, but
--               ONLY when that notice's stated deadline had passed by the award's posted date (a long-open
--               solicitation can carry many awards, e.g. GSA's Multiple Award Schedule).
--
-- Never linked: an Award Notice is never superseded (multi-award numbers keep every award); a
-- Justification neither supersedes nor is superseded (a separate document); a notice off the
-- procurement line (Special Notice, Sale of Surplus Property, …) never supersedes one on it, even when
-- SAM says it was converted from it. Hiding a live deadline is worse than showing an extra one (Lucas,
-- 2026-12-26), and a Special Notice is often an industry day or Q&A beside the solicitation.
--
-- "Later" is ONE strict order: (posted date, stage), with off-line types at stage 0. A link always goes
-- to a strictly later notice, so a chain can never cycle and always keeps at least one current row.
-- Same posted date and same stage is a tie and links nothing: SAM's postedDate is a bare date, and the
-- order we happened to fetch two notices in is not evidence of which is newer (a backfill can find an
-- original after its amendment).
--
-- The link lives on the projection only (re-derivable, recomputed per chain); sam_observations is untouched.

alter table contract_deadlines
  -- null without a number or without a sub-tier segment (a bare department path is too coarse a key)
  add column if not exists chain_key text generated always as (
    case when nullif(btrim(solicitation_number), '') is null then null
         when split_part(coalesce(full_parent_path_code, ''), '.', 2) = '' then null
         else upper(btrim(solicitation_number)) || '|' ||
              split_part(coalesce(full_parent_path_code, ''), '.', 1) || '.' ||
              split_part(coalesce(full_parent_path_code, ''), '.', 2)
    end
  ) stored,
  -- the notice that replaced this one; null = this is a current version
  add column if not exists superseded_by_notice_id text,
  -- when we first saw the replacing notice (seen time, not SAM's posted date)
  add column if not exists superseded_at timestamptz,
  -- which rule linked them: reposted | converted | progressed | award
  add column if not exists supersession_rule text
    check (supersession_rule in ('reposted', 'converted', 'progressed', 'award'));

create index if not exists contract_deadlines_chain_idx
  on contract_deadlines (chain_key) where chain_key is not null;

-- Stage along the procurement line; null for types off it (Special Notice, Justification, …). The rules
-- use the null (off the line); the "later" order reads it as 0.
create or replace function sam_notice_stage(t text) returns integer
language sql immutable as $$
  select case t
    when 'Sources Sought' then 1
    when 'Presolicitation' then 2
    when 'Solicitation' then 3
    when 'Combined Synopsis/Solicitation' then 3
    when 'Award Notice' then 4
  end
$$;

-- Recompute the links for the given chains. Returns how many rows changed.
create or replace function sam_relink_chains(keys text[]) returns integer
language sql as $$
  with a as (
    select notice_id, notice_type, base_type, posted_at, first_seen_at, response_deadline_date, chain_key,
           sam_notice_stage(notice_type) st
    from contract_deadlines where chain_key = any (keys)
  ),
  link as (
    select a.notice_id, s.by_id, s.by_seen, s.rule
    from a
    left join lateral (
      select b.notice_id by_id, b.first_seen_at by_seen, r.rule
      from contract_deadlines b
      cross join lateral (select sam_notice_stage(b.notice_type) st) bs
      cross join lateral (
        select case
          when a.notice_type in ('Award Notice', 'Justification') or b.notice_type = 'Justification' then null
          when a.st is not null and bs.st is null then null
          when b.notice_type = 'Award Notice' then
            case when a.st between 1 and 3
                  and (a.response_deadline_date is null
                       or a.response_deadline_date <= (b.posted_at at time zone 'America/New_York')::date)
                 then 'award' end
          when b.notice_type = a.notice_type or (a.st = 3 and bs.st = 3) then 'reposted'
          when b.base_type = a.notice_type and b.notice_type <> b.base_type
               and a.base_type is distinct from b.notice_type then 'converted'
          when bs.st > a.st then 'progressed'
        end rule
      ) r
      where b.chain_key = a.chain_key
        and b.notice_id <> a.notice_id
        and r.rule is not null
        and (b.posted_at, coalesce(bs.st, 0)) > (a.posted_at, coalesce(a.st, 0))
      order by b.posted_at desc, coalesce(bs.st, 0) desc, b.first_seen_at desc, b.notice_id
      limit 1
    ) s on true
  ),
  upd as (
    update contract_deadlines c
    set superseded_by_notice_id = l.by_id, superseded_at = l.by_seen, supersession_rule = l.rule
    from link l
    where c.notice_id = l.notice_id
      and (c.superseded_by_notice_id is distinct from l.by_id
           or c.supersession_rule is distinct from l.rule
           or c.superseded_at is distinct from l.by_seen)
    returning 1
  )
  select count(*)::integer from upd
$$;

-- The notices that are still a current version (what "open SAM deadlines" should read from).
create or replace view current_contract_deadlines as
  select * from contract_deadlines where superseded_by_notice_id is null;

-- Link everything already stored.
select sam_relink_chains(array(select distinct chain_key from contract_deadlines where chain_key is not null));
