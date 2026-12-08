import type { ToolFailure } from '../contracts';

import type { FabricIqFailure } from './caller';

/** What the admin can do next, by failure code. One sentence each. */
const REMEDIES = new Map<string, string>([
  ['no-permission', 'Ask the capacity admin to give the app owner access to Fabric IQ and to the workspace that holds the model.'],
  ['not-allowed', 'Ask the app owner to add the model to the list of models this app may read, or choose another model.'],
  ['not-configured', 'Ask the person who deployed the app to deploy it again with the models it may read, or with every model if that is what is meant. Until then the app reads no model.'],
  ['not-found', 'Check the id or the link, and that the app owner has access to the model.'],
  ['rate_limited', 'Wait a few seconds and try again.'],
  ['bad_request', 'Check the model id and try again.'],
  ['tool_error', 'Check that the model exists and that the app owner can read it, then try again.'],
  ['unavailable', 'Try again in a minute. If it keeps failing, ask the capacity admin to check that Fabric IQ is available to the app owner.'],
  ['unsupported-schema', 'Ask the admin to describe the main tables and measures, or type what a query costs in step 4.'],
  ['unsupported-response', 'Try again. If it keeps failing, ask the admin for the exact name of the model.'],
  ['metadata-unavailable', 'Try again, or type what a query costs in step 4.'],
]);

export function remedyFor(code: string): string | null {
  return REMEDIES.get(code) ?? null;
}

export function toolFailure(code: string, message: string, remedy: string | null = remedyFor(code)): ToolFailure {
  return { ok: false, code, message, remedy };
}

export function toolFailureFrom(failure: FabricIqFailure): ToolFailure {
  return toolFailure(failure.code, failure.message);
}
