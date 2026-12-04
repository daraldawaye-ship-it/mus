/** Role-based administrative alerts. The recipient row alone is not a grant. */
const admin1NoticeCodes = ["QUICK_SYSTEM_CHANGE", "QUICK_APP_MANAGER"] as const;
export const isAdmin1Notice = (code: string) => (admin1NoticeCodes as readonly string[]).includes(code);

export function admin1NoticeRecipient(user: "u" | "admin_notice_recipient") {
  return `NOT ${user}.archived AND NOT ${user}.suspended AND
    (${user}.owner OR EXISTS (
      SELECT 1 FROM user_site_traits traits WHERE traits.user_id=${user}.id AND 'admin1'=ANY(traits.traits)
    ))`;
}

export const currentAdmin1NoticePermission = `(n.code NOT IN (${admin1NoticeCodes.map(code => "'" + code + "'").join(",")}) OR EXISTS (
  SELECT 1 FROM users admin_notice_recipient
  WHERE admin_notice_recipient.id=n.recipient_user_id AND ${admin1NoticeRecipient("admin_notice_recipient")}
))`;
