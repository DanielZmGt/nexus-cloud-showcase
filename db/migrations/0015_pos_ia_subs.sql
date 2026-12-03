create table if not exists pos_ia_subs (
  fp                     text primary key,
  estado                 text not null default 'activa',
  vigencia               date,
  origen                 text not null default 'manual',
  stripe_customer_id     text,
  stripe_subscription_id text,
  nota                   text,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);

create index if not exists idx_pos_ia_subs_vigencia on pos_ia_subs (vigencia);
create index if not exists idx_pos_ia_subs_stripe   on pos_ia_subs (stripe_subscription_id);

alter table pos_ia_subs enable row level security;
