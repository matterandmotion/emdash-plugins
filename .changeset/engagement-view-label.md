---
"@matterandmotion/emdash-engagement": patch
---

The view count reads "1 view" instead of "1 views". The new `viewLabel` prop sets the word after a count of one; `viewsLabel` covers other counts, chosen by the page language's plural rules. Counts no longer drop back after the visitor's own view or like (a reload within the 30-second cache showed "0 views" right after "1 view").
