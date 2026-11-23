import { ExternalLink } from 'lucide-react';

import { fuamRefreshLink } from '@/lib/flow/fuam';

/**
 * Where FUAM is refreshed: a link to its pipeline in the Fabric portal. The app does not start the pipeline
 * itself, so that whoever runs it does so as themselves and not as the owner of this app. When the build does not
 * say where FUAM is, `fallback` is shown in its place.
 */
export function FuamRefreshLink({ className, fallback }: { className?: string; fallback?: string }) {
  const link = fuamRefreshLink();
  if (link === null) return fallback ? <>{fallback}</> : null;
  return (
    <a
      href={link.href}
      target="_blank"
      rel="noopener noreferrer"
      className={`inline-flex items-center gap-100 font-medium text-primary underline underline-offset-2 hover:no-underline dark:text-brand-foreground ${className ?? ''}`}
    >
      {link.label}
      <ExternalLink aria-hidden="true" className="icon-size-100" />
    </a>
  );
}
