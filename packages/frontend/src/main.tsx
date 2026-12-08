//-----------------------------------------------------------------------
// <copyright company="Microsoft Corporation">
//        Copyright (c) Microsoft Corporation.  All rights reserved.
//        Licensed under the MIT license. See LICENSE file in the project root for full license information.
// </copyright>
//-----------------------------------------------------------------------

import { createRoot } from 'react-dom/client';

import { Root } from './Root';
import { bootstrapAuth } from './services/rayfin-auth.service';

// global.css comes first: the Tailwind licence banner is kept in the built CSS only at the very start of the file.
import './global.css';
// The interface fonts are self-hosted (the Open Font License text goes into THIRD_PARTY_NOTICES.txt, see vite.config.ts): the build copies these font files, so no request leaves the app for them.
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/ibm-plex-sans-condensed/latin-500.css';
import '@fontsource/ibm-plex-sans-condensed/latin-600.css';
import '@fontsource/ibm-plex-sans-condensed/latin-700.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-500.css';
import '@fontsource/ibm-plex-mono/latin-600.css';

const rayfinAuthService = await bootstrapAuth();

createRoot(document.getElementById('root')!).render(
  <Root rayfinAuthService={rayfinAuthService} />
);
