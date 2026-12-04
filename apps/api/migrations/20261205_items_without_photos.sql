INSERT INTO page_registry(key) VALUES ('company.items-without-photos') ON CONFLICT (key) DO NOTHING;
INSERT INTO central_access_policies(company_id,resource_key,view_positions,edit_positions,updated_by)
SELECT id, 'page:company.items-without-photos', ARRAY['sales']::text[], ARRAY['sales']::text[], created_by
FROM companies WHERE id=2
ON CONFLICT (company_id,resource_key) DO NOTHING;
