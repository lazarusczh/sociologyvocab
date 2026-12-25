-- 测验 / 作业：逐条指定题型（quizzes.item_types）
-- 可空：NULL = 未指定（按勾选题型随机分配，旧行为不变）。
-- 形如 {"term_xxx": "matching", "term_yyy": "stat_fill"}，键为词条 id。
-- 旧行 NULL；旧客户端不读不写；旧教师端不发送 → NULL → 旧行为。
alter table public.quizzes add column if not exists item_types jsonb;
