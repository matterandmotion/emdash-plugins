---
"@matterandmotion/emdash-payments": patch
---

Clearer prices and dates for readers, and clearer states for admins.

- `SupportButton` shows what a tier costs ("$3 a month") when it has one price. Before, readers only saw the price in Stripe's checkout. New labels: `perDay`, `perWeek`, `perMonth`, `perYear`, `everyDays`, `everyWeeks`, `everyMonths` and `everyYears`.
- `TipJar` shows the amount field only once "Another amount" is chosen.
- A membership taken away by an admin, a refund or a dispute shows the day that happened on the account page, not the end date it was given for. Access itself always ended at once.
- Access given through a date reads "Active until" that date, not the day after.
- The Supporters page marks memberships that won't renew, and the dashboard widget says when there's no recurring revenue instead of "not known yet".
- New in `/astro/ui`: `singlePrice` and `formatLastDay`.
