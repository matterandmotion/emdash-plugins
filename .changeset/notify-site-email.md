---
"@matterandmotion/emdash-notify": minor
---

Sends through the site's own email (EmDash's email settings, such as its built-in SMTP sender) when no Resend API key is set. Emails go out one at a time, about 10 to 20 a minute, with the place saved after each, and without one-click unsubscribe headers or bounce handling, which stay Resend features. The plugin now declares the `email:send` capability, and the stats route reports which method is in use.
