// Runs after EmDash's own middleware, so locals.user is set for sessions and
// bearer tokens. Keeps readers (below Contributor) out of the media API, MCP
// and the admin.
import { readerGuard } from "@matterandmotion/emdash-readers/middleware";

export const onRequest = readerGuard();
