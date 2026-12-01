# Market contribution autosave

Owner decision, 12 November 2026: all existing market card contribution fields
save without a Save Contribution button, not only images.

Text, numeric, multiline and compound fields submit on leaving the complete
field editor or pressing Enter (Shift+Enter keeps multiline input). Relation,
reference, option, checkbox and date choices submit immediately. Image changes
submit only after successful upload; removal submits immediately. Failed image
uploads do not create a contribution or dismiss the upload error.

Prescription choices and add-row controls submit automatically. Switching a
line's type keeps its editor open and rebases the expected value from the actual
server response, including when moderation leaves the public value unchanged.
Removing the last prescription line retains its explicit deletion confirmation.
New-card creation and moderation decisions remain explicit actions.

The existing contribution API, authority, expectedValue concurrency checks,
idempotency and review rules are unchanged. Errors keep the draft and provide
Retry, reusing the same idempotency key for the unchanged request. No production
cards, images, prices or prescriptions are created for regression testing.
Browser regression: tests/browser-market-autosave.ts (intercepted local API).

### Duplicate names and stale edits (2026-12-01)
- A published rename that violates the market card name index rolls back the contribution and returns `market_duplicate_name`. The editor explains that the name already belongs to another card and does not retry it automatically.
- A changed original field value returns `market_field_changed`. The draft remains open; explicitly checking the current value requires the network and never submits the draft. A separate deliberate save uses the confirmed baseline. A subsequent intervening edit is still protected.
- A published save applies the server's returned card to the scoped detail cache before reopening the editor. Generic temporary failures can still retry the same idempotent request. No changes to card records, links, moderation, or write permissions are bundled with this release.

Inside **إدارة الكرت**, clicking the displayed value of an editable field opens that field's editor. Related names, phone numbers, and URLs render there as values rather than navigation targets; clicking a prescription row opens that row's editor. Public card links and read-only displays still open their destinations. Clicking a value alone does not write or change any data.
