import { describe, expect, it } from 'vitest';

import { ALL_MODELS, NOT_CONFIGURED, allows, describeAllowList, parseAllowList } from './allow-list.js';

const GUID = 'fab1c00d-0000-4000-8000-00000000000d';
const OTHER = 'fab1c014-0000-4000-8000-000000000014';

const idsOf = (text: string | null | undefined): string[] => {
  const list = parseAllowList(text);
  return list.mode === 'list' ? [...list.ids].sort() : [];
};

describe('parseAllowList', () => {
  it('reads guids from any separator, in lower case', () => {
    const list = parseAllowList(`${GUID.toUpperCase()}, ${OTHER};nonsense\n`);
    expect(list.mode).toBe('list');
    expect(idsOf(`${GUID.toUpperCase()}, ${OTHER};nonsense\n`)).toEqual([OTHER, GUID].sort());
  });

  it('is not configured when the value is missing, empty or white space: no list is not a list of every model', () => {
    for (const value of [undefined, null, '', '   ', '\r\n', '\ufeff', ' \ufeff\t\n']) {
      expect(parseAllowList(value), JSON.stringify(value)).toEqual(NOT_CONFIGURED);
    }
  });

  it('reads the quotes that cmd.exe stores with `echo "<id>,<id>"`, so no id is lost', () => {
    const third = 'fab1c015-0000-4000-8000-000000000015';
    expect(idsOf(`"${GUID},${OTHER}" \r\n`)).toEqual([OTHER, GUID].sort());
    expect(idsOf(`"${GUID},${OTHER},${third}" \r\n`)).toEqual([OTHER, GUID, third].sort());
  });

  it('strips straight and curly quotes, apostrophes, a byte order mark and white space around each id', () => {
    const wrapped = [`\ufeff"${GUID}"`, `‘${OTHER.toUpperCase()}’;`, ` “${GUID}” `, `'${OTHER}'`];
    for (const value of [wrapped.join(','), wrapped.join('\n'), `\ufeff${wrapped.join(' ; ')}\r\n`]) {
      expect(idsOf(value)).toEqual([OTHER, GUID].sort());
    }
  });

  it('keeps the ids of a list that has a typo in it, and never allows more than it says', () => {
    const typo = `${OTHER.slice(0, -1)}g`;
    expect(idsOf(`${GUID}, ${typo}`)).toEqual([GUID]);
    expect(idsOf(`"${GUID}", "${OTHER.slice(1)}"`)).toEqual([GUID]);
  });

  it('is not configured when the value holds no id and no star: a typo or a stray word reads no model, and lifts no limit', () => {
    const typo = `${GUID.slice(0, -1)}g`;
    for (const value of ['not a guid', 'nonsense', '""', "''", '[]', '","', typo, GUID.slice(1), `${GUID}0`, `x${GUID}`, GUID.replaceAll('-', '')]) {
      expect(parseAllowList(value), value).toEqual(NOT_CONFIGURED);
    }
  });

  it('means every model only for a star on its own, the explicit opt-out', () => {
    for (const value of ['*', ' * ', '"*"', "'*'", '“*”', '\ufeff*', '*\r\n', '"*" \r\n', '*,', ';*;']) {
      expect(parseAllowList(value), JSON.stringify(value)).toEqual(ALL_MODELS);
    }
  });

  it('never lets a star widen a list, and a star that is not alone is not the opt-out', () => {
    expect(idsOf(`*,${GUID}`)).toEqual([GUID]);
    expect(idsOf(`${GUID} * ${OTHER}`)).toEqual([OTHER, GUID].sort());
    for (const value of ['**', '* *', '*,*', '*x', 'x*', '.*', '*.*', 'all', 'ALL', '%', '*nonsense']) {
      expect(parseAllowList(value), value).toEqual(NOT_CONFIGURED);
    }
  });
});

describe('describeAllowList', () => {
  it('says list, with the ids in lower case and in order, all, or not-configured, with no ids', () => {
    expect(describeAllowList(parseAllowList(`${OTHER.toUpperCase()},${GUID}`))).toEqual({ mode: 'list', ids: [OTHER, GUID].sort() });
    expect(describeAllowList(parseAllowList('*'))).toEqual({ mode: 'all', ids: [] });
    expect(describeAllowList(parseAllowList(undefined))).toEqual({ mode: 'not-configured', ids: [] });
  });
});

describe('allows', () => {
  it('allows a listed model whatever its letter case, every model for the star, and none when not configured', () => {
    const list = parseAllowList(GUID);
    expect(allows(list, GUID.toUpperCase())).toBe(true);
    expect(allows(list, OTHER)).toBe(false);
    expect(allows(ALL_MODELS, OTHER)).toBe(true);
    expect(allows(NOT_CONFIGURED, GUID)).toBe(false);
  });
});
