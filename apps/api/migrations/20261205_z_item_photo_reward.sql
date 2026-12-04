-- Wallet points are fixed at one Yemeni rial each, not a cash payment.
INSERT INTO reward_task_definitions
 (code,name,description,implemented,default_points,default_repeat_rule)
VALUES ('FIRST_ITEM_PHOTO','أول صورة للصنف',
 'مكافأة حفظ أول صورة لصنف متوفر من صفحة أصناف بدون صور في دار الدواء. تُحتسب مرة واحدة للصنف.',true,15,'per-document')
ON CONFLICT (code) DO NOTHING;

INSERT INTO reward_task_settings (company_id,code,points,repeat_rule,enabled,page_key,updated_by)
SELECT id,'FIRST_ITEM_PHOTO',15,'per-document',true,NULL,created_by FROM companies WHERE id=2
ON CONFLICT (company_id,code) DO NOTHING;

ALTER TABLE reward_task_settings ADD CONSTRAINT item_photo_reward_repeat_guard
 CHECK (code <> 'FIRST_ITEM_PHOTO' OR NOT enabled OR repeat_rule = 'per-document');

ALTER TABLE employee_wallet_entries ADD COLUMN item_photo_item_id integer;
DO $$
DECLARE previous_guard text;
BEGIN
  SELECT pg_get_expr(conbin,conrelid) INTO previous_guard
  FROM pg_constraint WHERE conrelid='employee_wallet_entries'::regclass
    AND conname='wallet_entry_source_check';
  IF previous_guard IS NULL THEN RAISE EXCEPTION 'Missing wallet source guard'; END IF;
  ALTER TABLE employee_wallet_entries DROP CONSTRAINT wallet_entry_source_check;
  EXECUTE format($guard$
    ALTER TABLE employee_wallet_entries ADD CONSTRAINT wallet_entry_source_check CHECK (
      (item_photo_item_id IS NULL AND (%s)) OR (
        item_photo_item_id>0 AND item_photo_item_id IS NOT NULL
        AND company_id=2 AND kind='automatic' AND points>0 AND money=0
        AND task_code='FIRST_ITEM_PHOTO' AND task_code IS NOT NULL
        AND task_revision>0 AND task_revision IS NOT NULL AND logical_line_count IS NOT NULL
        AND logical_line_count=1 AND reference_id IS NULL AND invoice_id IS NULL
        AND financial_document_id IS NULL AND conversion_id IS NULL AND attendance_entry_id IS NULL
        AND clearance_earning_id IS NULL AND stock_operation_id IS NULL AND page_key IS NULL
        AND pledge_account_id IS NULL AND public_request_id IS NULL
      )
    ) NOT VALID
  $guard$,previous_guard);
END $$;

-- No need to block a future legitimate item purge: the immutable wallet entry
-- retains the source item and image IDs. Also prevents repeat after photo removal.
CREATE UNIQUE INDEX wallet_first_item_photo_once
 ON employee_wallet_entries (company_id,item_photo_item_id) WHERE item_photo_item_id IS NOT NULL;
