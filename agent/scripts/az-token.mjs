// A token from the signed-in Azure CLI, for one of the two audiences these scripts talk to.
// The command is a constant string: no option, argument or file reaches the shell that Windows needs to start az.cmd.
import { execSync } from 'node:child_process';

export const AUDIENCES = Object.freeze({
  foundry: 'https://ai.azure.com',
  fabric: 'https://api.fabric.microsoft.com',
});

export function azToken(audience) {
  if (typeof audience !== 'string' || !Object.hasOwn(AUDIENCES, audience)) {
    throw new Error(`No such audience: ${String(audience).slice(0, 40)} (${Object.keys(AUDIENCES).join(', ')})`);
  }
  return execSync(`az account get-access-token --resource ${AUDIENCES[audience]} --query accessToken -o tsv`, { encoding: 'utf8' }).trim();
}
