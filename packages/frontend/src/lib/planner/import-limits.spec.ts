import { describe, expect, it } from 'vitest';

import { scaled } from '@/test/timing';

import { LIMITS } from './constants';
import { checkScenarioFile, defaultScenario, parseScenario, serializeScenario } from './scenario';

/**
 * A scenario file comes from outside, so it is read as hostile: bounded in size, in the number of profiles and of
 * measured questions, and read in linear time. These are the generated files the planner must refuse, or read fast.
 */
const MB = 1_000_000;

const withProfiles = (profiles: unknown[]): string => {
  const file = JSON.parse(serializeScenario(defaultScenario()));
  file.profiles = profiles;
  return JSON.stringify(file);
};

const tinyParametric = (index: number) => ({ kind: 'parametric', id: `p${index}`, name: `Profile ${index}`, daxCuMedian: 1 });
const sample = { queries: 2, daxCuSeconds: 3, aiCuSeconds: 4 };
const pilot = (id: string, samples: number) => ({ kind: 'empirical', id, name: id, samples: Array.from({ length: samples }, () => sample) });

const timed = <T>(run: () => T): { value: T; ms: number } => {
  const started = performance.now();
  const value = run();
  return { value, ms: performance.now() - started };
};

describe('scenario import: the limits', () => {
  it('documents its limits as named constants', () => {
    expect(LIMITS.maxProfiles).toBe(100);
    expect(LIMITS.maxScenarioFileBytes).toBe(10 * MB);
    expect(LIMITS.maxScenarioSamples).toBe(100_000);
  });

  it('refuses a file with more profiles than the limit, and says which limit, without reading them', () => {
    const text = withProfiles(Array.from({ length: LIMITS.maxProfiles + 1 }, (_, i) => tinyParametric(i)));
    const result = parseScenario(text);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(`${LIMITS.maxProfiles} cost profiles`);
  });

  it('reads a file with exactly as many profiles as the limit', () => {
    const result = parseScenario(withProfiles(Array.from({ length: LIMITS.maxProfiles }, (_, i) => tinyParametric(i))));
    expect(result.ok).toBe(true);
    expect(result.ok && result.scenario.profiles).toHaveLength(LIMITS.maxProfiles);
  });

  it('refuses 100,000 profiles at once: the file that froze the tab for seconds', () => {
    const text = withProfiles(Array.from({ length: 100_000 }, (_, i) => tinyParametric(i)));
    expect(text.length).toBeLessThan(LIMITS.maxScenarioFileBytes);
    const { value, ms } = timed(() => parseScenario(text));
    expect(value.ok).toBe(false);
    expect(ms).toBeLessThan(scaled(2_000));
  });

  it('keeps the first of profiles that share an id, whatever their number', () => {
    const same = Array.from({ length: LIMITS.maxProfiles }, () => ({ ...tinyParametric(1), daxCuMedian: 7 }));
    const result = parseScenario(withProfiles(same));
    expect(result.ok && result.scenario.profiles).toHaveLength(1);
  });

  it('refuses text longer than the file limit before it is parsed', () => {
    const text = ' '.repeat(LIMITS.maxScenarioFileBytes + 1);
    const { value, ms } = timed(() => parseScenario(text));
    expect(value.ok).toBe(false);
    expect(!value.ok && value.error).toContain('too large');
    expect(ms).toBeLessThan(scaled(500));
  });

  it('refuses a file whose size is over the limit before it is read, and takes any smaller one', () => {
    expect(checkScenarioFile({ size: LIMITS.maxScenarioFileBytes + 1 })).toContain('too large');
    expect(checkScenarioFile({ size: LIMITS.maxScenarioFileBytes })).toBeNull();
    expect(checkScenarioFile({ size: 0 })).toBeNull();
    expect(checkScenarioFile({ size: LIMITS.maxScenarioFileBytes + 1 })).toContain('10 MB');
  });

  it('reads the measured questions of a large pilot in linear time', () => {
    const { value, ms } = timed(() => parseScenario(withProfiles([pilot('pilot', LIMITS.maxProfileSamples)])));
    expect(value.ok).toBe(true);
    expect(ms).toBeLessThan(scaled(2_000));
  });

  it('refuses a profile with more measured questions than the limit, instead of using only some of them', () => {
    const result = parseScenario(withProfiles([pilot('pilot', LIMITS.maxProfileSamples + 1)]));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain('measured questions');
  });

  it('refuses a file whose profiles hold more measured questions in all than the limit', () => {
    const each = Math.floor(LIMITS.maxScenarioSamples / 2.5);
    expect(each).toBeLessThanOrEqual(LIMITS.maxProfileSamples);
    const result = parseScenario(withProfiles([pilot('a', each), pilot('b', each), pilot('c', each)]));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(`${LIMITS.maxScenarioSamples.toLocaleString('en-US')} measured questions`);
  });

  it('counts the measured questions of every profile, also of ones that repeat an id', () => {
    const each = Math.floor(LIMITS.maxScenarioSamples / 2.5);
    const result = parseScenario(withProfiles([pilot('same', each), pilot('same', each), pilot('same', each)]));
    expect(result.ok).toBe(false);
  });

  it('reads a scenario at every limit at once, quickly', () => {
    const profiles = Array.from({ length: LIMITS.maxProfiles }, (_, i) => pilot(`pilot-${i}`, Math.floor(LIMITS.maxScenarioSamples / LIMITS.maxProfiles)));
    const text = withProfiles(profiles);
    expect(text.length).toBeLessThan(LIMITS.maxScenarioFileBytes);
    const { value, ms } = timed(() => parseScenario(text));
    expect(value.ok).toBe(true);
    expect(value.ok && value.scenario.profiles).toHaveLength(LIMITS.maxProfiles);
    expect(ms).toBeLessThan(scaled(3_000));
  });
});

