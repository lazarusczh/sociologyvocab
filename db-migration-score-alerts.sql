-- ============================================================================
-- Score-alert acknowledgements (2026-12-02)
--
-- Purpose: the teacher-admin banner that says
--   "<quiz> has N students who finished correction / used a bonus card, update scores".
-- It must stay until the teacher clicks "I have updated", so the acknowledgement
-- lives in the database (not localStorage) and follows the teacher across devices.
--
-- `events` is a per-student event signature at the moment of acknowledgement:
--   'c'  = correction completed      (quiz_submissions.correction is not null)
--   'b'  = bonus card used           (grading has a card_bonus key)
--   'cb' = both
-- A signature change after acknowledgement means a new score change needs entering.
-- Regrading does not change either flag, so it never triggers the banner.
--
-- Why a new table instead of mb_write_log: that table only gets a row after an
-- in-app ManageBac write / manual mark. A teacher who always pastes scores with
-- the userscript never creates one (0 rows as of 2026-12-02), which is why the
-- old "needs re-entering" hint could never appear.
--
-- Idempotent: safe to run repeatedly.
-- ============================================================================

create table if not exists public.mb_score_ack (
  quiz_id   uuid primary key references public.quizzes(id) on delete cascade,
  events    jsonb not null default '{}'::jsonb,
  acked_by  uuid,
  acked_at  timestamptz not null default now()
);

alter table public.mb_score_ack enable row level security;

drop policy if exists "mb_score_ack_teacher" on public.mb_score_ack;
create policy "mb_score_ack_teacher" on public.mb_score_ack
  for all
  using (exists (select 1 from public.user_roles r
                  where r.user_id = auth.uid() and r.role in ('teacher', 'developer')))
  with check (exists (select 1 from public.user_roles r
                       where r.user_id = auth.uid() and r.role in ('teacher', 'developer')));

comment on table public.mb_score_ack is
  'Teacher acknowledgement for the "correction / bonus card needs re-entering" banner. '
  'events = { user_id: signature } captured when the teacher clicked "I have updated".';
