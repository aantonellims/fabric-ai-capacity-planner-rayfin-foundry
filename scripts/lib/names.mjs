// The names of Azure resources that a deployment lets you choose, and what Azure accepts for each. They are checked before anything is created, so that a typo
// is not found by Azure halfway through a deployment. Azure still has the last word: a Foundry account name must also be free across Azure, which the
// preflight asks Azure about.
export const NAMES = {
  resourceGroup: {
    flag: '--resource-group', accepts: /^[A-Za-z0-9_().-]{1,90}$/, also: (value) => !value.endsWith('.'),
    rule: 'up to 90 letters, digits, hyphens, underscores, periods and parentheses, not ending with a period',
  },
  foundryName: {
    flag: '--foundry-name', accepts: /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/,
    rule: '2 to 64 lowercase letters, digits and hyphens, starting and ending with a letter or digit (it is the first part of the Foundry endpoint address)',
  },
  foundryProject: {
    flag: '--foundry-project', accepts: /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/,
    rule: '2 to 64 letters, digits, hyphens and underscores, starting with a letter or digit',
  },
  modelDeployment: {
    flag: '--model-deployment', accepts: /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/,
    rule: '2 to 64 letters, digits, periods, hyphens and underscores, starting with a letter or digit',
  },
};

// What is wrong with the names that were given, one sentence each. A name that was not given is not checked: the template makes it from the environment name.
export function nameProblems(options) {
  const problems = [];
  for (const [key, { flag, accepts, also = () => true, rule }] of Object.entries(NAMES)) {
    const value = options[key];
    if (value !== undefined && !(accepts.test(value) && also(value))) problems.push(`${flag} "${value}" is not a valid name: use ${rule}.`);
  }
  return problems;
}
