-- ============================================
-- 延伸材料媒体元数据：vocab_media
-- 在 Supabase 控制台 → SQL Editor 中整段执行（可重复执行）。
-- 媒体文件本体在 Cloudflare R2（binding VOCAB_MEDIA），这里只登记元数据。
-- ============================================

create table if not exists public.vocab_media (
  id text primary key check (id ~ '^[A-Za-z0-9_-]{8,64}$'),
  kind text not null check (kind in ('image', 'video')),
  object_key text not null unique,
  mime text not null,
  bytes bigint not null check (bytes > 0),
  width integer,
  height integer,
  duration_ms bigint,
  original_name text,
  status text not null default 'ready' check (status in ('ready', 'failed')),
  uploaded_by uuid,
  created_at timestamptz not null default now()
);

alter table public.vocab_media enable row level security;

-- 所有访问 /skill-api/vocab-media/<assetId> 的请求都可读；assetId 是随机 UUID，不可枚举。
drop policy if exists "vocab_media_read" on public.vocab_media;
create policy "vocab_media_read" on public.vocab_media
  for select using (true);

-- 只有教师 / 开发者可登记上传结果（Worker 用登录用户的 JWT 写入，受 RLS 保护）。
-- 媒体对象只追加、不可覆盖；不提供 update / delete 策略。
drop policy if exists "vocab_media_insert" on public.vocab_media;
create policy "vocab_media_insert" on public.vocab_media
  for insert
  with check (
    exists (
      select 1 from public.user_roles r
      where r.user_id = auth.uid() and r.role in ('teacher', 'developer')
    )
  );
