import type { SessionInfo, SessionSearchResult } from '@/hermes'

// The backend's FTS layer wraps matched terms in literal '>>>' / '<<<'
// highlight markers (sqlite snippet() delimiters — see persistence/sqlite/conversation/_store/search.py).
// The sidebar renders the snippet as plain text, so the markers must be
// stripped or a search for "foo" paints rows titled ">>>foo<<<".
// Exported for tests.
export function stripFtsMarkers(snippet: string): string {
  return snippet.replaceAll('>>>', '').replaceAll('<<<', '')
}

// The backend already ships the real session title on every search hit
// (web_routers/sessions.py add_lineage_result enriches each result via
// get_session_rich_row). Map it onto the synthesized row so the sidebar
// paints the actual name; the snippet stays as the preview. Untitled
// sessions keep today's snippet fallback via sessionTitle().
// Exported for tests.
export function searchResultToSession(result: SessionSearchResult): SessionInfo {
  const ts = result.session_started ?? Date.now() / 1000

  return {
    archived: result.archived ?? false,
    cwd: null,
    ended_at: null,
    id: result.session_id,
    _lineage_root_id: result.lineage_root ?? null,
    input_tokens: 0,
    is_active: false,
    last_active: result.last_active ?? ts,
    message_count: 0,
    model: result.model ?? null,
    output_tokens: 0,
    preview: stripFtsMarkers(result.snippet ?? '').trim() || null,
    // The profile that served the hit owns every action the synthesized row offers. Older
    // gateways omit it; the caller then keeps the requested scope (or the ambient owner).
    ...(result.profile?.trim() ? { profile: result.profile.trim() } : {}),
    source: result.source ?? null,
    started_at: ts,
    title: result.title?.trim() || null,
    tool_call_count: 0
  }
}

/** The same, filed as its listed row would be: by project, under its parent, and settled or not. A hit from a gateway
 *  that does not say stays without, which reads as not known. */
export function searchResultToFiledSession(result: SessionSearchResult): SessionInfo {
  const row = searchResultToSession(result)

  if (result.project_id === undefined) {
    return row
  }

  return {
    ...row,
    _branched_from: result._branched_from,
    _reset_from: result._reset_from,
    cwd: result.cwd ?? null,
    git_repo_root: result.git_repo_root,
    last_message_id: result.last_message_id,
    parent_session_id: result.parent_session_id,
    pinned: Boolean(result.pinned),
    project_id: result.project_id,
    settle_revision: result.settle_revision,
    settled_at: result.settled_at
  }
}
