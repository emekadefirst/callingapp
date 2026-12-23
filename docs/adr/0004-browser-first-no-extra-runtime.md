# ADR 0004: Browser-first client with no extra runtime libraries

- **Status:** accepted for Milestone 1
- **Date:** 2026-12-23

## Context

The client scaffold is React 19 plus Vite. The call requires browser APIs, not
UI libraries. Every kilobyte affects startup, especially on mid-range phones
and poor links; every library in the call path affects auditability and
memory use.

## Decision

Keep React and Vite as the existing application shell. Add no runtime UI kit,
state manager, WebRTC wrapper, icon package, font loader, or analytics
dependency. Use inline SVG icons, system fonts, plain CSS, and focused modules
for the call engine, signaling, adaptive policy, and UI. Test pure logic with
Bun's built-in test runner. Use a two-browser Playwright smoke test as the
end-to-end gate. `playwright-core` is a root dev dependency used only by tests;
it is not part of the shipped client or signaling server and it uses an
existing local Chrome rather than downloading another browser.

Set budgets for the built JavaScript (85 KiB gzip), CSS (15 KiB gzip), and their
combined size (100 KiB gzip), and record actual sizes per milestone. The first
measured build was 80.09 KiB JS + 6.72 KiB CSS = 86.81 KiB gzip. If the React
shell later breaks the budget, consider a smaller renderer rather than growing
the budget first.

## Consequences

- Positive: smallest practical integration surface, no external network calls
  from the page, obvious ownership of the call lifecycle, fast cold start on a
  poor link.
- Positive: a future host app can wrap the call engine without adopting the
  demo UI.
- Negative: we own accessibility, focus management, buttons, and browser
  quirk handling ourselves.
- Negative: React itself is a meaningful part of the initial download; our
  budget must be checked every milestone.
- Native shells and richer UI will need new decisions, but should keep the
  call engine independent of presentation.
