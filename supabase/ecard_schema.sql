-- ============================================================
-- E牌 · 奴隶与皇帝 · Supabase 存储层
-- 用法：Supabase 控制台 → SQL Editor → 新建查询 → 整段粘贴执行。
-- 本文件可重复执行。请在 isolated 的 ecard_* 表内使用，不影响其他游戏表。
-- ============================================================

create table if not exists public.ecard_kv (
  key         text primary key,
  value       jsonb        not null,
  version     bigint       not null default 1,
  created_at  timestamptz  not null default now(),
  updated_at  timestamptz  not null default now()
);

create index if not exists ecard_kv_prefix_idx
  on public.ecard_kv (key text_pattern_ops);

comment on table public.ecard_kv is
  'E牌 奴隶与皇帝：服务端状态（玩家、会话、好友、在线房间、挑战、排名原始数据）。';

-- 每次更新自动递增版本号，供 Netlify Functions 做乐观并发控制。
create or replace function public.ecard_kv_touch()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    new.version := old.version + 1;
    new.created_at := old.created_at;
  end if;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists ecard_kv_touch on public.ecard_kv;
create trigger ecard_kv_touch
  before insert or update on public.ecard_kv
  for each row execute function public.ecard_kv_touch();

-- 原子写入：
--   p_only_if_new   = true  → 只有 key 不存在时插入
--   p_only_if_match = N     → 只有当前 version = N 时替换
--   两者都空                → 普通 upsert
-- 返回 modified 与写入后的 version。
create or replace function public.ecard_kv_set(
  p_key            text,
  p_value          jsonb,
  p_only_if_new    boolean default false,
  p_only_if_match  bigint  default null
)
returns table (modified boolean, version bigint)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_version bigint;
begin
  if p_only_if_new then
    insert into public.ecard_kv (key, value)
    values (p_key, p_value)
    on conflict (key) do nothing
    returning ecard_kv.version into v_version;

    if v_version is null then
      return query select false, null::bigint;
      return;
    end if;

    return query select true, v_version;
    return;
  end if;

  if p_only_if_match is not null then
    update public.ecard_kv
       set value = p_value
     where ecard_kv.key = p_key
       and ecard_kv.version = p_only_if_match
    returning ecard_kv.version into v_version;

    if v_version is null then
      return query select false, null::bigint;
      return;
    end if;

    return query select true, v_version;
    return;
  end if;

  insert into public.ecard_kv (key, value)
  values (p_key, p_value)
  on conflict (key) do update
    set value = excluded.value
  returning ecard_kv.version into v_version;

  return query select true, v_version;
end;
$$;

-- 客户端不直连，只允许 service_role（Netlify Functions）访问。
alter table public.ecard_kv enable row level security;
revoke all on table public.ecard_kv from public, anon, authenticated;
grant select, insert, update, delete on table public.ecard_kv to service_role;

revoke all on function public.ecard_kv_set(text, jsonb, boolean, bigint) from public, anon, authenticated;
grant execute on function public.ecard_kv_set(text, jsonb, boolean, bigint) to service_role;

comment on function public.ecard_kv_set(text, jsonb, boolean, bigint) is
  'E牌 KV 写入：支持 only-if-new 与基于 version 的乐观并发。';

-- 让 PostgREST 立即刷新 schema 缓存。
notify pgrst, 'reload schema';
