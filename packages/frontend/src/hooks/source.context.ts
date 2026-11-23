import { createContext, useContext } from 'react';

import { DEFAULT_SOURCE, sourceName } from '@/lib/advisor/baseline/sources';
import type { BaselineSourceId } from '@/lib/advisor/baseline/types';

/**
 * Where the models, the load and the costs on screen were read from. The explanations name it (“{Source}: the
 * capacity's utilization…”), so a figure always says the source it really came from.
 */
export const DataSourceContext = createContext<BaselineSourceId>(DEFAULT_SOURCE);

export const useDataSource = () => useContext(DataSourceContext);

/** Puts the source's name where an explanation says `{Source}` (start of a sentence) or `{source}` (inside one). */
export function withSource(text: string, source: BaselineSourceId): string {
  return text.replaceAll('{Source}', sourceName(source, true)).replaceAll('{source}', sourceName(source));
}
