/**
 * What every figure on screen can say about itself. A figure is one of five kinds, so the reader can tell a
 * measurement from an assumption at a glance, and says where it comes from and, when it is worked out, how.
 */
export type ExplanationKind = 'measured' | 'input' | 'assumed' | 'calculated' | 'published';

export const KIND_LABEL: Record<ExplanationKind, string> = {
  measured: 'Measured',
  input: 'Your input',
  assumed: 'Assumption',
  calculated: 'Calculated',
  published: 'Microsoft figure',
};

export interface Explanation {
  kind: ExplanationKind;
  /** The figure, in a few words. */
  what: string;
  /**
   * Where it comes from: the data read, the person who typed it, or the assumption it stands on. `{Source}` and
   * `{source}` (also in `how` and `note`) stand for the data source the admin chose, at the start of a sentence or
   * inside one: “FUAM” or “The Capacity Metrics app”. The words are put in when the explanation is shown.
   */
  source: string;
  /** How it is worked out, with the figures it was worked out from. Omitted for a figure that is read as it is. */
  how?: string;
  /** A caution, a limit, or where to find out more. */
  note?: string;
  /** Something the reader can do about it, as a link: for example to refresh the data. */
  action?: { label: string; href: string };
  /** A long explanation can ask for a wider box, so it takes fewer lines. */
  wide?: boolean;
}
