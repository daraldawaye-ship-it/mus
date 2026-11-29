INSERT INTO notification_templates
 (code,name,category,scope,description,implemented,can_disable,default_importance,default_notify_managers)
VALUES
 ('OWNER_USER_REGISTERED','مستخدم جديد','المستخدمون','public','عند إنشاء حساب مستخدم جديد. للمالك فقط، دون بيانات الاتصال.',true,true,'medium',false),
 ('OWNER_MARKET_FRIEND_REFERRAL','تعريف جديد بالتطبيق','سوق الأدوية','public','بعد حفظ تعريف التطبيق لصديق. للمالك فقط، دون رقم الصديق أو بيانه.',true,true,'medium',false)
ON CONFLICT (code) DO NOTHING;
