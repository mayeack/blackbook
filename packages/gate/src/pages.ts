import type { App } from './apps';

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ENTITIES[c]!);

const page = (title: string, icon: string, cssVersion: string, body: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<link rel="icon" href="/_gate/icons/${icon}.svg" type="image/svg+xml">
<link rel="stylesheet" href="/_gate/gate.css?v=${cssVersion}">
</head>
<body>
${body}
</body>
</html>
`;

export const splashPage = (tiles: { app: App; online: boolean }[], homeId: string, v: string) =>
  page(
    'yeackbot.com',
    homeId,
    v,
    `<main class="splash">
<h1>yeackbot.com</h1>
<nav class="tiles" aria-label="Apps">
${tiles
  .map(
    ({ app, online }) =>
      `<a class="tile${online ? '' : ' offline'}" href="/_gate/open/${app.id}"><img src="/_gate/icons/${app.id}.svg" alt="" width="64" height="64"><span>${esc(app.name)}</span>${online ? '' : '<small>Offline</small>'}</a>`,
  )
  .join('\n')}
</nav>
</main>`,
  );

export const codePage = (app: App, title: string, next: string, error: string, v: string) =>
  page(
    title,
    app.id,
    v,
    `<main class="card">
<img src="/_gate/icons/${app.id}.svg" alt="" width="64" height="64">
<h1>${esc(title)}</h1>
<form method="post" action="/_gate/signin">
<input type="hidden" name="next" value="${esc(next)}">
<input class="code" name="code" type="text" placeholder="Access Code" aria-label="Access Code" required autofocus maxlength="100" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" enterkeyhint="go"${error ? ' aria-invalid="true" aria-describedby="error"' : ''}>
<button type="submit">Continue</button>
${error ? `<p id="error" class="error" role="alert">${esc(error)}</p>` : ''}
</form>
</main>`,
  );

export const offlinePage = (app: App, homeUrl: string, v: string) =>
  page(
    `${app.name} · Offline`,
    app.id,
    v,
    `<main class="card">
<img class="dim" src="/_gate/icons/${app.id}.svg" alt="" width="64" height="64">
<h1>${esc(app.name)} Is Offline</h1>
<a class="button" href="">Try Again</a>
<a class="plain" href="${esc(homeUrl)}">All Apps</a>
</main>`,
  );
