-- Old rows only have save and delivery times. Start existing enabled rules at rollout.
alter table hypeup_rule add column enabled_since timestamptz not null default now();

create function hypeup_rule_reactivated() returns trigger language plpgsql as $$
begin
  if new.enabled then
    new.enabled_since := statement_timestamp();
  else
    update hypeup_follow_gate set status = 'skipped'
      where user_id = old.user_id and rule_id = old.id and status = 'pending';
  end if;
  return new;
end;
$$;
create trigger hypeup_rule_reactivated before update of enabled on hypeup_rule
  for each row when (new.enabled <> old.enabled) execute function hypeup_rule_reactivated();

-- A local owner-reply check also works when the child webhook arrived before its parent.
create index hypeup_comment_parent_idx on hypeup_comment (user_id, parent_id)
  where parent_id is not null;
