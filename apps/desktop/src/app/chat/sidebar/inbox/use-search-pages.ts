import { useEffect, useState } from 'react'

import { SEARCH_PAGE_SIZE, type useSimplifiedSessionSearch } from '../use-simplified-session-search'

interface SearchPagesInput {
  /** Matches on screen, after every filter. */
  found: number
  /** What is searched for and what narrows it: a change starts over at one page. */
  key: string
  /** A project or filter hides some matches, so one page of them may hold too few to show. */
  narrowed: boolean
  search: ReturnType<typeof useSimplifiedSessionSearch>
}

/** Keeps a narrowed search reading until a page of matches is on screen or the history ends. */
export function useSearchPages({ found, key, narrowed, search }: SearchPagesInput) {
  const [target, setTarget] = useState({ key, rows: SEARCH_PAGE_SIZE })
  const { failed, hasMore, loadingMore, loadMore } = search
  const wanted = target.key === key ? target.rows : SEARCH_PAGE_SIZE
  // A failure stops here: Load more is then the way to try again.
  const filling = hasMore && !failed && found < (narrowed ? wanted : 1)

  useEffect(() => {
    if (filling && !loadingMore) {
      void loadMore()
    }
  }, [filling, loadingMore, loadMore])

  return {
    loadMore: () => {
      setTarget({ key, rows: found + SEARCH_PAGE_SIZE })

      return loadMore()
    },
    loading: filling || loadingMore
  }
}
