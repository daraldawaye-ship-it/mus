INSERT INTO notification_templates
 (code,name,category,scope,description,implemented,can_disable,default_importance,default_notify_managers,default_latest_only)
VALUES
 ('PUBLIC_APP_OFFER','عرض عام','التنبيهات العامة','public','عرض يختار المالك نشره للمستخدمين المسجلين؛ لا يشمل معلومات القضايا أو الشركات.',true,true,'low',false,false),
 ('PUBLIC_APP_VISIT_REMINDER','تذكير بزيارة التطبيق','التنبيهات العامة','public','تذكير عام لا يُرسل إلا عند نشره من المالك؛ لا توجد جدولة تلقائية.',true,true,'low',false,false)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS public_app_notice_publications(
  request_id uuid PRIMARY KEY,
  code varchar(100) NOT NULL REFERENCES notification_templates(code),
  title text NOT NULL,
  message text NOT NULL,
  published_by integer NOT NULL REFERENCES users(id),
  recipient_count integer NOT NULL DEFAULT 0 CHECK(recipient_count>=0),
  published_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
