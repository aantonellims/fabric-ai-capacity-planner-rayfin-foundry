/**
 * The DAX lexer lives in the shared package, so that the `fabricIq` function reads a query the way the probe gate does.
 */
export { lex, type Token, type TokenKind } from '@rayfin-app/shared';
