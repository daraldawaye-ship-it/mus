ALTER TABLE user_site_traits DROP CONSTRAINT IF EXISTS user_site_traits_traits_check;
ALTER TABLE user_site_traits ADD CONSTRAINT user_site_traits_traits_check CHECK (
  cardinality(traits) <= 13
  AND (cardinality(traits) = 0 OR array_ndims(traits) = 1)
  AND traits <@ ARRAY[
    'admin1','companyEmployee','editor','marketSupervisor','member','chatAllowed',
    'chatGrantor','child','legalCasesAllowed','approved','personallyKnown','monitor','legalCasesFollowup'
  ]::text[]
);
INSERT INTO notification_templates
 (code,name,category,scope,description,implemented,can_disable,default_importance,
  default_notify_managers,default_min_interval_hours,default_latest_only)
VALUES ('LEGAL_TASK_FOLLOWUP','متابعة مهام القضايا','القضايا','public',
  'تنبيه عند وجود مهام قضايا تحتاج متابعة. يفتح قائمة المهام، ويصل للمالك وحاملي صفة متابعة القضايا ضمن صلاحيات عرضهم.',
  true,true,'medium',false,4,true)
ON CONFLICT (code) DO NOTHING;
