import { useSearchParams } from 'react-router-dom';

/**
 * The cartera's date range lives in the URL (`?desde=&hasta=`), so it
 * survives going from the general view into a customer and back, and a
 * refresh. Blank means no bound. The pages keep their search boxes there
 * too (`setParam`), so coming back from a quotation finds them as they were.
 */
export function usePortfolioRange() {
  const [searchParams, setSearchParams] = useSearchParams();
  const from = searchParams.get('desde') ?? '';
  const to = searchParams.get('hasta') ?? '';

  const setRange = (range: { from: string; to: string }) => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (range.from) next.set('desde', range.from);
        else next.delete('desde');
        if (range.to) next.set('hasta', range.to);
        else next.delete('hasta');
        return next;
      },
      { replace: true },
    );
  };

  /** Sets one more URL param (blank removes it) without adding a history entry. */
  const setParam = (key: string, value: string) => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );
  };

  return {
    from,
    to,
    setRange,
    searchParams,
    setParam,
    /** For the API: only the bounds that are set. */
    apiRange: { from: from || undefined, to: to || undefined },
    /** To carry the range along on a link. */
    queryString: searchParams.toString() ? `?${searchParams.toString()}` : '',
  };
}