describe('scenario import: hostile files fail safely', () => {
  const survives = (text: string) => {
    let result: ReturnType<typeof parseScenario> | undefined;
    expect(() => {
      result = parseScenario(text);
    }).not.toThrow();
    return result!;
  };

  it.each([
    ['nesting a few hundred thousand levels deep, never closed', '['.repeat(300_000)],
    ['nesting objects deep, never closed', '{"a":'.repeat(100_000)],
    ['nesting arrays deep and closing them', `${'['.repeat(20_000)}${']'.repeat(20_000)}`],
    ['an empty file', ''],
    ['only whitespace', ' \n\t '],
    ['a number', '42'],
    ['null', 'null'],
    ['a string', '"scenario"'],
    ['a truncated file', '{"version":1,"profiles":['],
    ['the wrong version', '{"version":"1"}'],
  ])('is refused when it is %s', (_name, text) => {
    const result = survives(text);
    expect(result.ok).toBe(false);
  });

  it('is read with what cannot be used dropped, when a number is an object that would run its own code, or is nested as deep as can be written', () => {
    const deep = `${'['.repeat(10_000)}${']'.repeat(10_000)}`;
    const hostile = '{"toString":0,"valueOf":"x"}';
    const text = `{"version":1,
      "baseline":{"avgPct":${hostile},"peakPct":${deep},"hourlyPct":[${Array.from({ length: 24 }, () => hostile).join(',')}],"growthPct":${deep},
        "backgroundSharePct":[${Array.from({ length: 24 }, () => deep).join(',')}],"spikes":{"mode":"kept","count":${hostile},"sharePct":${deep}}},
      "usage":{"startHour":${hostile},"endHour":${deep},"peakSharePct":${hostile}},
      "policy":{"ceilingPct":${hostile},"percentile":${deep},"runs":${hostile},"seed":${deep},"aiMarginPct":${hostile}},
      "workloads":[{"id":"w","dailyActiveUsers":${hostile},"questionsPerUserPerDay":${deep}}],
      "profiles":[{"kind":"parametric","id":"p","name":"p","daxCuMedian":${hostile},"daxCuP95":${deep},"queriesPerQuestion":${hostile}}]}`;
    const result = survives(text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const defaults = defaultScenario();
    expect(result.scenario.policy.ceilingPct).toBe(defaults.policy.ceilingPct);
    expect(result.scenario.policy.runs).toBe(defaults.policy.runs);
    expect(result.scenario.baseline.growthPct).toBe(0);
    expect(result.scenario.baseline.hourlyPct).toEqual(Array<number>(24).fill(0));
    expect(result.scenario.workloads[0].dailyActiveUsers).toBe(0);
    expect(result.scenario.baseline).not.toHaveProperty('spikes');
  });

  it('takes a number written as text, as it always did, and not an empty text or a list for one', () => {
    const file = { version: 1, policy: { ceilingPct: '70', percentile: '', runs: [60] }, usage: { startHour: ' ' } };
    const result = survives(JSON.stringify(file));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const defaults = defaultScenario();
    expect(result.scenario.policy.ceilingPct).toBe(70);
    expect(result.scenario.policy.percentile).toBe(defaults.policy.percentile);
    expect(result.scenario.policy.runs).toBe(defaults.policy.runs);
    expect(result.scenario.usage.startHour).toBe(defaults.usage.startHour);
  });

  it('is read with what cannot be used dropped, when the shapes are wrong', () => {
    const file = {
      version: 1,
      profiles: 'many',
      workloads: { length: 10_000 },
      baseline: [],
      usage: 'always',
      policy: 7,
    };
    const result = survives(JSON.stringify(file));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scenario.profiles.length).toBeGreaterThan(0);
    expect(result.scenario.workloads).toEqual([]);
    expect(result.scenario.policy.ceilingPct).toBe(defaultScenario().policy.ceilingPct);
  });

  it('skips profiles and samples that are not objects, and clamps numbers it cannot use', () => {
    const result = survives(
      withProfiles([
        null,
        7,
        'p',
        [],
        { kind: 'empirical', id: 'e', name: 'e', samples: [null, 1, 'x', { queries: 'many', daxCuSeconds: Number.POSITIVE_INFINITY, aiCuSeconds: -5 }, sample] },
        { kind: 'parametric', id: 'x', name: 'x', daxCuMedian: 'NaN', daxCuP95: Infinity, queriesPerQuestion: 1e300 },
      ])
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const pilotProfile = result.scenario.profiles.find((p) => p.id === 'e');
    expect(pilotProfile?.kind === 'empirical' && pilotProfile.samples).toHaveLength(2);
    const typed = result.scenario.profiles.find((p) => p.id === 'x');
    expect(typed?.kind === 'parametric' && typed.queriesPerQuestion).toBe(100);
  });

  it('keeps a long name to a short one and does not let a key named __proto__ reach anything', () => {
    const text = `{"version":1,"__proto__":{"polluted":true},"profiles":[{"kind":"parametric","id":"${'i'.repeat(5_000_000)}","name":"${'n'.repeat(1_000_000)}","daxCuMedian":2,"__proto__":{"polluted":true}}]}`;
    const { value, ms } = timed(() => survives(text));
    expect(value.ok).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    if (value.ok) {
      expect(value.scenario.profiles[0].name.length).toBeLessThanOrEqual(80);
      expect(value.scenario.profiles[0].id.length).toBeLessThanOrEqual(80);
    }
    expect(ms).toBeLessThan(scaled(2_000));
  });

  it('refuses more workloads than the limit, and says so, in no time: it does not read the first few and say the file is loaded', () => {
    const file = JSON.parse(serializeScenario(defaultScenario()));
    file.workloads = Array.from({ length: 150_000 }, (_, i) => ({ id: `w${i}`, dailyActiveUsers: 1 }));
    const text = JSON.stringify(file);
    expect(text.length).toBeLessThan(LIMITS.maxScenarioFileBytes);
    const { value, ms } = timed(() => survives(text));
    expect(value.ok).toBe(false);
    expect(!value.ok && value.error).toContain(`more than ${LIMITS.maxWorkloads} workloads`);
    expect(ms).toBeLessThan(scaled(2_000));
  });

  it('reads exactly as many workloads as the limit', () => {
    const file = JSON.parse(serializeScenario(defaultScenario()));
    file.workloads = Array.from({ length: LIMITS.maxWorkloads }, (_, i) => ({ id: `w${i}`, dailyActiveUsers: 1 }));
    const result = survives(JSON.stringify(file));
    expect(result.ok && result.scenario.workloads).toHaveLength(LIMITS.maxWorkloads);
  });
});
