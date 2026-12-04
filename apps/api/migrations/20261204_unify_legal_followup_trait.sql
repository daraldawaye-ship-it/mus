-- The retired descriptive trait had no independent authorization. Do not
-- promote its holders to a new role or change existing case grants.
UPDATE user_site_traits
SET traits=array_remove(traits,'legalCasesAllowed'),revision=revision+1,updated_at=now()
WHERE 'legalCasesAllowed'=ANY(traits);

ALTER TABLE user_site_traits DROP CONSTRAINT user_site_traits_traits_check;
ALTER TABLE user_site_traits ADD CONSTRAINT user_site_traits_traits_check CHECK (
  cardinality(traits)<=12 AND (cardinality(traits)=0 OR array_ndims(traits)=1)
  AND traits <@ ARRAY[
    'admin1','companyEmployee','editor','marketSupervisor','member','chatAllowed',
    'chatGrantor','child','approved','personallyKnown','monitor','legalCasesFollowup'
  ]::text[]
);
UPDATE notification_templates
SET description='تنبيه عند وجود مهام قضايا تحتاج متابعة. يفتح قائمة المهام، ويصل للمالك وحاملي صفة متابعة القضايا.'
WHERE code='LEGAL_TASK_FOLLOWUP';
